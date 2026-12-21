// DEX 035–039, standard (non-quickened) instructions.
// https://source.android.com/docs/core/runtime/dex-format
// Only metadata and bounded method bodies are read in the extension host.
export function ensure(ok: unknown, why = '数据越界'): asserts ok {
  if (!ok) { throw new Error('DEX ' + why); }
}
export interface DexMethod {
  owner: number; name: string; args: string[]; result: string; static?: boolean;
}
export interface DexField { owner: number; name: string; type: string }
export interface Handler { start: number; end: number; targets: [number, number][] }
export interface MethodBody {
  id: number; registers: number; inputs: number; code: Buffer; handlers: Handler[];
}
export interface DexInfo {
  strings: string[]; types: string[]; parents: number[];
  fields: DexField[]; methods: DexMethod[]; initial: [number, number | string][];
}
export interface CanvasDex { info: DexInfo; bodies: MethodBody[] }

export function readDex(data: Buffer): CanvasDex {
  ensure(data.length >= 112 && data.length <= 512 * 1024 && /^dex\n03[5-9]\x00$/.test(data.toString('latin1', 0, 8)), '格式不受支持');
  const span = (p: number, size: number) => ensure(p >= 0 && size >= 0 && p + size <= data.length);
  const u16 = (p: number) => { span(p, 2); return data.readUInt16LE(p); };
  const u32 = (p: number) => { span(p, 4); return data.readUInt32LE(p); };
  ensure(u32(32) === data.length && u32(36) === 112 && u32(40) === 0x12345678, '头部不完整');
  const list = <T>(pos: number, stride: number, limit: number, item: (at: number) => T) => {
    const n = u32(pos), offset = u32(pos + 4);
    ensure(n > 0 && n <= limit && offset >= 112, '表大小不受支持');
    span(offset, n * stride);
    return Array.from({ length: n }, (_, i) => item(offset + i * stride));
  };
  let cursor = 0;
  const leb = (signed = false) => {
    let result = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      span(cursor, 1);
      const byte = data[cursor++];
      result |= (byte & 127) << shift;
      if (byte < 128) {
        if (signed) { return shift < 28 && (byte & 64) ? result | (-1 << (shift + 7)) : result; }
        ensure(result >= 0 && (shift < 28 || byte < 8));
        return result;
      }
    }
    throw new Error('DEX 可变长度整数错误');
  };
  let stringBudget = 320_000;
  const strings = list(56, 4, 6000, at => {
    cursor = u32(at);
    const size = leb();
    ensure(size <= 8192 && (stringBudget -= size) >= 0, '字符串超限');
    // Modified UTF-8 encodes UTF-16 surrogate pairs as two three-byte units.
    let result = '';
    const tail = () => { const b = data[cursor++]; ensure((b & 192) === 128); return b & 63; };
    for (let i = 0; i < size; i++) {
      const b = data[cursor++];
      ensure(b > 0 && (b < 128 || (b >= 192 && b < 240)), '字符串编码错误');
      const unit = b < 128 ? b : b < 224 ? (b & 31) << 6 | tail() : (b & 15) << 12 | tail() << 6 | tail();
      result += String.fromCharCode(unit);
    }
    ensure(data[cursor] === 0);
    return result;
  });
  const string = (i: number) => { ensure(i < strings.length); return strings[i]; };
  const types = list(64, 4, 900, at => {
    const name = string(u32(at));
    ensure(name.length <= 192 && /^\[{0,12}(?:[VZBCSIJFD]|L[\w$/]+;)$/.test(name), '类型不受支持');
    return name;
  });
  const type = (i: number) => { ensure(i < types.length); return types[i]; };
  const prototypes = list(72, 12, 1500, at => {
    const pos = u32(at + 8), count = pos ? u32(pos) : 0;
    ensure(count <= 48, '方法形参超限');
    return { result: type(u32(at + 4)), args: Array.from({ length: count }, (_, i) => type(u16(pos + 4 + i * 2))) };
  });
  const fields = list(80, 8, 1800, at => {
    const owner = u16(at), name = string(u32(at + 4));
    type(owner);
    ensure(name.length <= 192, '字段名过长');
    return { owner, name, type: type(u16(at + 2)) };
  });
  let signatureBudget = 512_000;
  const methods: DexMethod[] = list(88, 8, 2500, at => {
    const owner = u16(at), proto = prototypes[u16(at + 2)], name = string(u32(at + 4));
    type(owner);
    ensure(proto && name.length <= 192 && (signatureBudget -= name.length + proto.args.join('').length + proto.result.length) >= 0);
    return { owner, name, ...proto };
  });
  const parents: number[] = types.map(() => -1);
  const initial: DexInfo['initial'] = [];
  const bodies: MethodBody[] = [];
  const defined = new Set<number>(), declaredFields = new Set<number>();
  let staticBudget = 128_000;
  let wordsLeft = 85_000, handlerBudget = 3000, memberBudget = 6000;
  function readBody(id: number, pos: number) {
    const registers = u16(pos), inputs = u16(pos + 2), tries = u16(pos + 6), words = u32(pos + 12);
    ensure(registers <= 128 && inputs <= registers && tries <= 128 && words && words <= 16000 &&
      (wordsLeft -= words) >= 0 && (handlerBudget -= tries) >= 0, '方法体超限');
    const method = methods[id];
    const needed = method.args.reduce((k, arg) => k + (arg === 'D' || arg === 'J' ? 2 : 1), method.static ? 0 : 1);
    ensure(needed === inputs, '参数寄存器错误');
    const start = pos + 16;
    span(start, words * 2);
    const handlers: Handler[] = [];
    if (tries) {
      const table = start + 2 * (words + (words & 1)), base = table + tries * 8;
      const saved = cursor;
      for (let i = 0; i < tries; i++) {
        const at = table + i * 8, low = u32(at), end = low + u16(at + 4);
        ensure(low < end && end <= words);
        cursor = base + u16(at + 6);
        const n = leb(true);
        ensure(Math.abs(n) <= 16 && (handlerBudget -= Math.abs(n)) >= 0);
        const targets: [number, number][] = [];
        for (let j = 0; j < Math.abs(n); j++) {
          const t = leb(); type(t); targets.push([t, leb()]);
        }
        if (n <= 0) { targets.push([-1, leb()]); }
        handlers.push({ start: low, end, targets });
      }
      cursor = saved;
    }
    bodies.push({ id, registers, inputs, handlers, code: data.subarray(start, start + words * 2) });
  }
  function encoded(): number | string {
    span(cursor, 1);
    const tag = data[cursor++], format = tag & 31, width = 1 + (tag >>> 5);
    if (format === 30 || format === 31) { return width - 1; }
    ensure([0, 2, 3, 4, 6, 16, 17, 23].includes(format));
    span(cursor, width);
    let bits = 0n;
    for (let i = 0; i < width; i++) { bits |= BigInt(data[cursor++]) << BigInt(i * 8); }
    if (format === 23) { return string(Number(bits)); }
    if (format === 3) { return Number(bits); }
    const size = format === 6 || format === 17 ? 64 : 32;
    bits = format === 16 || format === 17 ? bits << BigInt(size - 8 * width) : BigInt.asIntN(8 * width, bits);
    return size === 64 ? BigInt.asIntN(64, bits).toString() : Number(BigInt.asIntN(32, bits));
  }
  list(96, 32, 400, at => {
    const owner = u32(at), parent = u32(at + 8), members = u32(at + 24), values = u32(at + 28);
    type(owner);
    ensure(parent < types.length && parent !== owner && parents[owner] === -1, '无效父类');
    parents[owner] = parent;
    if (!members) { return; }
    cursor = members;
    const counts = [leb(), leb(), leb(), leb()];
    const statics: number[] = [];
    for (let kind = 0; kind < 4; kind++) {
      let id = 0;
      ensure((memberBudget -= counts[kind]) >= 0, '类成员超限');
      for (let j = 0; j < counts[kind]; j++) {
        id += leb();
        const flags = leb();
        if (kind < 2) {
          ensure(fields[id]?.owner === owner && !declaredFields.has(id));
          declaredFields.add(id);
          if (!kind) { statics.push(id); }
        } else {
          const offset = leb();
          ensure(methods[id]?.owner === owner && !defined.has(id));
          defined.add(id);
          methods[id].static = !!(flags & 8);
          if (offset) { readBody(id, offset); }
        }
      }
    }
    if (values) {
      cursor = values;
      const count = leb();
      ensure(count <= statics.length);
      for (let i = 0; i < count; i++) {
        const value = encoded();
        ensure(typeof value !== 'string' || (staticBudget -= value.length) >= 0, '静态数据过大');
        initial.push([statics[i], value]);
      }
    }
  });
  for (let i = 0; i < types.length; i++) {
    let at = i;
    for (let j = 0; at !== -1; j++) { ensure(j < 24, '继承层级异常'); at = parents[at]; }
  }
  return { info: { strings, types, parents, fields, methods, initial }, bodies };
}
