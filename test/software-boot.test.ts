import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { decodeRamdisk, encodeRamdisk, optimizeSoftwareRamdisk, prepareSoftwareBoot } from '../src/software-boot';

function cpio(name: string, content: string): Buffer {
  const data = Buffer.from(content), filename = Buffer.from(name + '\0');
  const fields = [1, 0o100644, 0, 0, 1, 0, data.length, 0, 0, 0, 0, filename.length, 0];
  const head = Buffer.from('070701' + fields.map(n => n.toString(16).padStart(8, '0')).join(''));
  return Buffer.concat([head, filename, Buffer.alloc((4 - (head.length + filename.length) % 4) % 4), data, Buffer.alloc((4 - data.length % 4) % 4)]);
}
test('software ramdisk preserves boot files and vendor stream while adding early ART properties', () => {
  const init = cpio('init', 'original executable'), props = cpio('system/etc/ramdisk/build.prop', 'ro.product.bootimage.name=original\n');
  const vendor = Buffer.from('unchanged vendor ramdisk');
  const source = encodeRamdisk([Buffer.concat([init, props, cpio('TRAILER!!!', '')]), vendor]), before = Buffer.from(source);
  const result = decodeRamdisk(optimizeSoftwareRamdisk(source));
  assert.deepEqual(source, before); assert.deepEqual(result[1], vendor); assert.ok(result[0].subarray(0, init.length).equals(init));
  assert.match(result[0].toString(), /ro.product.bootimage.name=original\n\nro.hw_timeout_multiplier=10\ndalvik.vm.disable-odrefresh=true/);
  assert.ok(!result[0].includes(Buffer.from('force_debuggable')), 'do not alter boot security or SELinux policy');
  assert.throws(() => optimizeSoftwareRamdisk(encodeRamdisk([Buffer.from('not cpio')])), /CPIO/);
});
test('legacy LZ4 handles overlapping matches and refuses truncated or invalid backreferences', () => {
  // Five literals, an overlapping ten-byte match, then five final literals.
  const block = Buffer.from([0x56, 97, 98, 99, 100, 101, 5, 0, 0x50, 49, 50, 51, 52, 53]);
  const header = Buffer.alloc(8); header.writeUInt32LE(0x184c2102); header.writeUInt32LE(block.length, 4);
  const source = Buffer.concat([header, block]);
  assert.equal(decodeRamdisk(source)[0].toString(), 'abcdeabcdeabcde12345');
  const invalid = Buffer.from(source); invalid.writeUInt16LE(0, 14);
  assert.throws(() => decodeRamdisk(invalid), /LZ4/);
  assert.throws(() => decodeRamdisk(source.subarray(0, -1)), /块大小/);
  const large = Buffer.alloc(8 * 1024 * 1024 + 9, 0x61);
  assert.deepEqual(decodeRamdisk(encodeRamdisk([large]))[0], large);
});
test('software boot cache leaves official image intact, repairs corruption and honors cancellation', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-software-boot-')); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const source = encodeRamdisk([Buffer.concat([cpio('system/etc/ramdisk/build.prop', 'ro.original=true\n'), cpio('TRAILER!!!', '')])]);
  await fs.writeFile(path.join(directory, 'ramdisk.img'), source);
  const first = await prepareSoftwareBoot(directory, 35, () => undefined); assert.ok(first);
  const expected = await fs.readFile(first);
  await fs.writeFile(first, 'corrupt');
  assert.equal(await prepareSoftwareBoot(directory, 35, () => undefined), first); assert.deepEqual(await fs.readFile(first), expected);
  assert.deepEqual(await fs.readFile(path.join(directory, 'ramdisk.img')), source);
  assert.equal(await prepareSoftwareBoot(directory, 33, () => undefined), undefined);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(prepareSoftwareBoot(directory, 35, () => undefined, controller.signal), { name: 'AbortError' });
});
