import type { ApkArchive } from './apk-archive';
import { aborted } from './types';

// Also serialized into the isolated Canvas runtime. Keep this function self-contained.
// Reject oversized images before asking the browser to decode pixels.
export function dimensions(bytes: Uint8Array): number[] {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (bytes.length < 26) return [];
  const prefix = v.getUint32(0);
  if (prefix === 0x89504e47 && v.getUint32(4) === 0x0d0a1a0a && v.getUint32(8) === 13 && v.getUint32(12) === 0x49484452) return [v.getUint32(16), v.getUint32(20)];
  if (prefix === 0x47494638) return [v.getUint16(6, true), v.getUint16(8, true)];
  if (v.getUint16(0) === 0x424d) return [v.getUint32(18, true), Math.abs(v.getInt32(22, true))];
  if (prefix === 0x52494646 && v.getUint32(8) === 0x57454250 && bytes.length >= 30) {
    switch (v.getUint32(12)) {
      case 0x56503820: return [v.getUint16(26, true) & 16383, v.getUint16(28, true) & 16383];
      case 0x5650384c: {
        const n = v.getUint32(21, true);
        return [1 + (n & 16383), 1 + (n >>> 14 & 16383)];
      }
      case 0x56503858: return [1 + (v.getUint32(24, true) & 0xffffff), 1 + (v.getUint32(26, true) >>> 8)];
    }
  }
  if (v.getUint16(0) === 0xffd8) {
    for (let i = 2; i + 9 <= bytes.length && bytes[i] === 255;) {
      const marker = bytes[i + 1];
      if (marker >= 192 && marker <= 195) return [v.getUint16(i + 7), v.getUint16(i + 5)];
      i += 2 + v.getUint16(i + 2);
    }
  }
  return [];
}

const maxBytes = 2 * 1024 * 1024;
export function imageCandidates(archive: ApkArchive) {
  return archive.names().filter(key => {
    const size = archive.size(key)!;
    return size >= 26 && size <= maxBytes && /^(?:res|assets)\/.{1,340}\.(?:png|jpe?g|webp)$/i.test(key);
  });
}

export function readGallery(archive: ApkArchive, names: string[], icon: string, signal?: AbortSignal) {
  const score = (key: string) => key === icon ? 0 : /(?:^|\/)(?:ic_launcher|splash|logo)\b/i.test(key) ? 1 :
    key.startsWith('assets/') ? 2 : 3;
  const ranked = names.map(key => ({ key, rank: score(key), size: archive.size(key) ?? 0 }));
  ranked.sort((a, b) => a.rank - b.rank || b.size - a.size);
  return readImages(archive, ranked.map(item => item.key), signal);
}

export async function readImages(archive: ApkArchive, names: Iterable<string>, signal?: AbortSignal) {
  const result = new Map<string, string>();
  let pixels = 4 * 1024 * 1024, bytes = maxBytes, attempts = 0;
  for (const key of names) {
    if (attempts >= 48 || result.size >= 24 || bytes < 26) break;
    const n = archive.size(key);
    if (!n || n > bytes || result.has(key)) continue;
    attempts++; bytes -= n;
    try {
      const data = await archive.read(key, n, signal);
      const [width, height] = dimensions(data);
      if (!width || !height || width > 4096 || height > 4096 || width * height > pixels) continue;
      const kind = data.readUInt32BE(0) === 0x89504e47 ? 'png' : data.readUInt16BE(0) === 0xffd8 ? 'jpeg' :
        data.readUInt32BE(0) === 0x52494646 ? 'webp' : '';
      if (!kind || kind === 'png' && data.includes('acTL') || kind === 'webp' && data.includes('ANIM')) continue;
      pixels -= width * height;
      result.set(key, 'data:image/' + kind + ';base64,' + data.toString('base64'));
    } catch { aborted(signal); }
  }
  return result;
}
