import * as yauzl from 'yauzl';
import * as fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { aborted, cancelled } from './types';

function open(file: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => yauzl.open(file, { lazyEntries: true, autoClose: true }, (error, zip) => error ? reject(error) : resolve(zip)));
}
async function entries(file: string, visit: (entry: yauzl.Entry, zip: yauzl.ZipFile) => Promise<void>, signal?: AbortSignal): Promise<void> {
  aborted(signal);
  const zip = await open(file);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) { return; } settled = true;
      signal?.removeEventListener('abort', onAbort); zip.close();
      error ? reject(error) : resolve();
    };
    const onAbort = () => finish(signal?.reason ?? cancelled());
    signal?.addEventListener('abort', onAbort, { once: true });
    zip.on('error', finish);
    zip.on('end', () => finish());
    zip.on('entry', (entry: yauzl.Entry) => {
      void visit(entry, zip).then(() => { if (!settled) { zip.readEntry(); } }, finish);
    });
    if (signal?.aborted) { onAbort(); } else { zip.readEntry(); }
  });
}
export async function validateApk(file: string, signal?: AbortSignal): Promise<void> {
  let manifest = false;
  try { await entries(file, async entry => { if (entry.fileName === 'AndroidManifest.xml' && entry.uncompressedSize > 0) { manifest = true; } }, signal); }
  catch (error) { aborted(signal); throw new Error(`文件不是有效的 APK（ZIP 目录损坏）：${(error as Error).message}`); }
  if (!manifest) { throw new Error('文件不是有效的 APK：缺少 AndroidManifest.xml，可能下载到了网页。'); }
}
export function safeZipPath(root: string, name: string): string {
  if (name.includes('\\') || name.includes('\0') || name.split('/').includes('..') || path.posix.isAbsolute(name) || /^[A-Za-z]:/.test(name)) {
    throw new Error(`压缩包包含不安全的路径：${name}`);
  }
  const destination = path.resolve(root, name);
  if (!destination.startsWith(path.resolve(root) + path.sep)) { throw new Error('压缩包路径超出目标目录。'); }
  return destination;
}
export async function extractZip(file: string, root: string, signal?: AbortSignal): Promise<void> {
  await fs.mkdir(root, { recursive: true });
  let expanded = 0;
  const links: { file: string; value: string }[] = [];
  await entries(file, async (entry, zip) => {
    aborted(signal);
    const target = safeZipPath(root, entry.fileName);
    const mode = entry.externalFileAttributes >>> 16;
    const type = mode & 0o170000;
    // Official Unix SDK archives can contain symlinks. Defer them until all
    // regular writes finish, so an archive can never write through a link.
    if (![0, 0o120000, 0o100000, 0o040000].includes(type)) { throw new Error('不支持压缩包中的设备文件。'); }
    expanded += entry.uncompressedSize;
    if (expanded > 20 * 1024 ** 3) { throw new Error('运行环境解压体积超过 20 GiB。'); }
    if (entry.fileName.endsWith('/')) { await fs.mkdir(target, { recursive: true }); return; }
    const input = await new Promise<import('node:stream').Readable>((resolve, reject) => zip.openReadStream(entry, (error, stream) => error ? reject(error) : resolve(stream)));
    if (type === 0o120000) {
      if (entry.uncompressedSize > 4096) { input.destroy(); throw new Error('运行环境符号链接过长。'); }
      const chunks: Buffer[] = [];
      for await (const chunk of input) { aborted(signal); chunks.push(Buffer.from(chunk)); }
      const value = Buffer.concat(chunks).toString();
      const resolved = path.resolve(path.dirname(target), value);
      if (path.isAbsolute(value) || value.includes('\\') || value.includes('\0') || !resolved.startsWith(path.resolve(root) + path.sep)) { throw new Error('运行环境符号链接超出解压目录。'); }
      links.push({ file: target, value }); return;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await pipeline(input, createWriteStream(target, { flags: 'wx', mode: (mode & 0o777) || 0o644 }), { signal });
    if (process.platform !== 'win32' && mode & 0o111) { await fs.chmod(target, mode & 0o777); }
  }, signal);
  for (const link of links) { aborted(signal); await fs.mkdir(path.dirname(link.file), { recursive: true }); await fs.symlink(link.value, link.file); }
}
