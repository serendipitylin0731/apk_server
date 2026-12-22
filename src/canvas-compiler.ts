import { ensure, type CanvasDex, type DexMethod, type MethodBody } from './canvas-dex';

// Convert each method into a JavaScript function at load time. Only numeric
// literals and validated register indices enter the generated source. All DEX
// names, filenames and string constants stay in a separate data table.
// https://source.android.com/docs/core/runtime/dalvik-bytecode
const binary = ['+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>', '>>>'];
const conditions = ['===', '!==', '<', '>=', '>', '<='];
const wide = (type: string) => type === 'J' || type === 'D';

function arithmetic(op: number, left: string, right: string) {
  if (op >= 22) {
    const mode = op >= 27 ? 'D' : 'F';
    return `${mode}b(${mode}(${left})${binary[(op - 22) % 5]}${mode}(${right}))`;
  }
  if (op >= 11) {
    op -= 11;
    if (op >= 8) {
      const target = op === 10 ? `BigInt.asUintN(64,${left})` : left;
      return `BigInt.asIntN(64,${target}${op === 8 ? '<<' : '>>'}BigInt(${right}&63))`;
    }
    return `BigInt.asIntN(64,${left}${binary[op]}${right})`;
  }
  if (op === 2) { return `Math.imul(${left},${right})`; }
  if (op === 3 || op === 4) { return `divide(${left},${right},${op === 4})`; }
  return `((${left}${binary[op]}(${right}))|0)`;
}

function conversion(op: number, value: string) {
  const x = value;
  return [
    `(-${x}|0)`, `~${x}`, `BigInt.asIntN(64,-${x})`, `~${x}`,
    `Fb(-F(${x}))`, `Db(-D(${x}))`, `BigInt(${x})`, `Fb(${x})`, `Db(${x})`,
    `Number(BigInt.asIntN(32,${x}))`, `Fb(Number(${x}))`, `Db(Number(${x}))`,
    `cast(F(${x}))`, `cast(F(${x}),true)`, `Db(F(${x}))`,
    `cast(D(${x}))`, `cast(D(${x}),true)`, `Fb(D(${x}))`,
    `(${x}<<24>>24)`, `(${x}&65535)`, `(${x}<<16>>16)`
  ][op - 0x7b];
}

function parameters(method: Pick<DexMethod, 'args'>, registers: string[], isStatic: boolean) {
  const args: string[] = [];
  let i = 0;
  if (!isStatic) { args.push(registers[i++]); }
  for (const type of method.args) {
    args.push(registers[i++]);
    if (wide(type)) { i++; }
  }
  ensure(i === registers.length, '调用参数不匹配');
  return args;
}

