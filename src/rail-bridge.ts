import { loadStationCatalog } from './rail-catalog';
import { delay } from './io';
import { downloadRail, downloadTimetable, stationUrl, timetableUrl } from './rail-network';
import type { PythonService } from './python-service';
import { ServiceError } from './types';

export interface PythonBundle { app: Buffer; requirements: Buffer; timetable?: boolean }
export type RailApplication = PythonBundle | { unavailable: string };
export interface RailRequest { method: 'GET' | 'POST'; path: string; body: string; localUI: boolean }
export interface RailReply { status: number; body: string; notice?: string }

const getPath = /^\/(?:health|api\/(?:datasets|stations(?:\?dataset=[a-zA-Z0-9._%~-]{1,512})?|live\/(?:catalog|jobs\/[a-f0-9]{32})))$/;
const postPath = /^\/api\/(?:community\/refresh|live\/(?:estimate|sync|jobs(?:\/[a-f0-9]{32}\/stop)?))$/;
function parseRequest(data: Record<string, unknown>): RailRequest | undefined {
  const { path, method, body, localUI } = data;
  if (typeof path !== 'string' || path.length > 600 || /[\r\n]/.test(path) ||
      typeof body !== 'string' || Buffer.byteLength(body) > 65536 || typeof localUI !== 'boolean') { return; }
  if ((method === 'GET' && getPath.test(path) && !body) || (method === 'POST' && postPath.test(path))) {
    return { method, path, body, localUI };
  }
}

function errorReply(status: number, error: string): RailReply {
  return { status, body: JSON.stringify({ error }), notice: error };
}

export class RailBridge {
  private readonly controller = new AbortController();
  private service?: PythonService;
  private notice = '';
  private active = 0;
  private nextRail = 0;
  private lastTimetable = 0;

  constructor(private readonly app: RailApplication, private readonly runtime: string,
    private readonly root: string, private refresh: boolean) {}

  private async catalog(signal: AbortSignal) {
    const result = await loadStationCatalog(this.root, this.refresh, signal);
    this.refresh = false;
    this.notice = result.notice;
    return result;
  }

  async request(data: Record<string, unknown>): Promise<RailReply> {
    const request = parseRequest(data);
    if (!request) { return errorReply(400, '无效的行程服务请求。'); }
    if (this.active >= 8) { return errorReply(429, '请求过多，请稍后再试。'); }
    const signal = this.controller.signal;
    this.active++;
    try {
      signal.throwIfAborted();
      if ('unavailable' in this.app) {
        if (request.path !== '/api/live/catalog') { return errorReply(503, this.app.unavailable); }
        const result = await this.catalog(signal);
        return { status: 200, body: JSON.stringify(result.catalog), notice: result.notice };
      }
      if (!this.service) {
        const { PythonService } = await import('./python-service');
        signal.throwIfAborted();
        const bundle = this.app;
        this.service ??= new PythonService(this.runtime, this.root, bundle, async (url, headers, cancel) => {
          const now = Date.now();
          if (bundle.timetable && url === timetableUrl) {
            if (now - this.lastTimetable < 10_000) { throw new Error('rate limit'); }
            this.lastTimetable = now;
            return downloadTimetable(cancel);
          }
          // A route search and the station picker can ask for data together.
          // Space these requests instead of turning a small burst into an error.
          const slot = Math.max(now, this.nextRail);
          this.nextRail = slot + 200;
          if (slot > now) { await delay(slot - now, cancel); }
          if (url !== stationUrl) { return downloadRail(url, headers, cancel); }
          const { source } = await this.catalog(cancel);
          return { status: 200, headers: [['content-type', 'application/javascript']], body: Buffer.from(source) };
        });
      }
      const reply = await this.service.request(request);
      return { ...reply, notice: this.notice };
    } catch (error) {
      const reason = 'unavailable' in this.app ? '无法读取 12306 车站目录，请检查宿主机网络。'
        : error instanceof ServiceError ? error.message : '行程服务无法启动，请检查插件安装。';
      return errorReply(503, reason);
    } finally { this.active--; }
  }

  async close(): Promise<void> {
    this.controller.abort();
    await this.service?.close();
  }
}

