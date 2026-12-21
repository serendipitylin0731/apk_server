import type { ApkArchive } from './apk-archive';
import type { PythonService } from './python-service';
import { aborted, ServiceError } from './types';

const mib = 1024 * 1024;
export interface PythonBundle {
  app: Buffer;
  requirements: Buffer;
  module: string;
  mode: 'wsgi' | 'http';
  timetable?: boolean;
}
export type PythonApp = PythonBundle | { unavailable: string };
export interface ApiRequest {
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';
  path: string; body: string; localUI: boolean;
}
export interface ApiReply { status: number; body: string; notice?: string }

// A module name is obtained from a bounded, unambiguous archive path. The
// web page cannot choose an entry point, a host file, a process or a URL.
export async function readPythonApp(apk: ApkArchive, nested: ApkArchive, app: Buffer,
  files: ReadonlyMap<string, Buffer>, signal?: AbortSignal) {
  const scripts = [...files].filter(([name]) => /\.(?:m?js|html?)$/i.test(name));
  // Do not activate a privileged protocol adapter merely because an
  // unrelated catalogue application happens to share one endpoint.
  const rail = ['/api/live/catalog', '/api/live/jobs', '/api/live/estimate', 'X-Ticket-Plan']
    .every(marker => scripts.some(([, file]) => file.includes(marker)));
  if (!rail && !scripts.some(([, file]) => file.includes('/api/') || file.includes('/health'))) return;
  const candidates = nested.names().filter(n => /^(?:[A-Za-z_]\w{0,62}\/){0,8}(?!__init__\.)[A-Za-z_]\w{0,62}\.pyc?$/.test(n)
    && (!rail || /(?:^|\/)runtime\.pyc?$/.test(n)));
  const unavailable = (reason: string) => ({ rail, service: { unavailable: reason } });
  if (!candidates.length && !rail) return;
  if (!['linux', 'win32'].includes(process.platform) || process.arch !== 'x64') {
    return unavailable('包内 Python 服务需要 Windows x64 或 Linux x64 扩展宿主。');
  }
  try {
    const build = JSON.parse((await apk.read('assets/chaquopy/build.json', 256 * 1024, signal)).toString('utf8'));
    if (build?.python_version !== '3.13') return unavailable('包内 Python 版本与内置 Python 3.13 不兼容。');
    const matches = new Map<string, PythonBundle['mode']>();
    let remaining = mib;
    if (candidates.length > 64) return unavailable('Python 模块数量超出自动识别上限。');
    for (const name of candidates) {
      const size = nested.size(name)!;
      if (size > 256 * 1024 || size > remaining) return unavailable('Python 服务入口超过轻量分析上限。');
      remaining -= size;
      const bytes = await nested.read(name, size, signal);
      const module = name.replace(/\.pyc?$/, '').replaceAll('/', '.');
      if (!rail && ((bytes.includes('application') && (bytes.includes('start_response') || name.endsWith('wsgi.pyc'))) ||
          (bytes.includes('Flask') && bytes.includes('app')))) matches.set(module, 'wsgi');
      else if (bytes.includes('start') && (/(?:^|\.)(?:runtime|server)$/.test(module) || bytes.includes('HTTPServer'))) {
        matches.set(module, 'http');
      }
    }
    if (matches.size !== 1) {
      if (!matches.size && !rail) return;
      return unavailable(matches.size > 1 ? '包中有多个可能的 Python 入口，未自动执行。' : '未识别出兼容的 Python 服务入口。');
    }
    const [[module, mode]] = matches;
    const requirementsFile = 'assets/chaquopy/requirements-common.imy';
    const requirements = apk.size(requirementsFile) ? await apk.read(requirementsFile, 3 * mib, signal) : Buffer.alloc(0);
    const timetable = rail && nested.names().some(name => /(?:^|\/)bootstrap\/output_gtfs\.zip$/.test(name));
    const service: PythonBundle = { app, module, mode, requirements, timetable };
    return { rail, service };
  } catch {
    aborted(signal);
    return unavailable('无法读取 APK 中的 Python 依赖或构建信息。');
  }
}

