// Namespaces and keys are opaque data. The bridge chooses the snapshot
// directory from the verified APK digest, never from a storage request.
module.exports = function storage(env) {
  'use strict';
  const { api, error, unsupported, call, bounded } = env;
  const prefs = new Map();
  let unscoped;
  const get = namespace => {
    if (!prefs.has(namespace)) {
      bounded(prefs.size, 64);
      const entry = unscoped || new Map();
      unscoped = null; prefs.set(namespace, entry);
    }
    return prefs.get(namespace);
  };
  const encode = (kind, value) => {
    if (kind === 'Long') return String(value);
    if (kind === 'Boolean') return !!value;
    if (kind === 'StringSet') { bounded(value.set.size, 512); return [...value.set]; }
    return value;
  };
  const decode = (kind, value) => {
    if (kind === 'Long') return BigInt(value);
    if (kind === 'StringSet') return { set: new Set(value) };
    return value;
  };
  env.restore = async () => {
    const snapshot = await env.request('restore');
    prefs.clear(); unscoped = null;
    const legacy = new Map();
    for (const pair of snapshot.prefs) {
      if (pair.length === 2) legacy.set(pair[0], ['String', pair[1]]);
      else get(pair[0]).set(pair[1], [pair[2], pair[3]]);
    }
    if (legacy.size) unscoped = legacy;
    env.restoreTables(snapshot.images);
  };
  const persist = env.persist = (key, data) => env.request(key, data).catch(() => {
    env.note('预览存储空间不足或工作区不可写。');
    return false;
  });
  let writing = false, changed = false;
  async function save() {
    changed = true;
    if (writing) return;
    writing = true;
    try {
      do {
        changed = false;
        const entries = [];
        let budget = 524288;
        for (const [space, records] of prefs) {
          for (const [key, pair] of records) {
            const value = pair[1];
            budget -= space.length + key.length + 32 + (Array.isArray(value)
              ? value.reduce((n, s) => n + s.length + 4, 0) : String(value).length);
            if (budget < 0 || entries.length >= 1024) { budget = -1; break; }
            entries.push([space, key, ...pair]);
          }
          if (budget < 0) break;
        }
        if (budget < 0) {
          env.note('偏好设置超出预览的 512 KiB 上限。'); break;
        }
        await persist('save', entries);
      } while (changed);
    } finally { writing = false; }
  }
  api('SharedPreferences SharedPreferences$Editor', (o, name, [key, value], m, type) => {
    const space = o.namespace || '';
    if (/^get(?:String|Int|Boolean|Float|Long|StringSet)$/.test(name)) {
      const pair = get(space).get(key);
      if (!pair) return value;
      if (pair[0] !== name.slice(3)) throw error('ClassCastException');
      return decode(pair[0], pair[1]);
    }
    if (/^put(?:String|Int|Boolean|Float|Long|StringSet)$/.test(name)) {
      bounded(o.pending.size, 1024);
      const kind = name.slice(3);
      o.pending.set(key, value === 0 && kind.startsWith('String') ? null : [kind, encode(kind, value)]);
      return o;
    }
    switch (name) {
      case 'contains': return get(space).has(key);
      case 'getAll': return { entries: new Map([...get(space)].map(([k, [kind, v]]) => [k,
        kind.startsWith('String') ? decode(kind, v) : { integer: decode(kind, v) }])) };
      case 'edit': return { pending: new Map(), namespace: space };
      case 'remove': bounded(o.pending.size, 1024); o.pending.set(key, null); return o;
      case 'clear': o.clear = true; return o;
      case 'apply':
      case 'commit': {
        const values = get(space);
        if (o.clear) values.clear();
        for (const [k, v] of o.pending) {
          if (v === null) values.delete(k);
          else { bounded(values.size, 1024); values.set(k, v); }
        }
        o.pending.clear(); o.clear = false;
        save();
        return true;
      }
      default: unsupported(type, name);
    }
  });
  // A File is a browser object (in particular its .text is a function).
  // Pass an opaque content URI to guest code and keep the actual file private.
  const imports = new WeakMap();
  let nextUri = 0;
  api('Intent ClipData ClipData$Item Uri ContentResolver', (o, name, [x], m, type) => {
    switch (name) {
      case '<init>':
      case 'addCategory':
      case 'setType':
      case 'putExtra': return o;
      case 'getScheme': return 'content';
      case 'getClipData': return o;
      case 'getItemCount': return o.files?.length ?? 0;
      case 'getItemAt': return o.files?.[x] ?? 0;
      case 'getUri': return o;
      case 'getData': return o.files?.[0] ?? 0;
      case 'getType': return imports.get(x)?.type || 0;
      case 'query': {
        const file = imports.get(x);
        return { items: file ? [[file.name, file.size]] : [], columns: ['_display_name', '_size'], index: -1 };
      }
      case 'openInputStream': {
        const file = imports.get(x);
        if (!file || file.size > 8 * 1024 * 1024) throw error('IOException');
        env.allocate(file.size);
        return file.arrayBuffer().then(b => ({ stream: env.input(new Uint8Array(b)) }));
      }
      default: unsupported(type, name);
    }
  });
  env.pick = (owner, code) => {
    const picker = document.getElementById('files');
    picker.value = '';
    picker.onchange = () => {
      const files = [...picker.files];
      if (files.length > 128 || files.reduce((n, file) => n + file.size, 0) > 8 * 1024 * 1024) {
        env.note('请一次导入不超过 128 项、合计 8 MiB 的图片或 ZIP。'); return;
      }
      const handles = files.map(file => {
        const uri = { text: 'content://apk.preview/picked/' + (++nextUri) };
        imports.set(uri, file);
        return uri;
      });
      if (handles.length) env.enqueue(() => call(owner, 'onActivityResult', code, -1, { files: handles }));
    };
    picker.oncancel = () => env.enqueue(() => call(owner, 'onActivityResult', code, 0, 0));
    picker.click();
  };
  api('Executors Executor ExecutorService', (o, name, [x], m, type) => {
    if (['newSingleThreadExecutor', 'newFixedThreadPool', 'newCachedThreadPool'].includes(name)) return {};
    if (name === 'shutdown' || name === 'shutdownNow') return;
    if (name === 'execute') {
      env.enqueue(async () => {
        env.inTask = true;
        try { await call(x, 'run'); } finally { env.inTask = false; await env.saveTables(); }
      });
      return;
    }
    unsupported(type, name);
  });
};
