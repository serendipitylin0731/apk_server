// This function and the API adapters are serialized into the sandboxed
// document. Neither the browser code nor an APK method runs in the host.
module.exports = function launchCanvas(data, link, install, activityType, dimensions) {
  'use strict';
  const { types, parents, methods, fields, strings: str, traps } = data;
  const simple = t => t[0] === '[' ? 'Array' : t.slice(t.lastIndexOf('/') + 1, -1);
  const classes = types.map(simple);
  const roots = types.map((_, i) => {
    while (parents[i] >= 0) i = parents[i];
    return i;
  });
  const base = roots.map(i => classes[i]);
  const libraries = new Map(), statics = new Map(), initialized = new Set();
  const table = types.map(() => new Map());
  const signatures = methods.map(m => m.name + '(' + m.args.join('') + ')' + m.result);
  const floatBits = new DataView(new ArrayBuffer(8));
  const F = x => { floatBits.setInt32(0, x); return floatBits.getFloat32(0); };
  const Fb = x => { floatBits.setFloat32(0, x); return floatBits.getInt32(0); };
  const D = x => { floatBits.setBigInt64(0, x); return floatBits.getFloat64(0); };
  const Db = x => { floatBits.setFloat64(0, x); return floatBits.getBigInt64(0); };
  const fromBits = (type, val) => type === 'F' ? F(val) : type === 'D' ? D(val) : val;
  const toBits = (type, val) => type === 'F' ? Fb(val) : type === 'D' ? Db(val) : type === 'Z' ? +!!val : val ?? 0;
  class PreviewError extends Error {}
  class MissingApi extends PreviewError {}
  const fail = (why = '无效的控制流') => { throw new PreviewError(why); };
  const error = (name, message) => Object.assign(new Error(message || name), { javaType: name });
  const slices = 6;
  const memoryLimit = () => {
    throw Object.assign(new PreviewError('本次操作超过当前可用内存预算，请释放内存后重新加载预览。'),
      { name: 'MemoryBudgetError' });
  };
  let operations, bytes, since, ceiling, scratch, transfers, budget, batches;
  function reset() {
    releasePixels();
    operations = bytes = scratch = transfers = 0;
    ceiling = Infinity; budget = undefined; batches = 1;
    since = performance.now();
  }
  function tick() {
    if (++operations > 3000000 || (!(operations & 4095) && performance.now() - since > 2400)) {
      fail('当前操作超过轻量预览计算上限');
    }
  }
  function checkBudget() {
    if (!Number.isSafeInteger(data.memory) || data.memory <= 0) memoryLimit();
    budget ??= data.memory;
    // Periodic samples describe remaining RAM. Only shrink the current
    // slice and never charge past work against the new headroom again.
    ceiling = Math.min(ceiling, bytes + Math.floor(data.memory / slices));
  }
  function allocate(n, temporary = false) {
    checkBudget();
    // Only for temporary buffers used synchronously, one at a time. Keep
    // space for the largest such buffer alongside all retained allocations.
    if (!Number.isSafeInteger(n) || n < 0) memoryLimit();
    if (temporary) {
      scratch = Math.max(scratch, n);
      // A loop cannot assume the browser reclaims every old buffer at once.
      if ((transfers += n) > budget) memoryLimit();
    } else bytes += n;
    if (bytes + scratch > ceiling) memoryLimit();
  }
  async function allocateImage(n) {
    checkBudget();
    // A decoded image may be followed by a pixel read, an ARGB transform
    // and a new bitmap. Check before the synchronous work starts. Only
    // an explicit host measurement can grant another slice of this event's
    // initial allowance. Never reset instruction counters between batches.
    const free = ceiling - bytes - scratch;
    const needed = 4 - spare.filter(buffer => buffer.byteLength >= n).length;
    if (bytes && batches < slices && ceiling < budget && (n > free || (bytes >= free && needed * n > free))) {
      const prior = data.memory;
      const fresh = await env.request('memory').catch(() => 0);
      if (!Number.isSafeInteger(fresh) || fresh <= 0) memoryLimit();
      batches++;
      // A periodic update can race the reply. Respect the smaller reading.
      data.memory = prior === data.memory ? fresh : Math.min(fresh, data.memory);
      ceiling = Math.min(budget, bytes + Math.floor(Math.min(budget, data.memory) / slices));
    }
    allocate(n);
  }
  const bounded = (x, limit = 262144) => {
    if (!Number.isSafeInteger(x) || x < 0 || x > limit) { fail('数组或字符串长度超限'); }
    return x;
  };
  function cmp(op, x, y) {
    if (op !== 49) {
      const decode = op < 47 ? F : D;
      x = decode(x); y = decode(y);
      if (Number.isNaN(x) || Number.isNaN(y)) return op % 2 ? -1 : 1;
    }
    return x < y ? -1 : x > y ? 1 : 0;
  }
  function divide(x, y, mod) {
    if (!y) throw error('ArithmeticException');
    return (mod ? x % y : x / y) | 0;
  }
  function cast(x, wide) {
    x = Math.trunc(x) || 0;
    if (!wide) return Math.max(-2147483648, Math.min(x, 2147483647));
    return x >= 2 ** 63 ? 9223372036854775807n : x <= -(2 ** 63) ? -9223372036854775808n : BigInt(x);
  }
  const clazz = t => ({ typeIndex: t });
  const protocol = (o, t) => {
    for (let i = o?.t; i >= 0; i = parents[i]) if (i === t || data.interfaces?.[i]?.includes(t)) return true;
    return false;
  };
  const isA = (o, t) => o !== 0 && (protocol(o, t) || classes[t] === 'Object' || env.viewType?.(o, classes[t]) ||
    typeof o === 'string' && ['String', 'CharSequence'].includes(classes[t]) ||
    classes[t] === 'Array' && (Array.isArray(o) || ArrayBuffer.isView(o)));
  function checkCast(o, t) {
    if (parents[t] >= 0 && o !== 0 && !protocol(o, t) && table[t].size) throw error('ClassCastException');
  }
  const lengthOf = obj => {
    if (!Array.isArray(obj) && !ArrayBuffer.isView(obj)) throw error('NullPointerException');
    return obj.length;
  };
  // Synchronous pixel transforms commonly use a source and work array.
  // Reuse only private backing stores, never an array the app could keep.
  // Each new store is fully charged and all spares expire after this event.
  const spare = [], local = new WeakSet();
  let frame;
  function releasePixels() { spare.length = 0; }
  function retain(v) { if (typeof v === 'object') local.delete(v); }
  function transform(fn) {
    return (...args) => {
      const caller = frame;
      frame = [];
      try {
        const result = fn(...args);
        if (!(result instanceof Promise)) {
          for (const array of frame) {
            if (!local.delete(array) || array === result) continue;
            spare.push(array.buffer);
            spare.sort((a, b) => a.byteLength - b.byteLength);
            if (spare.length > 2) spare.shift();
          }
        }
        return result;
      } finally { frame = caller; }
    };
  }
  function pixels(n) {
    const size = n * Int32Array.BYTES_PER_ELEMENT;
    const match = spare.findIndex(buffer => buffer.byteLength >= size);
    if (match < 0) allocate(size);
    const array = match < 0 ? new Int32Array(n) : new Int32Array(spare.splice(match, 1)[0], 0, n).fill(0);
    frame.push(array); local.add(array);
    return array;
  }
  function arr(type, n, items) {
    bounded(n, 1048576);
    const kind = types[type][1];
    if (frame && frame.length < 2 && kind === 'I' && n && !items) return pixels(n);
    const storage = '[L'.includes(kind) ? null : 'JD'.includes(kind) ? BigInt64Array :
      'BZ'.includes(kind) ? Uint8Array : kind === 'C' ? Uint16Array : kind === 'S' ? Int16Array : Int32Array;
    allocate((storage?.BYTES_PER_ELEMENT ?? 8) * n);
    const result = storage ? new storage(n) : new Array(n).fill(0);
    if (items) fill(result, items);
    return result;
  }
  function fill(array, items) {
    if (items.length > lengthOf(array)) throw error('ArrayIndexOutOfBoundsException');
    if (frame && Array.isArray(array)) items.forEach(retain);
    for (let i = 0; i < items.length; i++) array[i] = items[i];
  }
  function index(array, i) {
    if (!Number.isInteger(i) || i < 0 || i >= lengthOf(array)) throw error('ArrayIndexOutOfBoundsException');
    return i;
  }
  function getAt(array, i, op) {
    const v = array[index(array, i)];
    return op === 0x48 ? v << 24 >> 24 : v;
  }
  function setAt(array, i, v) { if (frame && Array.isArray(array)) retain(v); array[index(array, i)] = v; }

  function init(t) {
    if (t < 0 || initialized.has(t)) return;
    initialized.add(t);
    init(parents[t]);
    const clinit = table[t].get('<clinit>()V');
    if (clinit !== undefined) code[clinit]();
  }
  function make(t) {
    init(t);
    allocate(80);
    return { t, fields: Object.create(null) };
  }
  const defaultValue = f => f.type === 'J' || f.type === 'D' ? 0n : 0;
  function load(i) {
    const field = fields[i];
    init(field.owner);
    if (statics.has(i)) return statics.get(i);
    if (parents[field.owner] !== -1) return defaultValue(field);
    if (field.name === 'NULL' && types[field.owner] === 'Lorg/json/JSONObject;') return env.jsonNull;
    if (field.name === 'SDK_INT') return 35;
    if (field.name === 'VERSION' && classes[field.owner] === 'Build') return '15';
    if (field.name === 'INSTANCE' && classes[field.owner] === 'Unit') return {};
    if (types[field.owner].startsWith('Landroidx/compose/')) {
      if (field.type === 'J') return 0n;
      if (field.type.length === 1) return 0;
      if (!statics.has(i)) statics.set(i, { token: field.name });
      return statics.get(i);
    }
    if (field.name === 'TRUE' || field.name === 'FALSE') return { integer: Number(field.name === 'TRUE') };
    return field.name;
  }
  function store(i, v) { retain(v); init(fields[i].owner); statics.set(i, v); }
  const exposed = new Set(['ascent', 'descent', 'left', 'right', 'bottom', 'top', 'density',
    'width', 'height', 'weight', 'name', 'activityInfo', 'applicationInfo', 'packageName', 'itemView', 'topMargin', 'bottomMargin', 'leftMargin', 'rightMargin', 'gravity',
    'scaledDensity', 'densityDpi', 'widthPixels', 'heightPixels', 'orientation', 'screenWidthDp', 'screenHeightDp',
    'inJustDecodeBounds', 'inSampleSize', 'outHeight', 'outWidth']);
  function get(o, i) {
    if (!o) throw error('NullPointerException');
    const field = fields[i];
    if (parents[field.owner] >= 0) return o.fields[i] ?? defaultValue(field);
    if (!exposed.has(field.name)) fail('无法读取 Android 属性');
    return toBits(field.type, o[field.name] ?? 0);
  }
  function set(o, i, value) {
    if (!o) throw error('NullPointerException');
    retain(value);
    const field = fields[i];
    if (parents[field.owner] >= 0) { o.fields[i] = value; return; }
    if (!exposed.has(field.name)) fail('无法写入 Android 属性');
    o[field.name] = fromBits(field.type, value);
  }
  function trap(id, pc, thrown) {
    tick();
    if (thrown instanceof PreviewError || thrown instanceof RangeError || thrown instanceof TypeError) throw thrown;
    const kind = thrown?.javaType ?? classes[thrown?.t];
    if (!kind) throw thrown;
    const area = traps[id].find(block => pc >= block.start && pc < block.end);
    if (area) {
      for (const [type, target] of area.targets) {
        const handler = classes[type];
        if (type === -1 || handler === kind || handler === 'Throwable' ||
            handler === 'Exception' && !kind.endsWith('Error') ||
            handler === 'RuntimeException' && kind.endsWith('Exception') && !kind.endsWith('IOException')) return target;
      }
    }
    throw thrown;
  }
  function find(t, sig) {
    for (let owner = t; owner >= 0; owner = parents[owner]) {
      const found = table[owner].get(sig);
      if (found !== undefined) return found;
    }
  }
  const closures = new WeakMap();
  function dynamic(index, args) {
    if (frame) args.forEach(retain);
    const site = data.dynamic[index];
    if (site.op === 'concat') {
      let n = 0, k = 0, length = 0;
      const s = str[site.recipe].replace(/[\u0001\u0002]/g, token => {
        if (token === '\u0002') {
          const value = str[site.constants[k++]];
          bounded(length += value.length); return value;
        }
        const type = site.args[n], val = fromBits(type, args[n++]);
        const text = type === 'C' ? String.fromCharCode(val) : type === 'Z' ? String(!!val) :
          val === 0 && type.startsWith('L') ? 'null' : String(val?.integer ?? val?.text ?? val);
        bounded(length += text.length); return text;
      });
      allocate(s.length * 2);
      return s;
    }
    if (site.op !== 'lambda') fail('暂不支持此动态调用');
    allocate(96 + args.length * 8);
    const closure = { t: site.type, fields: Object.create(null) };
    const apply = (_, ...values) => {
      tick();
      const joined = args.concat(values);
      if (site.kind === 6) {
        const o = make(methods[site.target].owner);
        const result = invoke(site.target, 2, o, ...joined);
        return result instanceof Promise ? result.then(() => o) : o;
      }
      return invoke(site.target, site.kind === 4 ? 3 : site.kind === 7 ? 2 : site.kind === 8 ? 4 : 0, ...joined);
    };
    closures.set(closure, { site, apply });
    return closure;
  }
  function lambda(o, name, count) {
    const entry = closures.get(o);
    if (entry?.site.name === name && entry.site.arity === count) return entry.apply;
  }
  const native = methods.map(m => base[m.owner]);
  // Remember only the innermost failing API. Preserve the thrown object so
  // the app's own DEX exception handlers still see the original Java type.
  const failures = new WeakMap();
  function failed(id, reason) {
    if (reason instanceof Error && !failures.has(reason)) {
      failures.set(reason, native[id] + '.' + methods[id].name);
    }
    throw reason;
  }
  function invoke(id, mode, ...values) {
    const method = methods[id], isStatic = mode === 3;
    if (isStatic) init(method.owner);
    if ((mode === 0 || mode === 4) && values[0]?.t !== undefined) {
      const fn = lambda(values[0], method.name, values.length - 1);
      if (fn) return fn(...values);
      const found = find(values[0].t, signatures[id]);
      if (found !== undefined) return code[found](...values);
    }
    if (code[id]) return code[id](...values);
    if (method.native) failed(id, new MissingApi('需要原生库实现 ' + classes[method.owner] + '.' + method.name));
    if (mode === 1 && parents[method.owner] >= 0) {
      const inherited = find(method.owner, signatures[id]);
      if (inherited !== undefined) return code[inherited](...values);
    }
    const self = isStatic ? null : values.shift();
    if (self === 0) failed(id, error('NullPointerException', method.name));
    const owner = native[id], descriptor = types[roots[method.owner]];
    if (frame && !(descriptor === 'Landroid/graphics/Bitmap;' &&
        (method.name === 'getPixels' || method.name === 'createBitmap'))) {
      retain(self); values.forEach(retain);
    }
    const api = libraries.get(descriptor) ?? (descriptor.startsWith('Landroidx/compose/') ? env.compose : libraries.get(owner));
    if (!api) failed(id, new MissingApi('未适配的接口 ' + owner + '.' + method.name));
    for (let i = 0; i < values.length; i++) values[i] = fromBits(method.args[i], values[i]);
    let result;
    try { result = api(self, method.name, values, method, owner); }
    catch (e) { failed(id, e); }
    if (result instanceof Promise) {
      return result.then(value => { since = performance.now(); return toBits(method.result, value); }, e => failed(id, e));
    }
    return toBits(method.result, result);
  }
  const code = link({ F, Fb, D, Db, str, make, arr, fill, clazz, checkCast, isA, dynamic, invoke, get, set,
    load, store, getAt, setAt, lengthOf, cmp, divide, cast, tick, trap, fail });
  for (const id of data.pixelMethods ?? []) code[id] = transform(code[id]);
  for (const key of Object.keys(code)) table[methods[key].owner].set(signatures[key], Number(key));
  for (const [id, value] of data.initial) statics.set(id, 'JD'.includes(fields[id].type) ? BigInt(value) : value);
  function callback(o, name, count) {
    const fn = lambda(o, name, count);
    if (fn) return fn;
    for (let t = o?.t; t >= 0; t = parents[t]) {
      for (const id of table[t].values()) {
        const m = methods[id];
        if (!m.static && m.name === name && m.args.length === count) return code[id];
      }
    }
  }
  function call(o, name, ...args) {
    const fn = callback(o, name, args.length);
    if (fn) return fn(o, ...args);
    fail('找不到回调 ' + name);
  }
  const env = {
    has(o, name, count) { return !!callback(o, name, count); },
    callFunction(o, ...args) {
      const fn = lambda(o, 'invoke', args.length);
      if (fn) return fn(o, ...args);
      let bridge;
      for (let t = o?.t; t >= 0; t = parents[t]) {
        for (const id of table[t].values()) {
          const m = methods[id];
          if (m.name !== 'invoke' || m.static || m.args.length !== args.length) continue;
          if (m.args.every(type => type === 'Ljava/lang/Object;')) bridge = id;
          else return code[id](o, ...args.map((v, i) => {
            const type = m.args[i];
            return type.length === 1 ? toBits(type, v?.integer ?? v) : v;
          }));
        }
      }
      if (bridge !== undefined) return code[bridge](o, ...args.map(v => typeof v === 'number' ? { integer: v } : v));
      throw new MissingApi('未找到对应的 Kotlin 回调');
    },
    maybe(o, name, ...args) { return callback(o, name, args.length)?.(o, ...args); },
    extend(names, fn) {
      for (const type of names.split(' ')) {
        const next = libraries.get(type);
        libraries.set(type, (o, name, args, m) => fn(o, name, args, m, type,
          () => next ? next(o, name, args, m, type) : env.unsupported(type, name)));
      }
    },
    base, floatBits: Fb, doubleBits: Db, double: D,
    data, activityType, dimensions, classes, float: F, make, get, set, load, call, error, fail, bounded, allocate, allocateImage, tick, reset, releasePixels,
    alias(names, type) {
      for (const name of names.split(' ')) libraries.set(name, (...a) => libraries.get(type)(...a));
    },
    api(names, fn) { for (const name of names.split(' ')) libraries.set(name, fn); },
    unsupported(type, name) { throw new MissingApi('暂不支持接口 ' + type + '.' + name); },
    missingApi(e) { return e instanceof MissingApi; },
    failureInfo(e) {
      return { operation: failures.get(e), exception: e?.javaType || (e instanceof MissingApi ? 'MissingApi' : e?.name) };
    },
    // Only an adapter gap may be isolated at a UI callback boundary.
    // Resource limits, invalid code and application exceptions remain fatal.
    async withView(fn, context) {
      try { return await fn(); }
      catch (e) {
        if (!(e instanceof MissingApi) || !env.view) throw e;
        const message = context + '未完成 · ' + e.message.slice(0, 160);
        env.warn(message);
        return undefined;
      }
    }
  };
  reset();
  install.forEach(fn => fn(env));
  env.start();
};
