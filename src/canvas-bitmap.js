module.exports = function bitmap(env) {
  'use strict';
  const { api, allocate, unsupported } = env;
  function valid(w, h) {
    return Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 &&
      w <= 8192 && h <= 8192 && w * h <= 6 * 1024 * 1024;
  }
  // Reject oversized images before asking the browser to decode pixels.
  function dimensions(bytes) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    if (bytes.length < 26) return [];
    const prefix = v.getUint32(0);
    if (prefix === 0x89504e47 && v.getUint32(12) === 0x49484452) return [v.getUint32(16), v.getUint32(20)];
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
  const wrap = image => ({ image, width: image.width, height: image.height });
  function canvas(w, h) {
    if (!valid(w, h)) throw env.error('IllegalArgumentException');
    allocate(w * h * 4);
    const node = document.createElement('canvas');
    node.width = w; node.height = h;
    return node;
  }
  function context(b) {
    if (b.image instanceof ImageBitmap) {
      const node = canvas(b.width, b.height);
      node.getContext('2d', { willReadFrequently: true }).drawImage(b.image, 0, 0);
      b.image.close();
      b.image = node;
    }
    return b.image.getContext('2d');
  }
  async function decode(bytes, opts) {
    const [w, h] = dimensions(bytes);
    if (!valid(w, h)) return 0;
    if (opts) {
      opts.outWidth = w; opts.outHeight = h;
      if (opts.inJustDecodeBounds) return 0;
    }
    const scale = Math.max(1, opts?.inSampleSize || 1);
    const size = { resizeWidth: Math.ceil(w / scale), resizeHeight: Math.ceil(h / scale) };
    allocate(size.resizeWidth * size.resizeHeight * 4);
    try {
      const image = await createImageBitmap(new Blob([bytes]), size);
      return wrap(image);
    } catch { return 0; }
  }
  env.decodeImage = decode;
  function pixels(b, dest, start, stride, x, y, w, h) {
    if (!valid(w, h) || x < 0 || y < 0 || x + w > b.width || y + h > b.height) throw env.error('IllegalArgumentException');
    const rgba = context(b).getImageData(x, y, w, h).data;
    for (let row = 0, pos = 0; row < h; row++, start += stride) {
      for (let col = 0; col < w; col++, pos += 4) {
        dest[start + col] = rgba[pos + 3] << 24 | rgba[pos] << 16 | rgba[pos + 1] << 8 | rgba[pos + 2];
      }
    }
  }
  api('BitmapFactory$Options BitmapFactory Bitmap', (o, name, a, m, type) => {
    const [x, y, z, opts] = a;
    switch (name) {
      case '<init>': return;
      case 'decodeResource': return env.drawable(y) || env.asset(env.resource(y)).then(bytes => decode(bytes, z));
      case 'decodeStream': return decode(x.stream.bytes, z);
      case 'decodeByteArray': return decode(x.subarray(y, y + z), opts);
      case 'getWidth': return o.width;
      case 'getHeight': return o.height;
      case 'getAllocationByteCount': return o.width * o.height * 4;
      case 'getPixel': {
        const value = [0];
        pixels(o, value, 0, 1, x, y, 1, 1);
        return value[0];
      }
      case 'getPixels': return pixels(o, ...a);
      case 'createBitmap': {
        if (typeof x === 'number') return wrap(canvas(x, y));
        const node = canvas(y, z), ctx = node.getContext('2d');
        const image = ctx.createImageData(y, z);
        for (let i = 0; i < y * z; i++) {
          const value = x[i];
          image.data[i * 4] = value >> 16 & 255;
          image.data[i * 4 + 1] = value >> 8 & 255;
          image.data[i * 4 + 2] = value & 255;
          image.data[i * 4 + 3] = value >>> 24;
        }
        ctx.putImageData(image, 0, 0);
        return wrap(node);
      }
      case 'createScaledBitmap': {
        if (x.width === y && x.height === z) return x;
        const node = canvas(y, z);
        node.getContext('2d').drawImage(x.image, 0, 0, y, z);
        return wrap(node);
      }
      case 'recycle':
        if (o.image instanceof ImageBitmap) o.image.close();
        else o.image.width = 0;
        return;
      case 'compress':
        return new Promise(resolve => context(o).canvas.toBlob(resolve, 'image/png')).then(async blob => {
          if (!blob) return false;
          env.writeBytes(z, new Uint8Array(await blob.arrayBuffer()));
          return true;
        });
      default: unsupported(type, name);
    }
  });
  api('LruCache', (o, name, [key, value], m, type) => {
    if (name === '<init>') {
      o.items = new Map(); o.size = 0; o.max = Math.min(key, 16 * 1024 * 1024); return;
    }
    const old = o.items.get(key);
    if (name === 'get') {
      if (old) { o.items.delete(key); o.items.set(key, old); }
      return old;
    }
    const bytes = image => image.width * image.height * 4;
    if (name === 'put') {
      if (old) { o.size -= bytes(old); o.items.delete(key); }
      o.items.set(key, value); o.size += bytes(value);
    } else if (name !== 'trimToSize') unsupported(type, name);
    const max = name === 'trimToSize' ? key : o.max;
    while (o.items.size && (o.size > max || o.items.size > 256)) {
      const [first, image] = o.items.entries().next().value;
      o.items.delete(first); o.size -= bytes(image);
    }
    return old;
  });
};