interface Budget { payload: number; source: number; references: Set<number> }
function translate(dex: CanvasDex, body: MethodBody, budget: Budget) {
  const { fields, strings, methods, types } = dex.info;
  const { id, registers, inputs, code, handlers } = body;
  const ref = (kind: 'site' | 'string' | 'field' | 'method' | 'type', n: number) => body.refs?.[kind](n) ?? n;
  const method = methods[id], words = code.length / 2;
  const register = (i: number) => {
    ensure(Number.isInteger(i) && i >= 0 && i < registers, '寄存器越界');
    return 'r' + i;
  };
  const names = Array.from({ length: registers }, (_, i) => register(i));
  const args = parameters(method, names.slice(registers - inputs), !!method.static);
  const locals = names.filter(name => !args.includes(name));
  const labels = new Set<number>([0]);
  const calls = new Set<number>();
  const blocks = new Map<number, string>();
  const at = (i: number) => { ensure(i >= 0 && i < words); return code.readUInt16LE(i * 2); };
  const int = (i: number) => (at(i + 1) << 16) | at(i);
  const short = (n: number) => n << 16 >> 16;
  const byte = (n: number) => n << 24 >> 24;
  let branches = false, intArrays = false;
  const branch = (from: number, to: number) => {
    branches = true;
    labels.add(to);
    return `${to <= from ? 'tick();' : ''}b=${to};continue;`;
  };
  const traps = handlers.length > 0;
  for (const { start, end, targets } of handlers) {
    labels.add(start);
    if (end < words) { labels.add(end); }
    for (const [, target] of targets) { labels.add(target); }
  }
  for (let pc = 0; pc < words;) {
    const start = pc, first = at(pc++), op = first & 255, hi = first >>> 8;
    const a = hi & 15, b = hi >> 4;
    const word = () => at(pc++);
    const number = () => { const n = int(pc); pc += 2; return n; };
    const put = (index: number, rhs: string) => `${register(index)}=${rhs};`;
    const group = (range: boolean) => {
      const base = word();
      if (range) {
        // Kotlin default masks and wide Compose arguments can span more
        // than 64 words. Every register and the callee arity are checked.
        ensure(hi <= 97);
        return Array.from({ length: hi }, (_, i) => register(base + i));
      }
      ensure(b <= 5);
      return [base & 15, base >> 4 & 15, base >> 8 & 15, base >> 12, a].slice(0, b).map(register);
    };
    let s = '';
    if (op === 0 && hi) {
      const count = word();
      if (hi === 1) { pc += 2 + count * 2; }
      else if (hi === 2) { pc += count * 4; }
      else { ensure(hi === 3); const n = number(); ensure(n >= 0); pc += Math.ceil(n * count / 2); }
      ensure(pc <= words);
      continue;
    } else if (op === 0) { s = ''; }
    else if (op <= 9) {
      const mode = (op - 1) % 3;
      s = mode === 0 ? put(a, register(b)) : mode === 1 ? put(hi, register(word())) : put(word(), register(word()));
    } else if (op <= 13) { s = put(hi, op === 13 ? 'exc' : 'result'); }
    else if (op === 14) { s = 'return;'; }
    else if (op <= 17) { s = `return ${register(hi)};`; }
    else if (op === 18) { s = put(a, String(b << 28 >> 28)); }
    else if (op === 19 || op === 22) { s = put(hi, short(word()) + (op === 22 ? 'n' : '')); }
    else if (op === 20 || op === 21 || op === 23) {
      const literal = op === 21 ? word() << 16 : number();
      if (op !== 23 && literal > 0x01000000) budget.references.add(literal);
      s = put(hi, literal + (op === 23 ? 'n' : ''));
    }
    else if (op === 24) {
      ensure(pc + 4 <= words);
      s = put(hi, code.readBigInt64LE(pc * 2) + 'n'); pc += 4;
    } else if (op === 25) { s = put(hi, (BigInt(short(word())) << 48n) + 'n'); }
    else if (op === 26 || op === 27) {
      const key = ref('string', op === 26 ? word() : number());
      ensure(key >= 0 && key < strings.length);
      s = put(hi, `str[${key}]`);
    } else if (op === 28) { const t = ref('type', word()); ensure(types[t]); s = put(hi, `clazz(${t})`); }
    else if (op === 29 || op === 30) { register(hi); } // Serialized callbacks have exclusive access.
    else if (op === 31) { const t = ref('type', word()); ensure(types[t]); s = `checkCast(${register(hi)},${t});`; }
    else if (op === 32) { const t = ref('type', word()); ensure(types[t]); s = put(a, `+isA(${register(b)},${t})`); }
    else if (op === 33) { s = put(a, `lengthOf(${register(b)})`); }
    else if (op === 34) { const t = ref('type', word()); ensure(types[t]); s = put(hi, `make(${t})`); }
    else if (op === 35) {
      const t = ref('type', word()); ensure(types[t]?.startsWith('['));
      intArrays ||= types[t] === '[I';
      s = put(a, `arr(${t},${register(b)})`);
    }
    else if (op === 36 || op === 37) {
      const t = ref('type', word()); ensure(types[t]?.startsWith('['));
      const values = group(op === 37);
      s = `result=arr(${t},${values.length},[${values}]);`;
    } else if (op === 38) {
      const offset = start + number(), width = at(offset + 1), count = int(offset + 2);
      ensure(at(offset) === 0x300 && [1, 2, 4, 8].includes(width) && count >= 0 && (budget.payload -= count) >= 0);
      const base = (offset + 4) * 2;
      ensure(base + width * count <= code.length);
      const values = Array.from({ length: count }, (_, i) => width === 8
        ? code.readBigInt64LE(base + i * width) + 'n' : String(code.readIntLE(base + i * width, width)));
      s = `fill(${register(hi)},[${values}]);`;
    } else if (op === 39) { s = `throw ${register(hi)};`; }
    else if (op <= 42 && op >= 40) {
      s = branch(start, start + (op === 40 ? byte(hi) : op === 41 ? short(word()) : number()));
    } else if (op === 43 || op === 44) {
      const offset = start + number(), count = at(offset + 1);
      ensure(at(offset) === (op - 42) * 256 && count <= 512 && (budget.payload -= count) >= 0);
      const base = offset + 2;
      s = `switch(${register(hi)}){`;
      for (let i = 0; i < count; i++) {
        const key = op === 43 ? int(base) + i : int(base + i * 2);
        const delta = int(base + (op === 43 ? 2 : count * 2) + i * 2);
        s += `case ${key}:${branch(start, start + delta)}`;
      }
      s += '}';
    } else if (op >= 45 && op <= 49) {
      const src = word();
      s = put(hi, `cmp(${op},${register(src & 255)},${register(src >> 8)})`);
    } else if (op >= 50 && op <= 61) {
      const two = op < 56;
      s = `if(${register(two ? a : hi)}${conditions[(op - 50) % 6]}${two ? register(b) : '0'}){${branch(start, start + short(word()))}}`;
    } else if (op >= 0x44 && op <= 0x51) {
      const pair = word(), array = register(pair & 255), key = register(pair >> 8);
      s = op < 0x4b ? put(hi, `getAt(${array},${key},${op})`) : `setAt(${array},${key},${register(hi)});`;
    } else if (op >= 0x52 && op <= 0x6d) {
      const key = ref('field', word()); ensure(fields[key]);
      if (op <= 0x58) { s = put(a, `get(${register(b)},${key})`); }
      else if (op <= 0x5f) { s = `set(${register(b)},${key},${register(a)});`; }
      else if (op <= 0x66) { s = put(hi, `load(${key})`); }
      else { s = `store(${key},${register(hi)});`; }
    } else if (op >= 0x6e && op <= 0x78 && op !== 0x73) {
      const mid = ref('method', word()), mode = op >= 0x74 ? op - 0x74 : op - 0x6e;
      const target = methods[mid];
      ensure(target);
      const operands = parameters(target, group(op >= 0x74), mode === 3);
      calls.add(mid);
      s = `result=@${mid}@invoke(${mid},${mode}${operands.length ? ',' : ''}${operands});`;
    } else if (op >= 0x7b && op <= 0x8f) { s = put(a, conversion(op, register(b))); }
    else if (op >= 0x90 && op <= 0xaf) {
      const pair = word();
      s = put(hi, arithmetic(op - 0x90, register(pair & 255), register(pair >> 8)));
    } else if (op >= 0xb0 && op <= 0xcf) { s = put(a, arithmetic(op - 0xb0, register(a), register(b))); }
    else if (op >= 0xd0 && op <= 0xe2) {
      const pair = word(), small = op >= 0xd8;
      const src = register(small ? pair & 255 : b), imm = String(small ? byte(pair >> 8) : short(pair));
      const operator = op - (small ? 0xd8 : 0xd0);
      s = put(small ? hi : a, operator === 1 ? arithmetic(operator, imm, src) : arithmetic(operator, src, imm));
    } else if (op === 0xfc || op === 0xfd) {
      const index = ref('site', word()), site = dex.info.dynamic?.[index];
      ensure(site, '缺少动态调用点');
      const args = parameters(site, group(op === 0xfd), true);
      s = `result=dynamic(${index},[${args}]);`;
    } else { throw new Error('DEX 暂不支持指令 0x' + op.toString(16)); }
    blocks.set(start, s);
  }
  for (const label of labels) { ensure(blocks.has(label), '跳转目标错误'); }
  const flow = branches || traps;
  let source = `(${args}){let result,exc,b=0${locals.length ? ',' : ''}${locals};tick();`;
  if (flow) { source += 'for(;;){' + (traps ? 'try{' : '') + 'switch(b){'; }
  for (const [offset, statement] of blocks) {
    if (flow && labels.has(offset)) { source += `case ${offset}:` + (traps ? `b=${offset};` : ''); }
    source += statement;
  }
  if (flow) {
    source += 'default:fail();}';
    if (traps) { source += `}catch(error){b=trap(${id},b,error);exc=error;}`; }
    source += '}';
  }
  source += '}';
  ensure((budget.source -= source.length) >= 0, '生成代码超限');
  return { id, source, calls, intArrays };
}

