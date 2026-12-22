// Standard DEX 035–040. References are local to each file. Resolve them
// into a single compact table before code generation, keeping framework
// libraries out of the browser and respecting a budget shared by all files.
// https://source.android.com/docs/core/runtime/dex-format
export function ensure(ok: unknown, why = '数据越界'): asserts ok {
  if (!ok) { throw new Error('DEX ' + why); }
}
export interface DexMethod {
  owner: number; name: string; args: string[]; result: string; static?: boolean; native?: boolean;
}
export interface DexField { owner: number; name: string; type: string }
export interface Handler { start: number; end: number; targets: [number, number][] }
interface DexSite {
  name: string; args: string[]; result: string;
  op: 'lambda' | 'concat' | 'unsupported';
  target?: number; kind?: number; arity?: number; type?: number;
  recipe?: number; constants?: number[];
}
export interface DexRefs {
  site(i: number): number;
  type(i: number): number; field(i: number): number; method(i: number): number; string(i: number): number;
}
export interface MethodBody {
  id: number; registers: number; inputs: number; code: Buffer; handlers: Handler[]; refs?: DexRefs;
}
export interface DexInfo {
  dynamic?: DexSite[];
  strings: string[]; types: string[]; parents: number[]; interfaces?: number[][];
  fields: DexField[]; methods: DexMethod[]; initial: [number, number | string][];
}
export interface CanvasDex {
  info: DexInfo; bodies: MethodBody[];
  expand?(): void;
}
export const dexLimits = { bytes: 24 * 1024 * 1024, files: 12 };