export function apiRequest(data: Record<string, unknown>): ApiRequest | undefined {
  const { path, method, body } = data;
  if (typeof path !== 'string' || path.length > 600 || !/^\/(?:api\/[\w./~-]+|health)(?:\?[\w_.~%&=+,-]*)?$/.test(path)
      || path.split('?')[0].split('/').some(s => s === '..' || s === '.') || path.includes('//')
      || /%(?:0a|0d|00)/i.test(path) || typeof body !== 'string' || Buffer.byteLength(body) > 65536
      || method !== 'GET' && method !== 'HEAD' && method !== 'POST' && method !== 'PUT' && method !== 'PATCH'
        && method !== 'DELETE' && method !== 'OPTIONS' || (method === 'GET' || method === 'HEAD') && body.length) return;
  return { path, method, body, localUI: false };
}

export class ApiBridge {
  private service?: PythonService;
  private closed = false;
  private active = 0;
  constructor(private readonly app: PythonApp, private readonly runtime: string, private readonly root: string) {}
  async request(data: Record<string, unknown>): Promise<ApiReply> {
    const reject = (status: number, notice: string) => ({ status, body: JSON.stringify({ error: notice }), notice });
    const request = apiRequest(data);
    if (!request) return reject(400, '此请求不属于应用内 API。');
    if ('unavailable' in this.app) return reject(503, this.app.unavailable);
    if (this.active >= 8) return reject(429, '应用内 API 请求过多。');
    this.active++;
    try {
      if (!this.service) {
        const { PythonService } = await import('./python-service');
        if (this.closed) return reject(410, '页面已关闭。');
        this.service ??= new PythonService(this.runtime, this.root, this.app);
      }
      return await this.service.request(request);
    } catch (e) {
      return reject(503, e instanceof ServiceError ? e.message : '应用内 API 启动失败。');
    } finally { this.active--; }
  }
  async close(): Promise<void> {
    this.closed = true;
    await this.service?.close();
  }
}

// Serialized into the opaque document. Unrelated requests stay with the
// browser, including its normal cross-origin and content security policies.
export function installApiBridge(): void {
  const direct = window.fetch.bind(window);
  const pending = new Map<number, (reply: ApiReply) => void>();
  let serial = 0;
  const connected = new Promise<MessagePort>(resolve => {
    function receive(event: MessageEvent) {
      if (event.source !== parent || event.data?.type !== 'apkPreview.service' || !event.ports[0]) return;
      window.removeEventListener('message', receive);
      const port = event.ports[0];
      port.onmessage = ({ data }) => pending.get(data?.id)?.(data);
      resolve(port);
    }
    window.addEventListener('message', receive);
  });
  window.fetch = async (input, init) => {
    const address = typeof input === 'string' || input instanceof URL ? String(input).split('#')[0] : '';
    const path = address.replace(/^https:\/\/apk\.invalid\//, '/').replace(/^(?:\.\/)?(api\/|health(?:\?|$))/, '/$1');
    if (!path.startsWith('/api/') && !/^\/health(?:\?|$)/.test(path)) return direct(input, init);
    const method = (init?.method ?? 'GET').toUpperCase(), body = init?.body ?? '';
    if (pending.size >= 8 || path.length > 600 || !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method)
        || typeof body !== 'string' || body.length > 65536) {
      return Response.json({ error: '应用内请求超出限制。' }, { status: 400 });
    }
    const id = ++serial;
    return new Promise<Response>((resolve, reject) => {
      function done(response?: ApiReply) {
        pending.delete(id);
        clearTimeout(timer); init?.signal?.removeEventListener('abort', abort);
        if (!response) { reject(init?.signal?.reason); return; }
        const { status } = response;
        resolve(new Response(method === 'HEAD' || [204, 205, 304].includes(status) ? null : response.body,
          { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } }));
      }
      const abort = () => done();
      const timer = setTimeout(() => done({ status: 504, body: '{"error":"应用内 API 超时"}' }), 80000);
      if (init?.signal?.aborted) { abort(); return; }
      init?.signal?.addEventListener('abort', abort, { once: true });
      pending.set(id, done);
      void connected.then(port => {
        if (pending.has(id)) port.postMessage({ id, method, path, body, localUI: false });
      });
    });
  };
}
