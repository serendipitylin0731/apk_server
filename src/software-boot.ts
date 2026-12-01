import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { locked } from './io';
import { aborted, Progress } from './types';

const magic = 0x184c2102;
const limit = 8 * 1024 * 1024;
const properties = 'ro.hw_timeout_multiplier=10\ndalvik.vm.disable-odrefresh=true\n';
const align = (value: number) => Math.ceil(value / 4) * 4;

// Android's boot ramdisk consists of concatenated legacy LZ4 streams. Decode
// bounded independent blocks; encode literal-only blocks to avoid native deps.
export function decodeRamdisk(input: Buffer): Buffer[] {
  const frames: Buffer[] = []; let cursor = 0;
  while (cursor < input.length) {
    if (cursor + 4 > input.length || input.readUInt32LE(cursor) !== magic) { throw new Error('不支持的 Android ramdisk 格式。'); }
    cursor += 4; const blocks: Buffer[] = [];
    while (cursor < input.length) {
      if (cursor + 4 > input.length) { throw new Error('Android ramdisk 已截断。'); }
      const size = input.readUInt32LE(cursor);
      if (size === magic) { break; }
      cursor += 4;
      if (!size) { break; }
      if (size > limit + limit / 255 + 16 || cursor + size > input.length) { throw new Error('Android ramdisk 块大小无效。'); }
      const end = cursor + size, out = Buffer.alloc(limit); let written = 0;
      const length = (base: number) => {
        let n = base;
        if (base === 15) { let extra: number; do { if (cursor >= end) { throw new Error('LZ4 长度已截断。'); } extra = input[cursor++]; n += extra; } while (extra === 255); }
        return n;
      };
      while (cursor < end) {
        const token = input[cursor++], literals = length(token >> 4);
        if (cursor + literals > end || written + literals > limit) { throw new Error('LZ4 字面量无效。'); }
        input.copy(out, written, cursor, cursor + literals); cursor += literals; written += literals;
        if (cursor === end) { break; }
        if (cursor + 2 > end) { throw new Error('LZ4 偏移已截断。'); }
        const offset = input.readUInt16LE(cursor); cursor += 2;
        const count = length(token & 15) + 4;
        if (!offset || offset > written || written + count > limit) { throw new Error('LZ4 匹配无效。'); }
        for (let n = 0; n < count; n++) { out[written] = out[written - offset]; written++; }
      }
      blocks.push(out.subarray(0, written));
      if (blocks.reduce((n, block) => n + block.length, 0) > limit * 8) { throw new Error('Android ramdisk 过大。'); }
    }
    frames.push(Buffer.concat(blocks));
    if (frames.length > 16) { throw new Error('Android ramdisk 流过多。'); }
  }
  return frames;
}
export function encodeRamdisk(frames: Buffer[]): Buffer {
  const parts: Buffer[] = [];
  for (const frame of frames) {
    const header = Buffer.alloc(4); header.writeUInt32LE(magic); parts.push(header);
    for (let cursor = 0; cursor < frame.length; cursor += limit) {
      const data = frame.subarray(cursor, cursor + limit), prefix = [Math.min(15, data.length) << 4];
      if (data.length >= 15) { let n = data.length - 15; while (n >= 255) { prefix.push(255); n -= 255; } prefix.push(n); }
      const block = Buffer.concat([Buffer.from(prefix), data]), size = Buffer.alloc(4); size.writeUInt32LE(block.length); parts.push(size, block);
    }
  }
  return Buffer.concat(parts);
}
function entry(name: string, data: string): Buffer {
  const filename = Buffer.from(name + '\0'), content = Buffer.from(data);
  const fields = [0, 0o100644, 0, 0, 1, 0, content.length, 0, 0, 0, 0, filename.length, 0];
  const header = Buffer.from('070701' + fields.map(n => n.toString(16).padStart(8, '0')).join(''));
  return Buffer.concat([header, filename, Buffer.alloc(align(header.length + filename.length) - header.length - filename.length), content, Buffer.alloc(align(content.length) - content.length)]);
}
export function optimizeSoftwareRamdisk(input: Buffer): Buffer {
  const frames = decodeRamdisk(input); const first = frames[0]; const entries: Buffer[] = []; let cursor = 0; let trailer = false; let found = false;
  while (first && cursor + 110 <= first.length && first.toString('ascii', cursor, cursor + 6) === '070701') {
    const header = first.toString('ascii', cursor, cursor + 110), size = Number.parseInt(header.slice(54, 62), 16), nameSize = Number.parseInt(header.slice(94, 102), 16);
    const data = align(cursor + 110 + nameSize), next = align(data + size);
    if (!Number.isSafeInteger(size) || !Number.isSafeInteger(nameSize) || nameSize < 1 || next > first.length) { throw new Error('Android ramdisk CPIO 目录无效。'); }
    const name = first.toString('utf8', cursor + 110, cursor + 110 + nameSize - 1);
    if (name === 'TRAILER!!!') { trailer = true; break; }
    if (name === 'system/etc/ramdisk/build.prop') {
      entries.push(entry(name, first.toString('utf8', data, data + size) + '\n' + properties)); found = true;
    } else { entries.push(first.subarray(cursor, next)); }
    cursor = next;
  }
  if (!trailer || !found) { throw new Error('Android ramdisk 缺少启动属性或 CPIO 结束标记。'); }
  frames[0] = Buffer.concat([...entries, entry('TRAILER!!!', '')]);
  return encodeRamdisk(frames);
}

export async function prepareSoftwareBoot(image: string, api: number, progress: Progress, signal?: AbortSignal, stateDirectory = image): Promise<string | undefined> {
  // This profile is validated against Android 15's ART service. Keep other
  // Android versions on their official default boot policy until validated.
  if (api !== 35) { return undefined; }
  const source = path.join(image, 'ramdisk.img'), target = path.join(stateDirectory, 'apk-preview-software-ramdisk-v1.img');
  return locked(`${target}.lock`, signal, async () => {
    aborted(signal);
    progress('正在优化软件设备首次启动');
    const original = await fs.readFile(source), optimized = optimizeSoftwareRamdisk(original);
    const checksum = (b: Buffer) => createHash('sha256').update(b).digest('hex');
    try { if (checksum(await fs.readFile(target)) === checksum(optimized)) { return target; } } catch { /* prepare owned copy */ }
    const temporary = `${target}.part`;
    try { aborted(signal); await fs.writeFile(temporary, optimized); aborted(signal); await fs.rename(temporary, target); }
    finally { await fs.rm(temporary, { force: true }); }
    return target;
  });
}