export function readDex(source: Buffer | readonly Buffer[], roots?: readonly string[]): CanvasDex {
  const files = Buffer.isBuffer(source) ? [source] : source;
  ensure(files.length && files.length <= dexLimits.files &&
    files.reduce((n, data) => n + data.length, 0) <= dexLimits.bytes, '代码文件超过轻量预览上限');
  const types: string[] = [], parents: number[] = [], interfaces: number[][] = [], strings: string[] = [];
  const dynamic: DexSite[] = [];
  const methods: DexMethod[] = [], fields: DexField[] = [], initial: DexInfo['initial'] = [], bodies: MethodBody[] = [];
  const byType = new Map<string, number>(), byString = new Map<string, number>();
  const byField = new Map<string, number>(), byMethod = new Map<string, number>();
  const classes = new Map<string, () => void>(), queue: string[] = [], pending = new Set<string>();
  const defined = new Set<number>(), declaredFields = new Set<number>();
  let wordsLeft = 100_000, handlerBudget = 3000, memberBudget = 7600, staticBudget = 128_000;
  let stringBudget = 480_000, signatureBudget = 512_000, scanBudget = 4000000;
  let classBudget = 36000, classLinks = 0, interfaceBudget = 3000;
  const schedule = (name: string) => {
    // Platform and compatibility libraries are provided by the adapters.
    // Never resolve an APK-defined class as an android.* implementation.
    if (/^L(?:android|androidx|java|javax|dalvik|kotlin|kotlinx|org\/jetbrains|com\/google\/android\/material)\//.test(name)) return;
    if (classes.has(name) && !pending.has(name)) {
      ensure(queue.length < 720, '引用的应用类过多');
      queue.push(name); pending.add(name);
    }
  };
  function internType(name: string) {
    const id = byType.get(name);
    if (id !== undefined) return id;
    ensure(types.length < 2200, '类型数量超限');
    const index = types.length;
    types.push(name); parents.push(-1); interfaces.push([]); byType.set(name, index);
    schedule(name);
    return index;
  }
  function internString(value: string) {
    const id = byString.get(value);
    if (id !== undefined) return id;
    ensure(strings.length < 10000 && (stringBudget -= value.length) >= 0, '字符串超限');
    byString.set(value, strings.length);
    strings.push(value);
    return strings.length - 1;
  }
  function indexFile(data: Buffer) {
    ensure(data.length >= 112 && /^dex\n(?:03[5-9]|040)\x00$/.test(data.toString('latin1', 0, 8)), '格式不受支持');
    const span = (p: number, size: number) => ensure(Number.isSafeInteger(p) && p >= 0 && size >= 0 && p + size <= data.length);
    const u16 = (p: number) => { span(p, 2); return data.readUInt16LE(p); };
    const u32 = (p: number) => { span(p, 4); return data.readUInt32LE(p); };
    ensure(u32(32) === data.length && u32(36) === 112 && u32(40) === 0x12345678, '头部不完整');
    function table(pos: number, stride: number, limit: number) {
      const count = u32(pos), offset = u32(pos + 4);
      ensure(count <= limit && (!count || offset >= 112), '表大小不受支持');
      span(offset, count * stride);
      return { count, at(i: number) {
        ensure(Number.isInteger(i) && i >= 0 && i < count, '引用越界');
        return offset + i * stride;
      } };
    }
    const strTable = table(56, 4, 300000), typeTable = table(64, 4, 65535), protoTable = table(72, 12, 65535);
    const fieldTable = table(80, 8, 65536), methodTable = table(88, 8, 65536), classTable = table(96, 32, 36000);
    ensure(strTable.count && typeTable.count && (classBudget -= classTable.count) >= 0, '类型或类表异常');
    let cursor = 0;
    const leb = (signed = false) => {
      let result = 0;
      for (let shift = 0; shift <= 28; shift += 7) {
        span(cursor, 1);
        const byte = data[cursor++];
        result |= (byte & 127) << shift;
        if (byte < 128) {
          if (signed) return shift < 28 && (byte & 64) ? result | (-1 << (shift + 7)) : result;
          ensure(result >= 0 && (shift < 28 || byte < 8));
          return result;
        }
      }
      throw new Error('DEX 可变长度整数错误');
    };
    const pool = new Map<number, string>();
    function string(i: number) {
      const found = pool.get(i);
      if (found !== undefined) return found;
      const saved = cursor; cursor = u32(strTable.at(i));
      const size = leb();
      ensure(size <= 32768 && (scanBudget -= size) >= 0, '字符串过长');
      // Modified UTF-8 encodes UTF-16 surrogate pairs as two three-byte units.
      const units = new Uint16Array(size);
      const tail = () => { const b = data[cursor++]; ensure((b & 192) === 128); return b & 63; };
      for (let j = 0; j < size; j++) {
        const b = data[cursor++];
        ensure(b > 0 && (b < 128 || (b >= 192 && b < 240)), '字符串编码错误');
        units[j] = b < 128 ? b : b < 224 ? (b & 31) << 6 | tail() : (b & 15) << 12 | tail() << 6 | tail();
      }
      ensure(data[cursor] === 0);
      cursor = saved;
      const text = Buffer.from(units.buffer).toString('utf16le');
      pool.set(i, text);
      return text;
    }
    function descriptor(i: number) {
      const name = string(u32(typeTable.at(i)));
      ensure(name.length <= 240 && /^\[{0,12}(?:[VZBCSIJFD]|L[^\s.;[\]<>\\\x00]+;)$/.test(name), '类型不受支持');
      return name;
    }
    function cached(fn: (id: number) => number) {
      const index = new Map<number, number>();
      return (id: number) => {
        const found = index.get(id);
        if (found !== undefined) return found;
        const n = fn(id); index.set(id, n); return n;
      };
    }
    const signature = (i: number) => {
      const proto = protoTable.at(i), result = descriptor(u32(proto + 4)), pos = u32(proto + 8);
      const count = pos ? u32(pos) : 0;
      ensure(count <= 48, '方法形参超限');
      const args = Array.from({ length: count }, (_, n) => descriptor(u16(pos + 4 + n * 2)));
      return { args, result };
    };
    // DEX 038+ uses mapped call sites for lambdas and string concatenation.
    // Resolve these two compiler conventions without running a bootstrap
    // method or granting access to Java reflection or dynamic code loading.
    function section(tag: number, stride: number) {
      const offset = u32(52);
      if (!offset) return undefined;
      const n = u32(offset);
      ensure(n <= 128, '映射表过大');
      for (let i = 0; i < n; i++) {
        const item = offset + 4 + 12 * i;
        if (u16(item) === tag) return table(item + 4, stride, 65535);
      }
    }
    const sites = section(7, 4), handles = section(8, 8);
    const handle = (index: number) => {
      ensure(handles, '缺少方法句柄表');
      const p = handles.at(index), kind = u16(p);
      ensure(kind >= 4 && kind <= 8, '不支持的调用句柄');
      return { target: refs.method(u16(p + 4)), kind };
    };
    const callSite = (index: number) => {
      ensure(sites && dynamic.length < 512, '缺少调用点或调用点过多');
      const saved = cursor;
      cursor = u32(sites.at(index));
      const count = leb();
      ensure(count >= 3 && count <= 64);
      const items = Array.from({ length: count }, () => {
        span(cursor, 1);
        const tag = data[cursor++], size = 1 + (tag >> 5);
        ensure(size <= 4);
        span(cursor, size);
        const value = data.readUIntLE(cursor, size); cursor += size;
        return { format: tag & 31, value };
      });
      cursor = saved;
      const take = (i: number, format: number) => {
        ensure(items[i]?.format === format, '调用点格式不受支持');
        return items[i].value;
      };
      const bootstrap = handle(take(0, 0x16)), method = methods[bootstrap.target];
      const owner = types[method.owner], name = string(take(1, 0x17)), proto = signature(take(2, 0x15));
      ensure(bootstrap.kind === 4 && name.length <= 192);
      let site: DexSite = { ...proto, name, op: 'unsupported' };
      if (owner === 'Ljava/lang/invoke/LambdaMetafactory;' && ['metafactory', 'altMetafactory'].includes(method.name)) {
        const fn = signature(take(3, 0x15)), impl = handle(take(4, 0x16));
        signature(take(5, 0x15));
        const invoke = methods[impl.target];
        ensure(fn.args.length + proto.args.length === invoke.args.length + Number(![4, 6].includes(impl.kind)), '闭包参数不匹配');
        ensure((impl.kind === 6) === (invoke.name === '<init>'), '无效的闭包构造器');
        site = { ...site, op: 'lambda', ...impl, arity: fn.args.length, type: internType(proto.result) };
      } else if (owner === 'Ljava/lang/invoke/StringConcatFactory;' && ['makeConcat', 'makeConcatWithConstants'].includes(method.name)) {
        const recipe = method.name === 'makeConcat' ? '\x01'.repeat(proto.args.length) : string(take(3, 0x17));
        const constants = items.slice(4).map((_, i) => refs.string(take(i + 4, 0x17)));
        ensure(recipe.length <= 4096 && recipe.split('\x01').length - 1 === proto.args.length &&
          recipe.split('\x02').length - 1 === constants.length, '拼接参数不匹配');
        site = { ...site, op: 'concat', recipe: internString(recipe), constants };
      }
      dynamic.push(site);
      return dynamic.length - 1;
    };
    const refs: DexRefs = {
      site: cached(callSite),
      string: cached(i => internString(string(i))),
      type: cached(i => internType(descriptor(i))),
      field: cached(i => {
        const at = fieldTable.at(i), owner = refs.type(u16(at)), type = descriptor(u16(at + 2)), name = string(u32(at + 4));
        ensure(name.length <= 192, '字段名过长');
        const key = owner + ':' + name + ':' + type;
        const old = byField.get(key);
        if (old !== undefined) return old;
        ensure(fields.length < 3400, '字段数量超限');
        byField.set(key, fields.length);
        fields.push({ owner, name, type });
        return fields.length - 1;
      }),
      method: cached(i => {
        const at = methodTable.at(i), owner = refs.type(u16(at)), name = string(u32(at + 4));
        const { result, args } = signature(u16(at + 2));
        ensure(name.length <= 192, '方法名过长');
        const key = owner + ':' + name + '(' + args.join('') + ')' + result;
        const old = byMethod.get(key);
        if (old !== undefined) return old;
        ensure(methods.length < 4500 && (signatureBudget -= key.length) >= 0, '方法数量超限');
        byMethod.set(key, methods.length);
        methods.push({ owner, name, args, result });
        return methods.length - 1;
      })
    };
    function readBody(id: number, pos: number) {
      const registers = u16(pos), inputs = u16(pos + 2), tries = u16(pos + 6), words = u32(pos + 12);
      ensure(registers <= 256 && inputs <= registers && tries <= 128 && words && words <= 16000 &&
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
            const t = leb(); targets.push([refs.type(t), leb()]);
          }
          if (n <= 0) { targets.push([-1, leb()]); }
          handlers.push({ start: low, end, targets });
        }
        cursor = saved;
      }
      bodies.push({ id, registers, inputs, handlers, refs, code: data.subarray(start, start + words * 2) });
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
    function define(at: number) {
      const owner = refs.type(u32(at)), parent = refs.type(u32(at + 8));
      ensure(parent !== owner && parents[owner] === -1, '无效父类');
      parents[owner] = parent;
      const list = u32(at + 12), members = u32(at + 24), values = u32(at + 28);
      if (list) {
        const n = u32(list);
        ensure(n <= 128 && (interfaceBudget -= n) >= 0);
        for (let j = 0; j < n; j++) interfaces[owner].push(refs.type(u16(list + 4 + j * 2)));
      }
      if (!members) return;
      cursor = members;
      const counts = [leb(), leb(), leb(), leb()];
      const statics: number[] = [];
      for (let kind = 0; kind < 4; kind++) {
        let local = 0;
        ensure((memberBudget -= counts[kind]) >= 0, '类成员超限');
        for (let j = 0; j < counts[kind]; j++) {
          local += leb();
          const flags = leb();
          if (kind < 2) {
            const id = refs.field(local);
            ensure(fields[id].owner === owner && !declaredFields.has(id));
            declaredFields.add(id);
            if (!kind) statics.push(id);
          } else {
            const offset = leb(), id = refs.method(local);
            ensure(methods[id].owner === owner && !defined.has(id));
            defined.add(id);
            methods[id].static = !!(flags & 8);
            if (flags & 0x100) methods[id].native = true;
            if (offset) readBody(id, offset);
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
    }
    for (let i = 0; i < classTable.count; i++) {
      const pos = classTable.at(i), name = descriptor(u32(pos));
      ensure(!classes.has(name), '类定义重复');
      classes.set(name, () => define(pos));
    }
    if (!roots && data.length <= 512 * 1024) {
      for (let i = 0; i < strTable.count; i++) refs.string(i);
    }
  }
  for (const file of files) indexFile(file);
  for (const root of roots ?? classes.keys()) schedule(root);
  const expand = () => {
    if (classLinks === queue.length) return;
    const first = classLinks;
    while (classLinks < queue.length) classes.get(queue[classLinks++])!();
    for (let i = first; i < classLinks; i++) {
      let at = byType.get(queue[i])!;
      for (let j = 0; at !== -1; j++) { ensure(j < 24, '继承层级异常'); at = parents[at]; }
    }
  };
  expand();
  return { info: { strings, types, parents, interfaces, fields, methods, initial, dynamic }, bodies, expand };
}
