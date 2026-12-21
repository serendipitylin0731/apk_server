// This adapter runs in an origin-isolated document. Its storage lives only
// for the open page, with no access to the editor or another APK's storage.
export function installWebResources(entry: string, records: [string, string, string][], links: boolean) {
  const files = new Map(records.map(([name, type, body]) => [name, { type, body }]));
  const direct = window.fetch.bind(window);
  const root = 'https://apk.invalid/';
  const base = root + entry.split('/').map(encodeURIComponent).join('/');
  window.fetch = async (input, init) => {
    const ref = typeof input === 'string' || input instanceof URL ? String(input) : '';
    if (!ref || !['GET', 'HEAD'].includes((init?.method || 'GET').toUpperCase())) return direct(input, init);
    let name = '';
    try {
      const url = new URL(ref, base);
      if (url.origin === 'https://apk.invalid') name = decodeURIComponent(url.pathname.slice(1));
    } catch { /* The browser reports invalid or missing URLs. */ }
    const item = files.get(name);
    if (!item) return direct(input, init);
    if (init?.signal?.aborted) throw init.signal.reason;
    const bytes = Uint8Array.from(atob(item.body), c => c.charCodeAt(0));
    return new Response(init?.method?.toUpperCase() === 'HEAD' ? null : bytes,
      { status: 200, headers: { 'Content-Type': item.type, 'Content-Length': String(bytes.length) } });
  };
  for (const storage of ['localStorage', 'sessionStorage']) {
    const map = new Map<string, string>();
    let used = 0;
    Object.defineProperty(window, storage, { configurable: true, value: {
      get length() { return map.size; },
      key(i: number) { return [...map.keys()][i] ?? null; },
      getItem(key: string) { return map.get(String(key)) ?? null; },
      setItem(key: string, val: string) {
        key = String(key); val = String(val);
        const next = used + val.length - (map.get(key)?.length ?? 0) + (map.has(key) ? 0 : key.length);
        if (next > 524288 || !map.has(key) && map.size >= 1024) throw new DOMException('页面存储超出上限', 'QuotaExceededError');
        map.set(key, val); used = next;
      },
      removeItem(key: string) {
        key = String(key);
        if (map.has(key)) used -= key.length + map.get(key)!.length;
        map.delete(key);
      },
      clear() { used = 0; map.clear(); }
    } });
  }
  if (!links) return;
  function connect(event: MessageEvent) {
    if (event.source !== parent || event.data?.type !== 'apkPreview.links' || !event.ports[0]) return;
    window.removeEventListener('message', connect);
    const channel = event.ports[0];
    document.addEventListener('click', e => {
      if (!e.isTrusted || e.defaultPrevented || !(e.target instanceof Element)) return;
      const file = e.target.closest<HTMLAnchorElement>('a[data-apk-target]')?.dataset.apkTarget;
      if (file) { e.preventDefault(); channel.postMessage(file); }
    });
  }
  window.addEventListener('message', connect);
}
