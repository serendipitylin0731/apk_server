// URLConnection uses the sandbox's browser network stack. No cookies,
// filesystem schemes, host proxy for arbitrary URLs or direct sockets.
module.exports = function network(env) {
  'use strict';
  const { api, bounded, error, unsupported } = env;
  const calls = new Set(), records = new WeakMap();
  let period = 0, count = 0;
  const io = why => error('IOException', why);
  function address(value, base) {
    if (typeof value !== 'string' || value.length > 4096) throw error('MalformedURLException');
    let url;
    try { url = new URL(value, base); } catch { throw error('MalformedURLException'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw error('MalformedURLException');
    return url;
  }
  function init(url) {
    const result = {};
    records.set(result, { url, headers: new Headers(), method: 'GET', timeout: 12000, headerCount: 0 });
    return result;
  }
  const stream = bytes => ({ stream: env.input(bytes) });
  async function load(c) {
    if (!env.data.internet) throw error('SecurityException', '安装包没有声明联网权限。');
    const now = performance.now();
    if (now - period > 60000) { period = now; count = 0; }
    if (++count > 60 || calls.size >= 4) throw io('网络请求过多。');
    const body = c.output?.stream;
    if (body?.at > 65536) throw io('预览请求体超过 64 KiB。');
    const controller = c.controller = new AbortController();
    calls.add(controller);
    const timer = setTimeout(() => controller.abort(), c.timeout);
    try {
      const response = c.response = await fetch(c.url.href, {
        method: c.method, headers: c.headers, mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer',
        signal: controller.signal, redirect: c.redirect === false ? 'error' : 'follow',
        body: body ? body.bytes.slice(0, body.at) : undefined
      });
      const chunks = [];
      let size = 0;
      if (response.body) {
        const reader = response.body.getReader();
        for (;;) {
          const item = await reader.read();
          if (item.done) break;
          size += item.value.length;
          if (size > 2 * 1024 * 1024 || chunks.length >= 4096) {
            await reader.cancel().catch(() => {}); throw io('预览网络响应超过限制。');
          }
          chunks.push(item.value);
        }
      }
      env.allocate(size);
      c.bytes = new Uint8Array(size);
      let i = 0;
      for (const chunk of chunks) { c.bytes.set(chunk, i); i += chunk.length; }
    } catch (e) {
      if (e.javaType) throw e;
      env.warn('网络请求失败。请检查地址、网络和服务器的跨域设置。');
      throw io('网络请求失败或被浏览器跨域策略阻止。');
    } finally { clearTimeout(timer); calls.delete(controller); }
  }
  env.stopNetwork = () => { for (const controller of calls) controller.abort(); };
  window.addEventListener('pagehide', env.stopNetwork);
  api('URL URLConnection HttpURLConnection HttpsURLConnection', (o, name, [x, y], m, type) => {
    const c = records.get(o);
    switch (name) {
      case '<init>': records.set(o, records.get(init(address(y ?? x, records.get(x)?.url)))); return;
      case 'openConnection': return init(c.url);
      case 'toString':
      case 'toExternalForm': return c.url.href;
      case 'getHost': return c.url.hostname;
      case 'getPath': return c.url.pathname;
      case 'getProtocol': return c.url.protocol.slice(0, -1);
      case 'getQuery': return c.url.search.slice(1) || 0;
      case 'getPort': return c.url.port ? Number(c.url.port) : -1;
      case 'setRequestMethod':
        if (!['GET', 'POST', 'HEAD'].includes(x)) throw error('ProtocolException');
        c.method = x; return;
      case 'getRequestMethod': return c.method;
      case 'setRequestProperty':
      case 'addRequestProperty':
        if (typeof x !== 'string' || !/^(?:accept|content-type|accept-language|cache-control|x-[a-z0-9-]{1,60})$/i.test(x)) return;
        if (++c.headerCount > 32 || typeof y !== 'string' || y.length > 4096 || /[\r\n]/.test(y)) throw io('网络请求头超限');
        try { if (name === 'addRequestProperty') c.headers.append(x, y); else c.headers.set(x, y); }
        catch { throw io('无效的请求头'); }
        return;
      case 'setInstanceFollowRedirects': c.redirect = !!x; return;
      case 'setDoOutput': if (x && c.method === 'GET') c.method = 'POST'; return;
      case 'setDoInput':
      case 'setUseCaches':
      case 'setFixedLengthStreamingMode': return;
      case 'setConnectTimeout':
      case 'setReadTimeout': c.timeout = Math.max(1, Math.min(15000, x || 15000)); return;
      case 'getOutputStream':
        if (c.method === 'GET') c.method = 'POST';
        return c.output ??= stream(new Uint8Array(256));
      case 'getResponseMessage':
      case 'getResponseCode':
      case 'getContentLength':
      case 'getContentType':
      case 'getHeaderField':
      case 'getInputStream':
      case 'getErrorStream':
      case 'openStream':
      case 'connect': {
        const request = name === 'openStream' ? records.get(init(c.url)) : c;
        request.promise ??= load(request);
        return request.promise.then(() => {
          const { response, bytes } = request;
          if (name === 'connect') return;
          if (name === 'getResponseCode') return response.status;
          if (name === 'getResponseMessage') return response.statusText;
          if (name === 'getHeaderField') return response.headers.get(x) ?? 0;
          if (name === 'getContentLength') return bytes.length;
          if (name === 'getContentType') return response.headers.get('Content-Type') ?? 0;
          if (name === 'getErrorStream') return response.status >= 400 ? stream(bytes) : 0;
          if (response.status >= 400) throw io('HTTP ' + response.status);
          return stream(bytes);
        });
      }
      case 'disconnect': c.controller?.abort(); return;
      default: unsupported(type, name);
    }
  });
  api('URLEncoder URLDecoder', (o, name, [x], m, type) => {
    if (name === 'encode') return encodeURIComponent(x).replaceAll('%20', '+');
    if (name === 'decode') return decodeURIComponent(x.replaceAll('+', ' '));
    unsupported(type, name);
  });

  const documents = new WeakMap(), jsonNull = env.jsonNull = Object.freeze({ text: 'null' });
  const wrap = value => {
    if (value == null) return jsonNull;
    if (typeof value === 'string') return value;
    if (typeof value !== 'object') return { integer: value };
    const result = {}; documents.set(result, value); return result;
  };
  function raw(value) {
    if (documents.has(value)) return documents.get(value);
    if (value === jsonNull) return null;
    const primitive = value instanceof Object ? value.integer ?? value.text ?? null : value;
    return typeof primitive === 'bigint' ? Number(primitive) : primitive;
  }
  function encode(value) {
    let n = 0, bytes = 0;
    const result = JSON.stringify(value, (k, v) => {
      bounded(++n, 16384);
      bounded(bytes += k.length + (typeof v === 'string' ? v.length : 8), 524288);
      return v;
    });
    env.allocate(result.length * 2);
    return result;
  }
  api('JSONObject JSONArray', (o, name, a, m, type) => {
    const [key, fallback] = a, list = type === 'JSONArray', doc = documents.get(o);
    const problem = () => error('JSONException', 'JSON 数据无效');
    if (name === '<init>') {
      let value = list ? [] : Object.create(null);
      if (typeof key === 'string') {
        bounded(key.length, 524288);
        try { value = JSON.parse(key); } catch { throw problem(); }
        if (!value || typeof value !== 'object' || list !== Array.isArray(value)) throw problem();
      } else if (key?.entries instanceof Map) value = Object.fromEntries([...key.entries].map(([k, v]) => [k, raw(v)]));
      else if (key?.items && list) value = key.items.map(raw);
      documents.set(o, value); return;
    }
    if (name === 'quote') return encode(key);
    if (name === 'length') return list ? doc.length : Object.keys(doc).length;
    if (name === 'toString') {
      try { return encode(doc); } catch (e) { if (e instanceof TypeError) throw problem(); throw e; }
    }
    if (name === 'put' || name === 'putOpt') {
      const index = list && a.length === 1 ? doc.length : key;
      if (list) bounded(index, 16383);
      else if (typeof index !== 'string' || index.length > 512) throw problem();
      const kind = m.args.at(-1), v = a.at(-1);
      if (kind.startsWith('L') && v === 0 && !list) { if (name === 'put') delete doc[index]; return o; }
      if (documents.has(v) && documents.get(v) === doc) throw problem();
      const item = kind === 'Z' ? !!v : kind.startsWith('L') && v === 0 ? null : raw(v);
      if (typeof item === 'number' && !Number.isFinite(item)) throw problem();
      Object.defineProperty(doc, index, { value: item, writable: true, enumerable: true, configurable: true });
      return o;
    }
    const exists = Object.hasOwn(doc, key), value = exists ? doc[key] : undefined;
    if (name === 'has') return exists;
    if (name === 'isNull') return value == null;
    if (name === 'remove') { if (list) doc.splice(key, 1); else delete doc[key]; return exists ? wrap(value) : 0; }
    if (!/^(get|opt)/.test(name)) unsupported(type, name);
    const kind = name.slice(3);
    if (exists && value === null && !kind) return jsonNull;
    if (value != null) {
      if (kind === 'String') return typeof value === 'object' ? encode(value) : String(value);
      if (kind === 'Int' && Number.isFinite(+value)) return +value | 0;
      if (kind === 'Double' && Number.isFinite(+value)) return +value;
      if (kind === 'Long' && Number.isFinite(+value)) return BigInt(Math.trunc(+value));
      if (kind === 'Boolean' && /^(?:true|false)$/i.test(String(value))) return String(value).toLowerCase() === 'true';
      if (!kind || kind === 'JSONArray' && Array.isArray(value) || kind === 'JSONObject' && typeof value === 'object' && !Array.isArray(value)) {
        return wrap(value);
      }
    }
    if (name.startsWith('get')) throw problem();
    return fallback ?? (kind === 'Long' ? 0n : kind === 'String' ? '' : 0);
  });
};
