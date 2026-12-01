import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { inflateSync, crc32 } from 'node:zlib';
import { fastScreenshot } from '../src/screenshot';

test('raw Android frames retain the original pixels and dimensions in the fast PNG path', async () => {
  const raw = Buffer.alloc(32);
  raw.writeUInt32LE(2); raw.writeUInt32LE(2, 4); raw.writeUInt32LE(1, 8); raw.writeUInt32LE(1, 12);
  for (let i = 16; i < raw.length; i++) { raw[i] = i; }
  const png = await fastScreenshot(raw);
  assert.ok(png);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), 2); assert.equal(png.readUInt32BE(20), 2);
  for (let off = 8; off < png.length;) {
    const length = png.readUInt32BE(off);
    assert.equal(png.readUInt32BE(off + length + 8), crc32(png.subarray(off + 4, off + length + 8)));
    if (png.toString('ascii', off + 4, off + 8) === 'IDAT') {
      assert.deepEqual(inflateSync(png.subarray(off + 8, off + 8 + length)), Buffer.from([0, ...raw.subarray(16, 24), 0, ...raw.subarray(24)]));
    }
    off += length + 12;
  }
  assert.equal(await fastScreenshot(raw.subarray(0, 31)), undefined);
  raw.writeUInt32LE(2, 12); assert.equal(await fastScreenshot(raw), undefined);
});
