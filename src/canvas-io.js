// Byte streams stay in the opaque frame. There are no java.io.File bindings.
module.exports = function streams(env) {
  'use strict';
  const { api, error, bounded, allocate, unsupported } = env;
  const capacity = 8 * 1024 * 1024;
  const decoder = new TextDecoder();
  const input = bytes => ({ bytes, at: 0, view: new DataView(bytes.buffer, bytes.byteOffset, bytes.length) });
  const io = why => error('IOException', why);
  function encode(bytes) {
    if (bytes.toBase64) return bytes.toBase64();
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(text);
  }
  function decode(text) {
    try {
      if (Uint8Array.fromBase64) return Uint8Array.fromBase64(text);
      const data = atob(text), bytes = new Uint8Array(data.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = data.charCodeAt(i);
      return bytes;
    }
    catch { throw error('IllegalArgumentException'); }
  }
  Object.assign(env, { encode, decode, input });
  api('AssetManager', async (o, name, [key]) => ({ stream: input(await env.asset('assets/' + key)) }));
  api('Base64', (o, name, [x]) => name === 'decode' ? decode(x) : encode(x));
  api('MessageDigest', (o, name, [x]) => {
    if (name === 'getInstance' && x === 'SHA-256') return {};
    if (name === 'digest') return crypto.subtle.digest('SHA-256', x).then(b => new Uint8Array(b));
    unsupported('MessageDigest', name);
  });
  const lookup = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let n = i;
    for (let j = 0; j < 8; j++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
    lookup[i] = n;
  }
  const crc = (n, bytes, at = 0, size = bytes.length) => {
    if (at < 0 || size < 0 || at + size > bytes.length) throw io('校验区间无效');
    for (let i = at; i < at + size; i++) n = lookup[(n ^ bytes[i]) & 255] ^ (n >>> 8);
    return n;
  };
  api('CRC32', (o, name, a) => {
    if (name === '<init>') o.crc = -1;
    else if (name === 'update') o.crc = crc(o.crc, ...a);
    else return BigInt(~o.crc >>> 0);
  });
  function read(stream, count) {
    if (stream.at + count > stream.bytes.length) throw io('文件已结束');
    stream.at += count;
    return stream.at - count;
  }
  api('ByteArrayInputStream DataInput DataInputStream InputStream BufferedInputStream InputStreamReader BufferedReader',
    (o, name, [x, offset = 0, length], m, type) => {
      const s = o.stream;
      switch (name) {
        case '<init>':
          o.stream = type === 'ByteArrayInputStream' ? input(x) : x.stream;
          if (type === 'BufferedReader') {
            const text = decoder.decode(o.stream.bytes);
            o.lines = text.split(/\r\n?|\n/);
            if (o.lines.at(-1) === '') o.lines.pop();
            o.line = 0;
          }
          return;
        case 'readLine': return o.lines[o.line++] ?? 0;
        case 'available': return s.bytes.length - s.at;
        case 'mark': s.mark = s.at; return;
        case 'reset': s.at = s.mark; return;
        case 'readAllBytes': {
          const bytes = s.bytes.slice(s.at);
          allocate(bytes.length); s.at = s.bytes.length; return bytes;
        }
        case 'read': {
          if (s.at === s.bytes.length) return -1;
          if (!x) return s.bytes[s.at++];
          const n = length ?? x.length;
          if (offset < 0 || n < 0 || offset + n > x.length) throw error('IndexOutOfBoundsException');
          const count = Math.min(n, s.bytes.length - s.at);
          x.set(s.bytes.subarray(s.at, s.at + count), offset); s.at += count; return count;
        }
        case 'readBoolean': return s.bytes[read(s, 1)] !== 0;
        case 'readByte': return s.view.getInt8(read(s, 1));
        case 'readUnsignedByte': return s.bytes[read(s, 1)];
        case 'readShort': return s.view.getInt16(read(s, 2));
        case 'readUnsignedShort': return s.view.getUint16(read(s, 2));
        case 'readInt': return s.view.getInt32(read(s, 4));
        case 'readLong': return s.view.getBigInt64(read(s, 8));
        case 'close': return;
        default: unsupported(type, name);
      }
    });
  function reserve(s, count) {
    const size = s.at + count;
    if (size > capacity || count < 0) throw io('图片或存档过大');
    if (size > s.bytes.length) {
      const bytes = new Uint8Array(Math.max(s.bytes.length * 2, size));
      allocate(bytes.length);
      bytes.set(s.bytes); s.bytes = bytes; s.view = new DataView(bytes.buffer);
    }
    s.at = size;
    return size - count;
  }
  env.writeBytes = (o, bytes) => {
    const offset = reserve(o.stream, bytes.length);
    o.stream.bytes.set(bytes, offset);
  };
  api('ByteArrayOutputStream DataOutputStream DataOutput OutputStream BufferedOutputStream', (o, name, [x, at, size], m, type) => {
    const s = o.stream;
    switch (name) {
      case '<init>': o.stream = x?.stream ?? input(new Uint8Array(256)); return;
      case 'size': return s.at;
      case 'toByteArray': allocate(s.at); return s.bytes.slice(0, s.at);
      case 'write':
        if (typeof x === 'number') { const index = reserve(s, 1); s.bytes[index] = x; return; }
        env.writeBytes(o, size === undefined ? x : x.subarray(at, at + size)); return;
      case 'toString': return decoder.decode(s.bytes.subarray(0, s.at));
      case 'writeBoolean':
      case 'writeByte': { const pos = reserve(s, 1); s.view.setInt8(pos, x); return; }
      case 'writeShort': { const pos = reserve(s, 2); s.view.setInt16(pos, x); return; }
      case 'writeInt': { const pos = reserve(s, 4); s.view.setInt32(pos, x); return; }
      case 'writeLong': { const pos = reserve(s, 8); s.view.setBigInt64(pos, x); return; }
      default: unsupported(type, name);
    }
  });

  // User-selected ZIPs are read in memory. Check both declared and actual
  // inflation sizes, including the cumulative budget across entries.
  function directory(s) {
    const { view, bytes } = s;
    const u32 = n => view.getUint32(n, true), u16 = n => view.getUint16(n, true);
    let end = bytes.length - 22;
    while (end >= Math.max(0, bytes.length - 65557) && u32(end) !== 0x06054b50) end--;
    if (end < 0 || u32(end) !== 0x06054b50 || u16(end + 10) > 256) throw io('ZIP 无效或条目过多');
    const files = [];
    let start = u32(end + 16), total = 0;
    for (let i = 0; i < u16(end + 10); i++) {
      if (start + 46 > end || u32(start) !== 0x02014b50 || u16(start + 8) & 1) throw io('ZIP 无效或已加密');
      const kind = u16(start + 10), packed = u32(start + 20), size = u32(start + 24);
      const nameLen = u16(start + 28), offset = u32(start + 42);
      if (offset + 30 > end || u32(offset) !== 0x04034b50 || ![0, 8].includes(kind) ||
          size > capacity || (total += size) > 2 * capacity || nameLen > 1024) throw io('ZIP 超出预览限制');
      const pos = offset + 30 + u16(offset + 26) + u16(offset + 28);
      if (pos + packed > end) throw io('ZIP 数据不完整');
      const name = decoder.decode(bytes.subarray(start + 46, start + 46 + nameLen));
      files.push({ name, kind, size, check: u32(start + 16), bytes: bytes.subarray(pos, pos + packed) });
      start += 46 + nameLen + u16(start + 30) + u16(start + 32);
    }
    return files;
  }
  async function advance(o) {
    const entry = o.files.shift();
    if (!entry) return 0;
    const { bytes, size, kind, check } = entry;
    let out = bytes;
    if (kind === 8) {
      allocate(size);
      out = new Uint8Array(size);
      const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
      let n = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value.length > size - n) throw io('ZIP 数据过长');
          out.set(value, n); n += value.length;
        }
      } catch { await reader.cancel().catch(() => {}); throw io('ZIP 解压失败'); }
      if (n !== size) throw io('ZIP 数据不完整');
    }
    if (out.length !== size || (~crc(-1, out) >>> 0) !== check) throw io('ZIP 校验失败');
    o.stream = input(out);
    return entry;
  }
  api('ZipEntry ZipInputStream', (o, name, [x], m, type) => {
    switch (name) {
      case '<init>': o.files = directory(x.stream); return;
      case 'getNextEntry': return advance(o);
      case 'getName': return o.name;
      case 'isDirectory': return o.name.endsWith('/');
      case 'close': return;
      default: unsupported(type, name);
    }
  });
};