// Propagate asynchronous boundaries only from APIs that read data or decode
// images. Arithmetic, drawing loops, collection callbacks and hit testing stay
// synchronous. Interface calls include implementations in the calling APK.
export function compileCanvas(dex: CanvasDex) {
  const budget = { payload: 16_000, source: 1550_000, references: new Set<number>() };
  const parts = [];
  // References may bring in another class or a definition in classesN.dex.
  for (const body of dex.bodies) {
    parts.push(translate(dex, body, budget));
    dex.expand?.();
  }
  const { methods, types } = dex.info;
  const asyncIds = new Set<number>();
  const callers = new Map<number, number[]>();
  const overrides = new Map<string, number[]>();
  const keys = methods.map(({ name, args, result, static: staticMethod }, i) => {
    if (staticMethod || name.startsWith('<')) { return ''; }
    const key = name + '(' + args.join('') + ')' + result;
    const group = overrides.get(key) ?? [];
    group.push(i); overrides.set(key, group);
    return key;
  });
  const asyncApis = new Set([
    ...['Landroid/app/', 'Landroidx/fragment/app/', 'Landroid/support/v4/app/'].flatMap(pkg =>
      ['FragmentTransaction;commitNow', 'FragmentTransaction;commitNowAllowingStateLoss',
        'FragmentManager;executePendingTransactions', 'FragmentManager;popBackStackImmediate'].map(method => pkg + method)),
    ...['Ljava/net/URLConnection;', 'Ljava/net/HttpURLConnection;', 'Ljavax/net/ssl/HttpsURLConnection;', 'Ljava/net/URL;']
      .flatMap(owner => ['openStream', 'connect', 'getInputStream', 'getResponseCode', 'getResponseMessage',
        'getErrorStream', 'getHeaderField', 'getContentLength', 'getContentType'].map(name => owner + name)),
    'Landroid/content/res/Resources;openRawResource', 'Landroid/graphics/BitmapFactory;decodeResource',
    'Landroid/content/res/AssetManager;open', 'Landroid/graphics/BitmapFactory;decodeStream',
    'Landroid/graphics/BitmapFactory;decodeByteArray', 'Landroid/graphics/Typeface;createFromAsset',
    'Landroid/content/ContentResolver;openInputStream', 'Ljava/util/zip/ZipInputStream;getNextEntry',
    'Ljava/security/MessageDigest;digest', 'Landroid/graphics/Bitmap;compress'
  ]);
  const queue: number[] = [];
  methods.forEach((m, i) => { if (asyncApis.has(types[m.owner] + m.name)) { queue.push(i); } });
  for (const { id, calls } of parts) {
    for (const target of calls) {
      const list = callers.get(target) ?? [];
      list.push(id); callers.set(target, list);
    }
  }
  const expanded = new Set<string>();
  for (let k = 0; k < queue.length; k++) {
    const id = queue[k];
    if (asyncIds.has(id)) { continue; }
    asyncIds.add(id);
    const key = keys[id];
    if (key && !expanded.has(key)) { expanded.add(key); queue.push(...overrides.get(key)!); }
    for (const caller of callers.get(id) ?? []) { queue.push(caller); }
  }
  const code = parts.map(({ id, source }) => {
    const async = asyncIds.has(id);
    ensure(!async || methods[id].name !== '<clinit>', '静态初始化包含异步操作');
    return `${id}:${async ? 'async ' : ''}function m${id}` +
      source.replace(/@(\d+)@/g, (_, target) => asyncIds.has(Number(target)) ? 'await ' : '');
  }).join(',\n');
  const traps = Object.fromEntries(dex.bodies.filter(body => body.handlers.length).map(body => [body.id, body.handlers]));
  // Only synchronous pixel transforms may lend their local int[] buffers
  // to a later transform. The runtime separately tracks escaping references.
  const pixelMethods = parts.filter(part => part.intArrays && !asyncIds.has(part.id) &&
    [...part.calls].some(i => types[methods[i].owner] === 'Landroid/graphics/Bitmap;' &&
      methods[i].name === 'getPixels')).map(part => part.id);
  return {
    script: '({F,Fb,D,Db,str,make,arr,fill,clazz,checkCast,isA,dynamic,invoke,get,set,load,store,getAt,setAt,lengthOf,cmp,divide,cast,tick,trap,fail})=>({' + code + '})',
    references: budget.references,
    data: { ...dex.info, traps, pixelMethods }
  };
}
