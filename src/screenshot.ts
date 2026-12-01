import { crc32, deflate } from 'node:zlib';
import { promisify } from 'node:util';

const compress = promisify(deflate);
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function chunk(type: string, bytes: Buffer): Buffer {
  const result = Buffer.allocUnsafe(12 + bytes.length);
  result.writeUInt32BE(bytes.length);
  result.write(type, 4, 4, 'ascii');
  bytes.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), 8 + bytes.length);
  return result;
}

// Android screencap writes a 16-byte little-endian header, then tightly
// packed rows. Let Android encode wide-gamut and unfamiliar pixel formats.
export async function fastScreenshot(raw: Buffer): Promise<Buffer | undefined> {
  if (raw.length < 16) { return; }
  const w = raw.readUInt32LE(0), h = raw.readUInt32LE(4);
  if (!w || !h || raw.readUInt32LE(8) !== 1 || raw.readUInt32LE(12) > 1 || raw.length !== 16 + w * h * 4) { return; }
  const stride = w * 4;
  const pixels = Buffer.allocUnsafe((stride + 1) * h);
  for (let row = 0; row < h; row++) {
    const offset = row * (stride + 1);
    pixels[offset] = 0;
    raw.copy(pixels, offset + 1, 16 + row * stride, 16 + (row + 1) * stride);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w); header.writeUInt32BE(h, 4); header[8] = 8; header[9] = 6;
  const data = await compress(pixels, { level: 1 });
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', data), chunk('IEND', Buffer.alloc(0))]);
}
