// Narrow Java API surface used by the translated app. No reflection, JVM,
// host filesystem, network, process control or arbitrary regular expressions.
module.exports = function java(env) {
  'use strict';
  const { api, tick, bounded, allocate, call, error, fail, unsupported } = env;
  const hash = s => {
    let n = 0;
    for (let i = 0; i < s.length; i++) n = (Math.imul(n, 31) + s.charCodeAt(i)) | 0;
    return n;
  };
  const string = x => typeof x === 'object' ? x.text ?? String(x.integer ?? '') : String(x);
  const boxed = new Map();
  const box = integer => {
    if (!boxed.has(integer)) {
      bounded(boxed.size, 8192);
      boxed.set(integer, { integer });
    }
    return boxed.get(integer);
  };
  const value = (x, type) => {
    if (type === 'C') return String.fromCharCode(x);
    if (type === 'Z') return String(!!x);
    if (x === 0 && type?.startsWith('L')) return 'null';
    return string(x);
  };
  env.format = (template, values) => {
    bounded(template.length, 32768);
    let next = 0, size = template.length;
    const output = template.replace(/%(?:(\d{1,3})\$)?(0?)(\d{0,3})(?:\.(\d{1,2}))?([sSdDfFxXbBc%n])/g,
      (_, index, zero, width, precision, spec) => {
        if (spec === '%') return '%';
        if (spec === 'n') return '\n';
        const arg = values[index ? +index - 1 : next++];
        if (arg === undefined) throw error('MissingFormatArgumentException');
        const n = arg?.integer ?? arg;
        const text = spec.toLowerCase();
        let part = text === 'f' ? Number(n).toFixed(precision == null ? 6 : +precision)
          : text === 'x' ? Number(n).toString(16) : text === 'b' ? String(!!n) : text === 'c' ? String.fromCharCode(n) : string(arg);
        if (spec !== text) part = part.toUpperCase();
        part = part.padStart(+width, zero ? '0' : ' ');
        bounded(size += part.length);
        return part;
      });
    allocate(size * 2);
    return output;
  };
  const limited = (s, add = 0) => {
    bounded(s.length + add, 1048576);
    allocate(2 * (s.length + add));
    return s;
  };
  function replaceLiteral(s, before, after) {
    if (before.length === 0) throw error('IllegalArgumentException');
    let size = s.length, start = 0;
    while ((start = s.indexOf(before, start)) >= 0) {
      tick();
      size += after.length - before.length;
      bounded(size);
      start += before.length;
    }
    allocate(size * 2);
    return s.replaceAll(before, () => after);
  }
  api('Intrinsics Lambda', (o, name, [x, y], m, type) => {
    if (/^check(?:NotNull|ParameterIsNotNull|ExpressionValueIsNotNull|ReturnedValueIsNotNull|FieldIsNotNull)/.test(name)) {
      if (x === 0) throw error('NullPointerException', '参数为空');
      return;
    }
    switch (name) {
      case '<init>': return;
      case 'areEqual': return x === y || x?.integer !== undefined && x.integer === y?.integer;
      case 'compare': return x === y ? 0 : x > y ? 1 : -1;
      case 'stringPlus': return limited(string(x), string(y).length) + string(y);
      case 'throwUninitializedPropertyAccessException': throw error('UninitializedPropertyAccessException');
      case 'throwNpe': throw error('NullPointerException');
      default: unsupported(type, name);
    }
  });
  api('TextUtils StringsKt StringsKt__StringsKt', (o, name, [x, y], m, type) => {
    switch (name) {
      case 'isNullOrEmpty':
      case 'isEmpty': return !x || !string(x).length;
      case 'isBlank':
      case 'isNullOrBlank': return !x || !string(x).trim().length;
      case 'trim': return string(x).trim();
      case 'equals': return x === y;
      case 'join': {
        const parts = y.items || y;
        bounded(parts.length);
        let size = 0;
        for (const part of parts) bounded(size += string(part).length + x.length);
        allocate(size * 2);
        return parts.map(string).join(x);
      }
      default: unsupported(type, name);
    }
  });
  api('Collator', (o, name, [x, y], m, type) => {
    if (name === 'getInstance') return { collator: new Intl.Collator() };
    if (name === 'compare') return o.collator.compare(string(x), string(y));
    unsupported(type, name);
  });
  api('Class', (o, name, a, m, type) => {
    if (name === 'getSimpleName') return env.classes[o.typeIndex];
    if (name === 'getName' || name === 'getCanonicalName') return env.data.types[o.typeIndex].slice(1, -1).replaceAll('/', '.');
    unsupported(type, name);
  });
  api('Object Objects Runnable Thread Enum', (o, name, a, m, type) => {
    switch (name) {
      case '<init>':
        if (type === 'Enum') { o.text = a[0]; o.ordinal = a[1]; }
        if (type === 'Thread' && a[0]?.t !== undefined) o.task = a[0];
        return;
      case 'ordinal': return o.ordinal;
      case 'getClass': return { typeIndex: o.t };
      case 'equals': return o == null ? a[0] === a[1] : o === a[0];
      case 'name': return o.text;
      case 'run': return o.task ? call(o.task, 'run') : type === 'Runnable' ? call(o, 'run') : undefined;
      case 'start': env.enqueue(() => call(o.task ?? o, 'run')); return;
      case 'currentThread': return {};
      case 'isInterrupted': return false;
      case 'requireNonNull':
        if (a[0] === 0) throw error('NullPointerException');
        return a[0];
      case 'toString': return string(o);
      case 'valueOf': {
        const field = env.data.fields.findIndex(f => f.owner === a[0].typeIndex && f.name === a[1]);
        if (field === -1) throw error('IllegalArgumentException');
        return env.load(field);
      }
      default: unsupported(type, name);
    }
  });
  api('IOException RuntimeException IllegalArgumentException IllegalStateException AssertionError Throwable Exception',
    (o, name, a, m, type) => {
      if (name === '<init>') { o.javaType = type; o.message = string(a[0] ?? type); }
      else if (name !== 'addSuppressed') unsupported(type, name);
    });
  function bitCount(n) {
    n -= (n >>> 1) & 0x55555555;
    n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
    return Math.imul((n + (n >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
  }
  api('String StringBuilder StringBuffer CharSequence Editable Spanned Spannable Integer Double Float Boolean Long Byte Short Number Character', (o, name, a, m, type) => {
    const [x, y] = a;
    const plain = typeof o === 'string' ? o : o?.text;
    switch (name) {
      case '<init>':
        if (x instanceof Uint8Array) o.text = new TextDecoder().decode(typeof y === 'number' ? x.subarray(y, y + a[2]) : x);
        else o.text = typeof x === 'string' ? x : '';
        return;
      case 'format': return env.format(a.at(-2), a.at(-1));
      case 'getBytes': return new TextEncoder().encode(plain);
      case 'concat': return limited(plain, x.length) + x;
      case 'setLength':
        bounded(x);
        o.text = plain.slice(0, x).padEnd(x, '\0'); return;
      case 'clear': o.text = ''; return;
      case 'delete': o.text = plain.slice(0, x) + plain.slice(y); return o;
      case 'insert': o.text = limited(plain, string(y).length).slice(0, x) + string(y) + plain.slice(x); return o;
      case 'append': {
        const text = value(x, m.args[0]);
        bounded(o.text.length + text.length, 1048576);
        allocate(text.length * 2);
        o.text += text; return o;
      }
      case 'intValue':
      case 'shortValue':
      case 'byteValue': return Number(o.integer) | 0;
      case 'doubleValue':
      case 'floatValue': return Number(o.integer);
      case 'longValue': return BigInt(o.integer);
      case 'booleanValue': return !!o.integer;
      case 'valueOf': return type === 'String' ? value(x, m.args[0]) : box(type === 'Boolean' ? !!x : x);
      case 'toString': return o == null ? value(x, m.args[0]) : string(o);
      case 'compare': return x < y ? -1 : x > y ? 1 : 0;
      case 'equals': return o === x || plain != null && plain === (x?.text ?? x) || o?.integer != null && o.integer === x?.integer;
      case 'equalsIgnoreCase': return plain.toLowerCase() === string(x).toLowerCase();
      case 'hashCode': return hash(string(o));
      case 'length': return plain.length;
      case 'isEmpty': return !plain.length;
      case 'charAt': return plain.charCodeAt(x);
      case 'codePointCount': return [...o.slice(x, y)].length;
      case 'offsetByCodePoints': return x + [...o.slice(x)].slice(0, y).join('').length;
      case 'contains': return plain.includes(string(x));
      case 'indexOf': return plain.indexOf(typeof x === 'number' ? String.fromCharCode(x) : string(x), y);
      case 'lastIndexOf': return plain.lastIndexOf(typeof x === 'number' ? String.fromCharCode(x) : string(x), y);
      case 'replace':
        if (a.length === 3) {
          const insert = string(a[2]);
          bounded(plain.length + insert.length);
          o.text = plain.slice(0, x) + insert + plain.slice(y); return o;
        }
        return replaceLiteral(plain, value(x, m.args[0]), value(y, m.args[1]));
      case 'replaceFirst':
        if (x === '\\.[^.]+$' && !y) return o.replace(/\.[^.]+$/, '');
        break;
      case 'replaceAll':
        if (x === '[\\p{Cntrl}]' && !y) return o.replace(/[\x00-\x1f\x7f]/g, '');
        break;
      case 'matches':
        if (x === '[0-9]+') return /^[0-9]+$/.test(o);
        if (/^\.\*\\\.\([a-zA-Z0-9?|]{1,120}\)$/.test(x)) {
          const ext = plain.slice(plain.lastIndexOf('.') + 1);
          return plain.includes('.') && x.slice(5, -1).split('|').some(part =>
            ext === part.replaceAll('?', '') || ext === part.replace(/.\?/g, ''));
        }
        break;
      case 'split':
        if (typeof x === 'string' && x.length && !/[.*+?^$\[\]()|{}]/.test(x) && !x.includes('\\')) {
          const parts = plain.split(x, 65536);
          if (!y) while (parts.length && !parts.at(-1)) parts.pop();
          return parts;
        }
        break;
      case 'trim': return plain.trim();
      case 'toLowerCase': return plain.toLowerCase();
      case 'toUpperCase': return plain.toUpperCase();
      case 'endsWith': return plain.endsWith(x);
      case 'startsWith': return plain.startsWith(x, y);
      case 'subSequence':
      case 'substring': return plain.substring(x, y);
      case 'parseBoolean': return String(x).toLowerCase() === 'true';
      case 'bitCount':
      case 'numberOfTrailingZeros':
      case 'numberOfLeadingZeros': {
        // Convert each word independently to retain all 64 bits.
        const wide = type === 'Long', lo = wide ? Number(BigInt.asIntN(32, x)) : x;
        const hi = wide ? Number(BigInt.asIntN(32, x >> 32n)) : 0;
        if (name === 'bitCount') return bitCount(lo) + bitCount(hi);
        if (name === 'numberOfLeadingZeros') return hi ? Math.clz32(hi) : (wide ? 32 : 0) + Math.clz32(lo);
        if (lo) return 31 - Math.clz32(lo & -lo);
        return hi ? 63 - Math.clz32(hi & -hi) : wide ? 64 : 32;
      }
      case 'parseLong':
        if (!/^[+-]?\d{1,19}$/.test(x)) throw error('NumberFormatException');
        return BigInt(x);
      case 'parseFloat':
      case 'parseDouble':
        if (!String(x).trim() || Number.isNaN(Number(x))) throw error('NumberFormatException');
        return Number(x);
      case 'forDigit': return (x >= 0 && x < y && y <= 36 ? x.toString(y).charCodeAt(0) : 0);
      case 'isDigit': return x >= 48 && x <= 57;
      case 'parseInt':
        if (!/^[+-]?\d+$/.test(x) || +x > 2147483647 || +x < -2147483648) throw error('NumberFormatException');
        return +x;
    }
    unsupported(type, name);
  });
  api('Math StrictMath', (o, name, a, m) => {
    switch (name) {
      case 'abs': return typeof a[0] === 'bigint' ? a[0] < 0n ? -a[0] : a[0] : Math.abs(a[0]);
      case 'sin': return Math.sin(a[0]);
      case 'cos': return Math.cos(a[0]);
      case 'atan2': return Math.atan2(a[0], a[1]);
      case 'hypot': return Math.hypot(a[0], a[1]);
      case 'max': return a[0] > a[1] ? a[0] : a[1];
      case 'min': return a[0] < a[1] ? a[0] : a[1];
      case 'random': return Math.random();
      case 'ceil': return Math.ceil(a[0]);
      case 'pow': return Math.pow(a[0], a[1]);
      case 'log': return Math.log(a[0]);
      case 'log10': return Math.log10(a[0]);
      case 'exp': return Math.exp(a[0]);
      case 'tan': return Math.tan(a[0]);
      case 'toDegrees': return a[0] * 180 / Math.PI;
      case 'toRadians': return a[0] * Math.PI / 180;
      case 'sqrt': return Math.sqrt(a[0]);
      case 'signum': return Math.sign(a[0]);
      case 'floor': return Math.floor(a[0]);
      case 'round': return m.result === 'J' ? BigInt(Math.round(a[0]) || 0) : Math.round(a[0]) | 0;
      default: unsupported('Math', name);
    }
  });

  // Match java.util.Random's seeded sequence, including signed nextLong halves.
  function bits(o, n) {
    o.seed = (o.seed * 0x5deece66dn + 11n) & 0xffffffffffffn;
    return Number(o.seed >> BigInt(48 - n)) | 0;
  }
  function next(o, bound) {
    if (!Number.isInteger(bound) || bound <= 0) throw error('IllegalArgumentException');
    if ((bound & -bound) === bound) return Math.floor(bound * bits(o, 31) / 2147483648);
    for (;;) {
      const x = bits(o, 31), result = x % bound;
      if ((x - result + bound - 1 | 0) >= 0) return result;
      tick();
    }
  }
  api('Random', (o, name, a) => {
    switch (name) {
      case '<init>':
        o.seed = ((a[0] ?? BigInt(Math.floor(Math.random() * 2 ** 48))) ^ 0x5deece66dn) & 0xffffffffffffn; return;
      case 'nextBoolean': return bits(o, 1);
      case 'nextInt': return a.length ? next(o, a[0]) : bits(o, 32) | 0;
      case 'nextFloat': return bits(o, 24) / 16777216;
      case 'nextLong': return BigInt.asIntN(64, (BigInt(bits(o, 32)) << 32n) + BigInt(bits(o, 32)));
      case 'nextDouble': return (bits(o, 26) * 67108864 + bits(o, 27)) / 9007199254740992;
      default: unsupported('Random', name);
    }
  });

  function copy(array, count = array.length) {
    bounded(count, 1048576);
    if (Array.isArray(array)) { allocate(count * 8); return array.slice(0, count); }
    if (!ArrayBuffer.isView(array) || !array.BYTES_PER_ELEMENT) fail();
    allocate(count * array.BYTES_PER_ELEMENT);
    if (count === array.length) return array.slice();
    const result = new array.constructor(count);
    result.set(array.subarray(0, count));
    return result;
  }
  api('Array Arrays System', (o, name, a, m, type) => {
    const [x, y, dest, start, length] = a;
    switch (name) {
      case 'currentTimeMillis': return BigInt(Date.now());
      case 'nanoTime': return BigInt(Math.floor(performance.now() * 1000000));
      case 'load':
      case 'loadLibrary':
        if (type !== 'System') unsupported(type, name);
        env.warn('代码请求加载原生库。预览仅运行兼容的界面代码，JNI 方法不可用。');
        return;
      case 'clone': return copy(o);
      case 'asList': return { items: x };
      case 'copyOf': return copy(x, y);
      case 'equals': return x === y || !!x && !!y && x.length === y.length && x.every((v, i) => v === y[i]);
      case 'fill': x.fill(y); return;
      case 'arraycopy': {
        bounded(length, 1048576);
        if (y < 0 || start < 0 || y + length > x.length || start + length > dest.length) throw error('ArrayIndexOutOfBoundsException');
        if (x === dest) dest.copyWithin(start, y, y + length);
        else for (let i = 0; i < length; i++) dest[start + i] = x[y + i];
        return;
      }
      default: unsupported(type, name);
    }
  });
  api('Collections', (o, name, a) => {
    const [list, extra] = a, items = list?.items;
    switch (name) {
      case 'emptyList': return { items: [] };
      case 'emptyMap': return { entries: new Map() };
      case 'emptySet': return { set: new Set() };
      case 'singletonList': return { items: [list] };
      case 'reverse': items.reverse(); return;
      case 'unmodifiableList': return list;
      case 'disjoint': {
        const other = new Set(extra.items);
        return !items.some(v => other.has(v));
      }
      case 'shuffle':
        for (let i = items.length; i > 1; i--) {
          tick();
          const j = next(extra, i);
          [items[i - 1], items[j]] = [items[j], items[i - 1]];
        }
        return;
      case 'sort': items.sort((x, y) => call(extra, 'compare', x, y)); return;
      default: unsupported('Collections', name);
    }
  });
  function equal(a, b) {
    tick();
    if (a === b) return true;
    if (a?.integer != null) return Object.is(a.integer, b?.integer);
    if (env.has?.(a, 'equals', 1)) return !!call(a, 'equals', b);
    if (Array.isArray(a?.items) && !a.deque) return listEqual(a.items, b);
    return false;
  }
  function listEqual(items, other) {
    return Array.isArray(other?.items) && !other.deque && items.length === other.items.length &&
      items.every((v, i) => equal(v, other.items[i]));
  }
  api('ArrayDeque Deque Queue ArrayList LinkedList Collection List Set HashSet LinkedHashSet HashMap LinkedHashMap Map Map$Entry Iterator Iterable', (o, name, a, m, type) => {
    const [x, y] = a, items = o.items;
    switch (name) {
      case '<init>':
        if (type.endsWith('HashMap')) o.entries = new Map(x?.entries);
        else if (type.endsWith('HashSet')) o.set = new Set(x?.items || x?.set);
        else { o.items = x?.items ? copy(x.items) : []; o.deque = type === 'ArrayDeque'; }
        return;
      case 'isEmpty': return !(items?.length ?? o.entries?.size ?? o.set.size);
      case 'equals':
        if (o === x) return true;
        if (o.set) return o.set.size === x?.set?.size && [...o.set].every(v => x.set.has(v));
        if (o.entries) return o.entries.size === x?.entries?.size &&
          [...o.entries].every(([k, v]) => x.entries.has(k) && equal(v, x.entries.get(k)));
        return !o.deque && listEqual(items, x);
      case 'size': return items?.length ?? o.entries?.size ?? o.set.size;
      case 'set': { const old = items[x]; bounded(x, items.length - 1); items[x] = y; return old; }
      case 'keySet': return { set: new Set(o.entries.keys()) };
      case 'values': return { items: [...o.entries.values()] };
      case 'getOrDefault': return o.entries.get(x) ?? y;
      case 'get': return o.entries ? o.entries.get(x) ?? 0 : items[x] ?? 0;
      case 'put': {
        const old = o.entries.get(x);
        bounded(o.entries.size);
        o.entries.set(x, y);
        return old;
      }
      case 'containsKey': return o.entries.has(x);
      case 'entrySet': return { items: [...o.entries].map(([key, value]) => ({ key, value })) };
      case 'getKey': return o.key;
      case 'getValue': return o.value;
      case 'push':
      case 'addFirst':
      case 'offerFirst':
        if (x === 0 && o.deque) throw error('NullPointerException');
        bounded(items.length + 1); items.unshift(x); return true;
      case 'offer':
      case 'offerLast':
      case 'addLast':
      case 'add':
        if (o.set) {
          bounded(o.set.size);
          const count = o.set.size; o.set.add(x); return o.set.size !== count;
        }
        if (x === 0 && o.deque) throw error('NullPointerException');
        bounded(items.length + 1);
        if (a.length === 2) items.splice(x, 0, y); else items.push(x);
        return true;
      case 'addAll': {
        const values = o === x ? copy(items) : x.items;
        bounded(items.length + values.length);
        for (const v of values) items.push(v);
        return !!values.length;
      }
      case 'remove':
        if (!a.length) {
          if (!items.length) throw error('NoSuchElementException');
          return items.shift();
        }
        if (o.entries) { const item = o.entries.get(x); o.entries.delete(x); return item; }
        if (o.set) return o.set.delete(x);
        if (m.args[0] === 'I') return items.splice(x, 1)[0];
        {
          const index = items.findIndex(v => equal(x, v));
          if (index < 0) return false;
          items.splice(index, 1); return true;
        }
      case 'poll':
      case 'pollFirst': return items.shift() ?? 0;
      case 'pollLast': return items.pop() ?? 0;
      case 'peek':
      case 'peekFirst': return items[0] ?? 0;
      case 'peekLast': return items.at(-1) ?? 0;
      case 'element':
      case 'getFirst':
      case 'getLast':
      case 'pop':
      case 'removeFirst':
      case 'removeLast':
        if (!items.length) throw error('NoSuchElementException');
        if (name === 'getFirst' || name === 'element') return items[0];
        if (name === 'getLast') return items.at(-1);
        return name === 'removeLast' ? items.pop() : items.shift();
      case 'contains': return o.set ? o.set.has(x) : items.some(v => equal(x, v));
      case 'indexOf': return items.findIndex(v => equal(x, v));
      case 'subList': {
        if (x < 0 || y > items.length || x > y) throw error('IndexOutOfBoundsException');
        // A Java sublist retains a view of its original range.
        return { parent: items, offset: x, items: items.slice(x, y) };
      }
      case 'clear':
        if (o.entries || o.set) { (o.entries || o.set).clear(); return; }
        if (o.parent) o.parent.splice(o.offset, items.length);
        items.length = 0; return;
      case 'toArray': return copy(items);
      case 'hashCode': return items.reduce((n, v) => (Math.imul(n, 31) + (v?.integer ?? 0)) | 0, 1);
      case 'iterator': return { items: o.set ? [...o.set] : items, position: 0, step: 1 };
      case 'descendingIterator': return { items, position: items.length - 1, step: -1 };
      case 'hasNext': return o.position >= 0 && o.position < items.length;
      case 'next': {
        if (o.position < 0 || o.position >= items.length) throw error('NoSuchElementException');
        const v = items[o.position]; o.position += o.step ?? 1; return v;
      }
      default: unsupported(type, name);
    }
  });
};
