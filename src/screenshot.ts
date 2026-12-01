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

// Raw frames from Android screenrecord are packed top-down RGB888.
export async function encodeRgb(raw: Buffer, w: number, h: number): Promise<Buffer> {
  const stride = w * 3;
  if (!w || !h || raw.length !== h * stride) { throw new Error('Android 画面尺寸无效。'); }
  const pixels = Buffer.allocUnsafe((stride + 1) * h);
  for (let row = 0; row < h; row++) {
    const offset = row * (stride + 1);
    pixels[offset] = 0;
    raw.copy(pixels, offset + 1, row * stride, (row + 1) * stride);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w); header.writeUInt32BE(h, 4); header[8] = 8; header[9] = 2;
  const data = await compress(pixels, { level: 1 });
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', data), chunk('IEND', Buffer.alloc(0))]);
}