// Serialized before the APK's own JavaScript. A dedicated port carries only
// application HTTP messages. It never exposes acquireVsCodeApi to the frame.
export function installRailBridge(version = '', guide = ''): void {
  const direct = window.fetch.bind(window);
  let serial = 0;
  const pending = new Map<number, (reply: RailReply) => void>();
  const connected = new Promise<MessagePort>(resolve => {
    const receive = (event: MessageEvent) => {
      if (event.source !== window.parent || event.data?.type !== 'apkPreview.service' || !event.ports[0]) { return; }
      window.removeEventListener('message', receive);
      const port = event.ports[0];
      port.onmessage = ({ data }) => pending.get(data?.id)?.(data);
      resolve(port);
    };
    window.addEventListener('message', receive);
  });
  if (version) {
    // This application enables its background-search control only inside its
    // mobile container. Keep the preference inside the opaque document.
    Object.defineProperty(window.navigator, 'userAgent', {
      value: window.navigator.userAgent + ' TicketPlan-HyperOS/' + version
    });
    const preferences = new Map<string, string>();
    Object.defineProperty(window, 'localStorage', { value: {
      getItem: (key: string) => preferences.get(key) ?? null,
      setItem: (key: string, value: string) => preferences.set(key, String(value)),
      removeItem: (key: string) => preferences.delete(key), clear: () => preferences.clear(),
      key: (index: number) => [...preferences.keys()][index] ?? null,
      get length() { return preferences.size; }
    } });
    const background = (phase: string, count = 0) => {
      void connected.then(port => port.postMessage({ type: 'background', phase, count }));
    };
    Object.defineProperty(window, 'TicketPlanAndroid', { value: {
      beginBackgroundSearch: () => background('start'),
      completeBackgroundSearch: (count: number) => background('complete', count),
      failBackgroundSearch: () => background('failed'),
      cancelBackgroundSearch: () => background('cancel')
    } });
  }
  if (guide) {
    window.addEventListener('DOMContentLoaded', () => {
      const link = document.querySelector<HTMLAnchorElement>('.type-help-link');
      if (!link) { return; }
      link.href = '#guide';
      link.addEventListener('click', event => {
        event.preventDefault();
        const help = new DOMParser().parseFromString(guide, 'text/html').querySelector('main');
        if (!help) { return; }
        const dialog = document.createElement('dialog');
        const back = help.querySelector<HTMLAnchorElement>('.prefix-guide-back');
        if (back) {
          back.href = '#plan';
          back.addEventListener('click', click => { click.preventDefault(); dialog.close(); });
        }
        dialog.append(help);
        dialog.addEventListener('close', () => dialog.remove(), { once: true });
        document.body.append(dialog);
        dialog.showModal();
      });
    });
  }
  window.fetch = async (input, init) => {
    if (typeof input !== 'string' || !(input.startsWith('/api/') || input === '/health')) { return direct(input, init); }
    const method = (init?.method ?? 'GET').toUpperCase();
    const localUI = new Headers(init?.headers).get('X-Ticket-Plan') === 'local-ui';
    const path = input.split('#', 1)[0];
    const body = init?.body ?? '';
    if (typeof body !== 'string' || body.length > 65536 || pending.size >= 8) {
      return Response.json({ error: '行程请求超出限制。' }, { status: 400 });
    }
    const id = ++serial;
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => finish({ status: 504, body: JSON.stringify({ error: '行程服务响应超时。' }) }),
        path === '/api/live/sync' ? 610_000 : 80_000);
      function finish(reply?: RailReply) {
        clearTimeout(timer);
        pending.delete(id);
        init?.signal?.removeEventListener('abort', abort);
        if (!reply) { reject(init?.signal?.reason); return; }
        resolve(new Response(reply.body, { status: reply.status, headers: { 'Content-Type': 'application/json; charset=utf-8' } }));
      }
      const abort = () => finish();
      if (init?.signal?.aborted) { abort(); return; }
      init?.signal?.addEventListener('abort', abort, { once: true });
      pending.set(id, finish);
      void connected.then(port => {
        if (pending.has(id)) { port.postMessage({ id, method, path, body, localUI }); }
      });
    });
  };
}
