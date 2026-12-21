// Scoped storage for SharedPreferences and the app's image catalog. No SQL
// from an APK reaches a database engine. A user gesture is required to pick files.
module.exports = function storage(env) {
  'use strict';
  const { api, error, unsupported, call } = env;
  const prefs = new Map();
  let rows = [], length = 0;
  env.restore = async () => {
    const snapshot = await env.request('restore');
    for (const pair of snapshot.prefs) prefs.set(...pair);
    rows = snapshot.images;
    length = JSON.stringify(rows).length;
  };
  const persist = (key, data) => env.request(key, data).catch(() => env.note('无法保存预览进度，请检查工作区可用空间。'));
  api('SharedPreferences SharedPreferences$Editor', (o, name, [key, value], m, type) => {
    switch (name) {
      case 'getString': return prefs.get(key) ?? value;
      case 'edit': return { pending: new Map() };
      case 'putString': o.pending.set(key, value); return o;
      case 'apply':
      case 'commit':
        if (o.pending.size) {
          for (const [key, value] of o.pending) {
            if (value === 0) prefs.delete(key); else prefs.set(key, value);
          }
          o.pending.clear();
          persist('save', [...prefs]);
        }
        return true;
      default: unsupported(type, name);
    }
  });
  api('ContentValues SQLiteOpenHelper SQLiteDatabase Cursor', (o, name, [x, y, z], m, type) => {
    switch (name) {
      case '<init>': o.values = new Map(); return;
      case 'put': o.values.set(x, y); return;
      case 'getWritableDatabase':
      case 'getReadableDatabase': return {};
      case 'execSQL':
      case 'close': return;
      case 'insertWithOnConflict': {
        const values = z.values, skin = values.get('skin').integer, digest = values.get('digest');
        if (x !== 'art' || rows.some(r => r.skin === skin && r.digest === digest)) return -1n;
        const row = { id: rows.length + 1, skin, name: values.get('name'), digest, image: env.encode(values.get('image')) };
        const size = JSON.stringify(row).length + 1;
        if (rows.length >= 128 || length + size > 4 * 1024 * 1024) {
          env.note('预览的自选图片已达 4 MiB 或 128 张上限。');
          return -1n;
        }
        length += size; rows.push(row);
        // Write once per import, after the app's worker has finished.
        env.imagesChanged = true;
        return BigInt(row.id);
      }
      case 'rawQuery': {
        let items;
        if (x === 'SELECT id, skin, name FROM art ORDER BY id') items = rows.map(r => [r.id, r.skin, r.name]);
        else if (x === 'SELECT id FROM art WHERE skin=? AND digest=?') {
          items = rows.filter(r => String(r.skin) === y[0] && r.digest === y[1]).map(r => [r.id]);
        } else if (x === 'SELECT image FROM art WHERE id=?') {
          items = rows.filter(r => String(r.id) === y[0]).map(r => [env.decode(r.image)]);
        } else unsupported(type, name);
        return { items, index: -1 };
      }
      case 'moveToFirst': o.index = 0; return o.items.length > 0;
      case 'moveToNext': return ++o.index < o.items.length;
      case 'isNull': return o.items[o.index][x] == null;
      case 'getLong': return BigInt(o.items[o.index][x]);
      case 'getBlob':
      case 'getInt':
      case 'getString': return o.items[o.index][x];
      default: unsupported(type, name);
    }
  });
  api('Intent ClipData ClipData$Item Uri ContentResolver', (o, name, [x], m, type) => {
    switch (name) {
      case '<init>':
      case 'addCategory':
      case 'setType':
      case 'putExtra': return o;
      case 'getScheme': return 'content';
      case 'getClipData': return o;
      case 'getItemCount': return o.files.length;
      case 'getItemAt': return o.files[x];
      case 'getUri': return o;
      case 'getData': return o.files[0];
      case 'query': return { items: [[x.name]], index: -1 };
      case 'openInputStream':
        if (!(x instanceof File) || x.size > 8 * 1024 * 1024) throw error('IOException');
        return x.arrayBuffer().then(b => ({ stream: env.input(new Uint8Array(b)) }));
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
      if (files.length) env.enqueue(() => call(owner, 'onActivityResult', code, -1, { files }));
    };
    picker.click();
  };
  api('Executors ExecutorService', (o, name, [x]) => {
    if (name === 'newSingleThreadExecutor') return {};
    if (name === 'execute') env.enqueue(async () => {
      try { await call(x, 'run'); } finally {
        if (env.imagesChanged) { env.imagesChanged = false; await persist('images', rows); }
      }
    });
  });
};
