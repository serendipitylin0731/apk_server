module.exports = function bitmap(env) {
  'use strict';
  const { api, allocate, unsupported } = env;
  function valid(w, h) {
    return Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 &&
      w <= 8192 && h <= 8192 && w * h <= 6 * 1024 * 1024;
  }
  const dimensions = env.dimensions;
  const wrap = image => ({ image, width: image.width, height: image.height });
  function canvas(w, h, replacing = false) {
    if (!valid(w, h)) throw env.error('IllegalArgumentException');
    allocate(w * h * 4, replacing);
    const node = document.createElement('canvas');
    node.width = w; node.height = h;
    return node;
  }
  function context(b) {
    if (b.image instanceof ImageBitmap) {
      // The old backing store is closed immediately after the copy.
      const node = canvas(b.width, b.height, true);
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
    await env.allocateImage(size.resizeWidth * size.resizeHeight * 4);
    try {
      const image = await createImageBitmap(new Blob([bytes]), size);
      return wrap(image);
    } catch { return 0; }
  }
  env.decodeImage = decode;
  function checkRegion(b, x, y, w, h) {
    if (!b?.image) throw env.error('NullPointerException', 'Bitmap 缺少源位图');
    if (!valid(w, h) || !Number.isInteger(x) || !Number.isInteger(y) ||
        x < 0 || y < 0 || x + w > b.width || y + h > b.height) {
      throw env.error('IllegalArgumentException', 'Bitmap 取图区域超出源图边界或尺寸无效');
    }
  }
  function subset(source, left = 0, top = 0, width = source?.width, height = source?.height, matrix) {
    checkRegion(source, left, top, width, height);
    if (source.recycled) throw env.error('IllegalArgumentException', 'Bitmap 已被回收');
    if (matrix) unsupported('Bitmap', 'createBitmap(Matrix)');
    // Copy only the requested pixels. The caller can recycle or draw into
    // the original atlas immediately after taking this snapshot.
    const node = canvas(width, height);
    node.getContext('2d').drawImage(source.image, left, top, width, height, 0, 0, width, height);
    return wrap(node);
  }
  function checkRows(colors, offset, stride, width, height) {
    if (!colors) throw env.error('NullPointerException', 'Bitmap 缺少像素数组');
    if (!valid(width, height) || !Number.isInteger(stride) || Math.abs(stride) < width) {
      throw env.error('IllegalArgumentException', 'Bitmap 像素数组的尺寸或行跨度无效');
    }
    const last = offset + (height - 1) * stride;
    if (!Number.isInteger(offset) || !Number.isInteger(colors.length) ||
        Math.min(offset, last) < 0 || Math.max(offset, last) + width > colors.length) {
      throw env.error('ArrayIndexOutOfBoundsException', 'Bitmap 像素区域超出数组范围');
    }
  }
  // Pixel transforms often read and write the same size. Refill that
  // transfer buffer, never the source bitmap. Do not pin it across frames.
  let readback, clearing = false;
  function discard() { readback = undefined; clearing = false; }
  function fromColors(colors, offset, stride, width, height) {
    checkRows(colors, offset, stride, width, height);
    const node = canvas(width, height), ctx = node.getContext('2d');
    let image = readback;
    readback = undefined;
    if (image?.width !== width || image.height !== height) {
      allocate(width * height * 4, true);
      image = ctx.createImageData(width, height);
    }
    for (let row = 0, pos = 0; row < height; row++, offset += stride) {
      for (let col = 0; col < width; col++, pos += 4) {
        const value = colors[offset + col];
        image.data[pos] = value >> 16 & 255;
        image.data[pos + 1] = value >> 8 & 255;
        image.data[pos + 2] = value & 255;
        image.data[pos + 3] = value >>> 24;
      }
    }
    ctx.putImageData(image, 0, 0);
    return wrap(node);
  }
  function pixels(b, dest, start, stride, x, y, w, h) {
    if (b.recycled) throw env.error('IllegalStateException', 'Bitmap 已被回收');
    if (w === 0 || h === 0) return;
    checkRegion(b, x, y, w, h);
    checkRows(dest, start, stride, w, h);
    readback = undefined;
    const ctx = context(b);
    allocate(w * h * 4, true);
    const image = ctx.getImageData(x, y, w, h);
    const rgba = image.data;
    if (w * h > 1) {
      readback = image;
      if (!clearing) { clearing = true; queueMicrotask(discard); }
    }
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
        // Android overloads accept either a source bitmap, ARGB data or
        // dimensions. The DEX descriptor distinguishes a null reference from 0.
        const start = m.args[0] === 'Landroid/util/DisplayMetrics;' ? 1 : 0;
        const args = start ? a.slice(1) : a;
        switch (m.args[start]) {
          case 'Landroid/graphics/Bitmap;': return subset(...args);
          case '[I': return args.length === 4 ? fromColors(args[0], 0, args[1], args[1], args[2]) : fromColors(...args);
          case 'I': return wrap(canvas(args[0], args[1]));
          default: unsupported(type, name);
        }
      }
      case 'createScaledBitmap': {
        if (x.width === y && x.height === z) return x;
        const node = canvas(y, z);
        node.getContext('2d').drawImage(x.image, 0, 0, y, z);
        return wrap(node);
      }
      case 'isRecycled': return !!o.recycled;
      case 'recycle':
        if (o.recycled) return;
        o.recycled = true;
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
