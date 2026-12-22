// A bounded relational subset inside the opaque frame. SQL never leaves the
// frame and all database names, identifiers and values are treated as data.
module.exports = function database(env) {
  'use strict';
  const { api, maybe, unsupported, bounded, error, tick } = env;
  const stores = new Map();
  const limit = 4 * 1024 * 1024;
  let legacy = [], dirty = false, writing = false, usage = 0, count = 0;
  const sqlError = message => error('SQLiteException', message);
  function check(condition, detail = '当前预览不支持此 SQL 语句') {
    if (!condition) throw sqlError(detail);
  }
  function id(key) {
    check(typeof key === 'string' && /^[a-z_]\w{0,95}$/i.test(key));
    return key.toLowerCase();
  }
  function sql(input) {
    check(typeof input === 'string' && input.length <= 4096);
    return input.trim().replace(/;$/, '').replace(/[\x60"\[\]]/g, '').replace(/\s+/g, ' ');
  }
  function dbFor(name) {
    check(typeof name === 'string' && name.length <= 256);
    if (!stores.has(name)) {
      bounded(stores.size, 15); stores.set(name, { name, tables: new Map() });
    }
    return stores.get(name);
  }
  const unpack = v => Array.isArray(v) ? v.length === 1 ? env.decode(v[0]) : BigInt(v[1]) : v;
  const pack = v => v instanceof Uint8Array ? [env.encode(v)] : typeof v === 'bigint' ? ['i', String(v)] : v;
  const plain = v => v?.integer ?? v?.text ?? v;
  function measure(row) {
    let size = 20;
    for (const v of row) {
      check(v == null || typeof v === 'number' || typeof v === 'string' || typeof v === 'bigint' || v instanceof Uint8Array);
      size += v instanceof Uint8Array ? Math.ceil(v.length / 3) * 4 + 28
        : typeof v === 'string' ? new TextEncoder().encode(JSON.stringify(v)).length + 16 : 40;
      if (size > limit) break;
    }
    return size;
  }
  function create(db, statement) {
    const parts = /^CREATE TABLE (?:IF NOT EXISTS )?(\w+) *\((.+)\)$/i.exec(statement);
    check(parts);
    const name = id(parts[1]);
    if (db.tables.has(name)) return db.tables.get(name);
    bounded(db.tables.size, 31);
    const columns = [], unique = [], required = [], blobs = [], integer = [];
    let primary = -1;
    // Split top-level clauses, preserving comma-separated compound keys.
    let start = 0, depth = 0;
    const clauses = [];
    for (let i = 0; i <= parts[2].length; i++) {
      const char = parts[2][i];
      if (char === '(') depth++;
      if (char === ')') depth--;
      if (char === ',' && !depth || !char) { clauses.push(parts[2].slice(start, i).trim()); start = i + 1; }
    }
    check(!depth && clauses.length <= 64);
    for (const clause of clauses) {
      const key = /^(?:CONSTRAINT \w+ )?(?:UNIQUE|PRIMARY KEY)\s*\(([\w ,]+)\)$/i.exec(clause);
      if (key) { unique.push(key[1].split(',').map(n => columns.indexOf(id(n.trim())))); continue; }
      const spec = /^(\w+)(?: (.*))?$/.exec(clause);
      check(spec && columns.length < 48);
      const column = id(spec[1]), rule = spec[2] || '';
      check(!columns.includes(column) && !/^(?:foreign|constraint|check)$/i.test(column));
      const i = columns.length;
      columns.push(column);
      if (/\b(?:INT|INTEGER)\b/i.test(rule)) integer.push(i);
      if (/\bBLOB\b/i.test(rule)) blobs.push(i);
      if (/\bNOT NULL\b/i.test(rule)) required.push(i);
      if (/\bPRIMARY KEY\b/i.test(rule) && integer.includes(i)) primary = i;
      if (/\bUNIQUE\b|\bPRIMARY KEY\b/i.test(rule)) unique.push([i]);
    }
    check(columns.length && unique.every(key => key.every(i => i >= 0)));
    const table = { name, statement, columns, unique, required, primary, blobs, rows: [], serial: 0 };
    db.tables.set(name, table);
    // Version 1.4 stored one table as an array of records. Import only into
    // a schema having the same columns. Decode blobs according to that schema.
    if (legacy.length && columns.every(k => Object.hasOwn(legacy[0], k)) && columns.length === Object.keys(legacy[0]).length) {
      for (const item of legacy) {
        const row = columns.map((k, i) => blobs.includes(i) ? env.decode(item[k]) : item[k]);
        append(table, row);
      }
      legacy = [];
    }
    return table;
  }
  function append(table, row) {
    check(row.length === table.columns.length);
    const size = measure(row);
    check(count < 1024 && usage + size <= limit, '预览数据库超过 4 MiB 或 1024 行');
    table.rows.push(row);
    if (table.primary >= 0) table.serial = Math.max(table.serial, Number(row[table.primary]) || 0);
    usage += size; count++;
  }
  function tableFor(db, name) {
    const table = db.tables.get(id(name));
    check(table, '找不到数据表 ' + name);
    return table;
  }
  function readable(db, key) {
    if (id(key) !== 'sqlite_sequence') return tableFor(db, key);
    const rows = [];
    for (const t of db.tables.values()) {
      if (t.serial && /\bAUTOINCREMENT\b/i.test(t.statement)) rows.push([t.name, t.serial]);
    }
    return { columns: ['name', 'seq'], rows };
  }
  function column(table, key) {
    const position = table.columns.indexOf(id(key.trim()));
    check(position >= 0, '找不到数据列 ' + key);
    return position;
  }
  function value(input, params) {
    if (input === '?') { check(params.length); return plain(params.shift()); }
    if (/^null$/i.test(input)) return null;
    if (/^-?\d+(?:\.\d+)?$/.test(input)) return Number(input);
    check(/^'(?:[^']|'')*'$/.test(input));
    return input.slice(1, -1).replaceAll("''", "'");
  }
  function matcher(table, where, args) {
    if (!where) return () => true;
    const params = Array.from(args || []);
    bounded(params.length, 64);
    const tests = sql(where).split(/ AND /i).map(clause => {
      const p = /^(\w+) *(=|!=|<>|>=|<=|<|>|IS NOT |IS ) *(.+)$/i.exec(clause.trim());
      check(p);
      const at = column(table, p[1]), operator = p[2].trim().toUpperCase(), v = value(p[3], params);
      return row => {
        const x = row[at]; tick();
        if (x == null || v == null) {
          return operator === 'IS' ? x === v : operator === 'IS NOT' && x !== v;
        }
        switch (operator) {
          case '!=':
          case '<>':
          case 'IS NOT': return String(x) !== String(v);
          case '=':
          case 'IS': return String(x) === String(v);
          case '>': return x > v;
          case '>=': return x >= v;
          case '<': return x < v;
          case '<=': return x <= v;
        }
      };
    });
    return row => tests.every(test => test(row));
  }
  // Parse a bounded set of expressions. No SQL text is evaluated as code.
  function projection(table, input) {
    const parts = input.split(/ AS /i);
    check(parts.length <= 2);
    const label = parts[1] ? id(parts[1]) : input;
    const fallback = /^(?:coalesce|ifnull)\((.+), *(-?\d+|NULL)\)$/i.exec(parts[0]);
    const expression = fallback ? fallback[1].trim() : parts[0];
    const aggregate = /^(count|max|min|sum|avg)\( *(\w+|\*) *\)$/i.exec(expression);
    if (aggregate) {
      const op = aggregate[1].toLowerCase(), key = aggregate[2];
      check(key !== '*' || op === 'count');
      const index = key === '*' ? -1 : column(table, key);
      return { label, reduce(rows) {
        let n = 0, result = null;
        for (const row of rows) {
          tick();
          const v = index === -1 ? 1 : row[index];
          if (v == null) continue;
          n++;
          if (op === 'sum' || op === 'avg') result = (result ?? 0) + (Number(v) || 0);
          else if (op !== 'count' && (result == null || (op === 'max' ? v > result : v < result))) result = v;
        }
        if (op === 'count') return n;
        if (!n) return fallback ? value(fallback[2], []) : null;
        return op === 'avg' ? result / n : result;
      } };
    }
    const test = /^(\w+) IS (NOT )?NULL$/i.exec(expression);
    if (test) {
      const i = column(table, test[1]);
      return { label, read: row => +((row[i] == null) !== !!test[2]) };
    }
    if (/^-?\d+$/.test(expression)) return { label, read: () => Number(expression) };
    const i = column(table, expression);
    const missing = fallback ? value(fallback[2], []) : null;
    return { label, read: row => row[i] ?? missing };
  }
  function select(table, cols, where, args, order, max) {
    let rows = table.rows.filter(matcher(table, where, args));
    if (order) {
      const keys = sql(order).split(',').map(clause => {
        const p = /^(\w+)(?: (ASC|DESC))?$/i.exec(clause.trim()); check(p);
        return [column(table, p[1]), /^desc$/i.test(p[2]) ? -1 : 1];
      });
      rows.sort((a, b) => {
        for (const [i, direction] of keys) { tick(); if (a[i] !== b[i]) return (a[i] > b[i] ? 1 : -1) * direction; }
        return 0;
      });
    }
    if (!cols || cols[0] === '*') cols = table.columns;
    bounded(cols.length, 48);
    const fields = cols.map(k => projection(table, k)), columns = fields.map(f => f.label);
    if (max) check(/^\d+$/.test(max));
    if (fields.some(f => f.reduce)) {
      check(fields.every(f => f.reduce));
      return { columns, items: max && !Number(max) ? [] : [fields.map(f => f.reduce(rows))], index: -1 };
    }
    if (max) rows = rows.slice(0, Number(max));
    env.allocate(rows.length * (fields.length * 8 + 24));
    return { columns, items: rows.map(row => fields.map(f => f.read(row))), index: -1 };
  }
  function rawQuery(db, input, params) {
    const match = /^SELECT (.+?) FROM (\w+)(.*)$/i.exec(sql(input));
    check(match);
    let rest = match[3], order, max, where;
    const end = / LIMIT (\d+)$/i.exec(rest);
    if (end) { max = end[1]; rest = rest.slice(0, end.index); }
    const sort = / ORDER BY (.+)$/i.exec(rest);
    if (sort) { order = sort[1]; rest = rest.slice(0, sort.index); }
    if (rest) { check(/^ WHERE /i.test(rest)); where = rest.slice(7); }
    const cols = [];
    let start = 0, depth = 0;
    for (let i = 0; i <= match[1].length; i++) {
      const c = match[1][i];
      if (c === '(') depth++;
      if (c === ')') depth--;
      check(depth >= 0 && depth <= 2);
      if (c === ',' && !depth || !c) { cols.push(match[1].slice(start, i).trim()); start = i + 1; }
    }
    check(depth === 0);
    return select(readable(db, match[2]), cols, where, params, order, max);
  }
  function setValues(table, row, values) {
    for (const [key, entry] of values) row[column(table, key)] = plain(entry);
    check(table.required.every(i => row[i] != null), '非空约束失败');
    return row;
  }
  function conflict(table, rows, row) {
    return rows.findIndex(item => table.unique.some(keys => keys.every(i => {
      tick(); return row[i] != null && String(item[i]) === String(row[i]);
    })));
  }
  function insert(db, table, values, policy) {
    const row = new Array(table.columns.length).fill(null);
    if (table.primary >= 0) row[table.primary] = table.serial + 1;
    setValues(table, row, values);
    const old = conflict(table, table.rows, row);
    if (old >= 0 && policy !== 5) {
      if (policy === -1) throw error('SQLiteConstraintException');
      return -1n;
    }
    if (old >= 0) {
      const n = measure(table.rows[old]);
      check(usage - n + measure(row) <= limit);
      usage -= n; count--; table.rows.splice(old, 1);
    }
    append(table, row); changed(db);
    return BigInt(table.primary === -1 ? count : row[table.primary]);
  }
  function update(db, table, values, where, params) {
    const match = matcher(table, where, params);
    const rows = [];
    let updated = 0, total = usage;
    for (const old of table.rows) {
      if (!match(old)) { rows.push(old); continue; }
      total -= measure(old); updated++;
      if (values) {
        const row = setValues(table, old.slice(), values);
        total += measure(row);
        check(total <= limit);
        rows.push(row);
      }
    }
    if (values && table.unique.length) {
      for (let i = 0; i < rows.length; i++) check(conflict(table, rows, rows[i]) === i, '唯一约束失败');
    }
    count += rows.length - table.rows.length; usage = total;
    table.rows = rows; changed(db); return updated;
  }
  function execute(db, input, bindings) {
    const statement = sql(input);
    if (/^CREATE TABLE /i.test(statement)) { create(db, statement); changed(db); return; }
    if (/^CREATE (?:UNIQUE )?INDEX /i.test(statement)) { env.warn('预览数据库不创建索引。'); return; }
    const drop = /^DROP TABLE (?:IF EXISTS )?(\w+)$/i.exec(statement);
    if (drop) {
      const name = id(drop[1]), table = db.tables.get(name);
      if (table) { update(db, table); db.tables.delete(name); changed(db); }
      return;
    }
    const remove = /^DELETE FROM (\w+)(?: WHERE (.+))?$/i.exec(statement);
    if (remove) { update(db, tableFor(db, remove[1]), undefined, remove[2], bindings); return; }
    const add = /^INSERT(?: OR (REPLACE|IGNORE))? INTO (\w+)(?: *\(([\w ,]+)\))? VALUES *\((.+)\)$/i.exec(statement);
    if (add) {
      const table = tableFor(db, add[2]), params = Array.from(bindings || []);
      const keys = add[3] ? add[3].split(',').map(c => c.trim()) : table.columns;
      const entries = add[4].split(','); check(entries.length === keys.length);
      const values = new Map(keys.map((key, i) => [key, value(entries[i].trim(), params)]));
      insert(db, table, values, /^REPLACE$/i.test(add[1]) ? 5 : add[1] ? 4 : -1); return;
    }
    check(false);
  }
  env.restoreTables = items => {
    for (const db of stores.values()) db.tables.clear();
    legacy = []; usage = 0; count = 0; dirty = false;
    if (items.length && !Array.isArray(items[0])) { legacy = items; return; }
    for (const [name, schema, rows, serial] of items) {
      try {
        const table = create(dbFor(name), sql(schema));
        for (const row of rows) append(table, row.map(unpack));
        if (Number.isSafeInteger(serial)) table.serial = Math.max(table.serial, serial);
      } catch { env.warn('部分预览数据无法恢复。'); }
    }
  };
  function changed(db) {
    dirty = true;
    if (!env.inTask && !db.transaction) queueMicrotask(env.saveTables);
  }
  env.saveTables = async () => {
    if (writing || !dirty || env.inTask || [...stores.values()].some(db => db.transaction)) return;
    writing = true;
    try {
      do {
        dirty = false;
        const entries = [];
        for (const db of stores.values()) {
          for (const table of db.tables.values()) {
            const entry = [db.name, table.statement, table.rows.map(row => row.map(pack))];
            if (/\bAUTOINCREMENT\b/i.test(table.statement)) entry.push(table.serial);
            entries.push(entry);
          }
        }
        await env.persist('images', entries);
      } while (dirty && !env.inTask && ![...stores.values()].some(db => db.transaction));
    } finally { writing = false; }
  };
  api('ContentValues', (o, name, [x, y], m, type) => {
    switch (name) {
      case '<init>': o.values = new Map(x?.values); return;
      case 'put': bounded(o.values.size, 48); o.values.set(id(x), y === 0 && m.args[1]?.startsWith('L') ? null : plain(y)); return;
      case 'putNull': bounded(o.values.size, 48); o.values.set(id(x), null); return;
      case 'getAsString': return String(o.values.get(id(x)) ?? '');
      case 'get': return o.values.get(id(x)) ?? 0;
      case 'size': return o.values.size;
      case 'remove': o.values.delete(id(x)); return;
      case 'clear': o.values.clear(); return;
      default: unsupported(type, name);
    }
  });
  api('DatabaseUtils', (o, name, [db, x, y, z], m, type) => {
    if (name === 'queryNumEntries') {
      const table = readable(db, x);
      return BigInt(table.rows.filter(matcher(table, y, z)).length);
    }
    if (name !== 'longForQuery' && name !== 'stringForQuery') unsupported(type, name);
    const result = rawQuery(db, x, y);
    if (!result.items.length) throw error('SQLiteDoneException');
    const v = result.items[0][0];
    if (name === 'stringForQuery') return v == null ? 0 : String(v);
    if (typeof v === 'bigint') return v;
    if (typeof v === 'string' && /^[+-]?\d{1,19}$/.test(v)) return BigInt(v);
    return Number.isFinite(Number(v)) ? BigInt(Math.trunc(Number(v))) : 0n;
  });
  api('SQLiteOpenHelper SQLiteDatabase', (o, name, a, m, type) => {
    const [x, y, z, u] = a;
    switch (name) {
      case '<init>': o.dbName = y || ''; return;
      case 'getDatabaseName': return o.dbName || '';
      case 'getWritableDatabase':
      case 'getReadableDatabase': {
        if (o.handle) return o.handle;
        const db = dbFor(o.dbName ?? '');
        o.handle = db;
        maybe(o, 'onConfigure', db);
        if (!db.tables.size) maybe(o, 'onCreate', db);
        maybe(o, 'onOpen', db);
        return db;
      }
      case 'openOrCreateDatabase': return dbFor(x);
      case 'onOpen':
      case 'onConfigure':
      case 'close': return;
      case 'isOpen': return true;
      case 'execSQL': execute(o, x, y); return;
      case 'rawQuery': return rawQuery(o, x, y);
      case 'query': check(!a[4] && !a[5]); return select(readable(o, x), y, z, u, a[6], a[7]);
      case 'insert':
      case 'insertOrThrow':
      case 'replace':
      case 'insertWithOnConflict': return insert(o, tableFor(o, x), z.values, name === 'replace' ? 5 : name === 'insertOrThrow' ? -1 : u);
      case 'update': return update(o, tableFor(o, x), y.values, z, u);
      case 'delete': return update(o, tableFor(o, x), undefined, y, z);
      case 'beginTransaction':
      case 'beginTransactionNonExclusive':
        check(!o.transaction && ![...stores.values()].some(db => db.transaction));
        o.transaction = { count, usage, tables: new Map([...o.tables].map(([k, t]) => [k, { ...t, rows: t.rows.slice() }])) };
        return;
      case 'inTransaction': return !!o.transaction;
      case 'setTransactionSuccessful': check(o.transaction); o.transaction.ok = true; return;
      case 'endTransaction':
        check(o.transaction);
        if (!o.transaction.ok) {
          o.tables = o.transaction.tables; count = o.transaction.count; usage = o.transaction.usage;
        }
        o.transaction = null; changed(o); return;
      default: unsupported(type, name);
    }
  });
  api('Cursor SQLiteCursor', (o, name, [x], m, type) => {
    const v = o.items[o.index]?.[x];
    switch (name) {
      case 'getCount': return o.items.length;
      case 'getPosition': return o.index;
      case 'getColumnCount': return o.columns?.length || o.items[0]?.length || 0;
      case 'getColumnName': return o.columns?.[x] || '';
      case 'getColumnIndexOrThrow':
      case 'getColumnIndex': {
        const n = o.columns ? o.columns.findIndex(key => key.toLowerCase() === x.toLowerCase()) : 0;
        if (name === 'getColumnIndexOrThrow' && n < 0) throw error('IllegalArgumentException');
        return n;
      }
      case 'moveToFirst': o.index = 0; return o.items.length > 0;
      case 'moveToLast': o.index = o.items.length - 1; return o.index >= 0;
      case 'moveToPosition': o.index = x; return x >= 0 && x < o.items.length;
      case 'moveToPrevious': return --o.index >= 0;
      case 'moveToNext': return ++o.index < o.items.length;
      case 'isAfterLast': return o.index >= o.items.length;
      case 'isNull': return v == null;
      case 'getLong': return BigInt(v ?? 0);
      case 'getBlob': return v ?? 0;
      case 'getFloat':
      case 'getDouble': return Number(v) || 0;
      case 'getInt': return Number(v) | 0;
      case 'getString': return v == null ? 0 : String(v);
      case 'close': return;
      default: unsupported(type, name);
    }
  });
};
