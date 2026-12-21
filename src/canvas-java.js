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
  api('Object Objects Runnable Thread Enum', (o, name, a, m, type) => {
    switch (name) {
      case '<init>':
        if (type === 'Enum') { o.text = a[0]; o.ordinal = a[1]; }
        return;
      case 'ordinal': return o.ordinal;
      case 'run': return call(o, 'run');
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
  api('String StringBuilder Integer Double Character', (o, name, a, m, type) => {
    const [x, y] = a;
    switch (name) {
      case '<init>': o.text = typeof x === 'string' ? x : ''; return;
      case 'append': {
        const text = m.args[0] === 'C' ? String.fromCharCode(x) : string(x);
        bounded(o.text.length + text.length, 1048576);
        allocate(text.length * 2);
        o.text += text; return o;
      }
      case 'intValue': return o.integer;
      case 'valueOf': return type === 'Integer' ? box(x) : String(x);
      case 'toString': return string(o ?? x);
      case 'compare': return x < y ? -1 : x > y ? 1 : 0;
      case 'equals': return o === x;
      case 'hashCode': return hash(o);
      case 'length': return o.length;
      case 'isEmpty': return !o.length;
      case 'charAt': return o.charCodeAt(x);
      case 'codePointCount': return [...o.slice(x, y)].length;
      case 'offsetByCodePoints': return x + [...o.slice(x)].slice(0, y).join('').length;
      case 'contains': return o.includes(x);
      case 'lastIndexOf': return o.lastIndexOf(String.fromCharCode(x));
      case 'replace': return o.replaceAll(String.fromCharCode(x), String.fromCharCode(y));
      case 'replaceFirst':
        if (x === '\\.[^.]+$' && !y) return o.replace(/\.[^.]+$/, '');
        break;
      case 'replaceAll':
        if (x === '[\\p{Cntrl}]' && !y) return o.replace(/[\x00-\x1f\x7f]/g, '');
        break;
      case 'matches':
        if (x === '[0-9]+') return /^[0-9]+$/.test(o);
        if (x === '.*\\.(png|jpe?g|webp|gif|bmp|avif)') return /\.(png|jpe?g|webp|gif|bmp|avif)$/.test(o);
        break;
      case 'split':
        if (x === '\t') return o.split('\t');
        break;
      case 'trim': return o.trim();
      case 'toLowerCase': return o.toLowerCase();
      case 'startsWith': return o.startsWith(x);
      case 'substring': return o.substring(x, y);
      case 'forDigit': return (x >= 0 && x < y && y <= 36 ? x.toString(y).charCodeAt(0) : 0);
      case 'isDigit': return x >= 48 && x <= 57;
      case 'parseInt':
        if (!/^[+-]?\d+$/.test(x) || +x > 2147483647 || +x < -2147483648) throw error('NumberFormatException');
        return +x;
    }
    unsupported(type, name);
  });
  api('Math', (o, name, a) => {
    switch (name) {
      case 'abs': return Math.abs(a[0]);
      case 'sin': return Math.sin(a[0]);
      case 'cos': return Math.cos(a[0]);
      case 'atan2': return Math.atan2(a[0], a[1]);
      case 'hypot': return Math.hypot(a[0], a[1]);
      case 'max': return Math.max(a[0], a[1]);
      case 'min': return Math.min(a[0], a[1]);
      case 'sqrt': return Math.sqrt(a[0]);
      case 'signum': return Math.sign(a[0]);
      case 'floor': return Math.floor(a[0]);
      case 'round': return Math.round(a[0]) | 0;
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
      case 'nextInt': return next(o, a[0]);
      case 'nextLong': return BigInt.asIntN(64, (BigInt(bits(o, 32)) << 32n) + BigInt(bits(o, 32)));
      case 'nextDouble': return (bits(o, 26) * 67108864 + bits(o, 27)) / 9007199254740992;
      default: unsupported('Random', name);
    }
  });

  function copy(array, count = array.length) {
    bounded(count, 1048576);
    allocate(count * 8);
    if (Array.isArray(array)) return array.slice(0, count);
    if (!ArrayBuffer.isView(array)) fail();
    if (count === array.length) return array.slice();
    const result = new Int32Array(count);
    result.set(array.subarray(0, count));
    return result;
  }
  api('Array Arrays System', (o, name, a, m, type) => {
    const [x, y, dest, start, length] = a;
    switch (name) {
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
    const [list, extra] = a, items = list.items;
    switch (name) {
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
  api('ArrayDeque ArrayList List Set HashSet LinkedHashMap Map Map$Entry Iterator', (o, name, a, m, type) => {
    const [x, y] = a, items = o.items;
    switch (name) {
      case '<init>':
        if (type === 'LinkedHashMap') o.entries = new Map();
        else if (type === 'HashSet') o.set = new Set();
        else o.items = x?.items ? copy(x.items) : [];
        return;
      case 'isEmpty': return !items.length;
      case 'size': return items.length;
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
      case 'addLast':
      case 'add':
        if (o.set) {
          bounded(o.set.size);
          const count = o.set.size; o.set.add(x); return o.set.size !== count;
        }
        bounded(items.length);
        if (a.length === 2) items.splice(x, 0, y); else items.push(x);
        return true;
      case 'addAll': {
        const values = o === x ? copy(items) : x.items;
        bounded(items.length + values.length);
        for (const v of values) items.push(v);
        return !!values.length;
      }
      case 'remove':
        if (m.args[0] === 'I') return items.splice(x, 1)[0];
        if (!items.includes(x)) return false;
        items.splice(items.indexOf(x), 1); return true;
      case 'removeFirst': return items.shift();
      case 'removeLast': return items.pop();
      case 'contains': return o.set ? o.set.has(x) : items.includes(x);
      case 'indexOf': return items.indexOf(x);
      case 'subList': {
        if (x < 0 || y > items.length || x > y) throw error('IndexOutOfBoundsException');
        // subList is a view. Both a match and a transfer to the reserve
        // clear a range of the original hand, even when it starts at zero.
        return { parent: items, offset: x, items: items.slice(x, y) };
      }
      case 'clear':
        if (o.parent) o.parent.splice(o.offset, items.length);
        items.length = 0; return;
      case 'toArray': return copy(items);
      case 'hashCode': return items.reduce((n, v) => (Math.imul(n, 31) + (v?.integer ?? 0)) | 0, 1);
      case 'iterator': return { items: o.set ? [...o.set] : items, position: 0 };
      case 'hasNext': return o.position < items.length;
      case 'next': return items[o.position++];
      default: unsupported(type, name);
    }
  });
};
