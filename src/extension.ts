import * as vscode from 'vscode';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ApkCache } from './cache';
import { monitorMemory, requireMemory } from './memory';
import type { LocalApk, PageDocument } from './local-apk';
import { aborted, CacheEntry, cancelled, isCancelled, message, Mode, Progress, Source } from './types';
import { webviewHtml } from './webview';
import type { CanvasBridge } from './canvas-bridge';
import type { ApiBridge } from './apk-service';
import type { RailBridge } from './rail-bridge';

const viewType = 'apkPreview.editor';
function fromUri(uri: vscode.Uri): Source {
  if (uri.scheme !== 'file' && uri.scheme !== 'vscode-remote') { throw new Error('请选择本机或远程工作区中的 APK 文件，网络安装包请使用 URL 下载入口。'); }
  if (!/\.apk$/i.test(uri.path)) { throw new Error('请选择 .apk 文件。'); }
  return { uri: uri.toString(), localPath: uri.fsPath, name: path.basename(uri.fsPath) };
}
function fromUrl(value: string): Source {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) { throw new Error('请输入 HTTP / HTTPS 地址，不要包含用户名和密码。'); }
  const name = decodeURIComponent(url.pathname.split('/').pop() || 'download.apk');
  url.hash = '';
  return { uri: url.href, name: /\.apk$/i.test(name) ? name : `${name}.apk` };
}
function displaySource(source: Source): string {
  if (source.localPath) { return source.localPath; }
  const url = new URL(source.uri); return url.origin + url.pathname; // signed query parameters stay out of the UI and logs
}
function workspaceRoot(source: Source): string {
  const uri = source.localPath ? vscode.Uri.file(source.localPath) : undefined;
  const root = (uri && vscode.workspace.getWorkspaceFolder(uri)) ?? vscode.workspace.workspaceFolders?.[0];
  if (root && ['file', 'vscode-remote'].includes(root.uri.scheme)) { return root.uri.fsPath; }
  if (source.localPath) { return path.dirname(source.localPath); }
  throw new Error('请先在 VS Code 中打开一个本地文件夹，用于存储 .apk_server APK 缓存。');
}

interface LoadedApk {
  id: string;
  sha256: string;
  apk: LocalApk;
  // Only reuse the generated HTML in the Webview that owns its CSP nonce.
  home?: { nonce: string; document: PageDocument };
}

class Preview implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private source?: Source;
  private root?: string;
  private cache?: ApkCache;
  private history: CacheEntry[] = [];
  private loaded?: LoadedApk;
  private rendered?: PageDocument;
  private nonce = '';
  private mode: Mode = 'phone';
  private busy = false;
  private error?: string;
  private abort?: AbortController;
  private service?: { id: number; bridge: RailBridge | ApiBridge | CanvasBridge; searching: boolean; failureLogged?: boolean };
  private serviceSequence = 0;
  private lastNotification = 0;
  private serviceCleanup = Promise.resolve();
  private queue = Promise.resolve();
  private idleCleanup?: NodeJS.Timeout;
  private unwatch?: () => void;
  private generation = 0;

  constructor(private readonly context: vscode.ExtensionContext, private readonly output: vscode.OutputChannel) {}

  private stopService(): void {
    this.serviceSequence++;
    if (this.service) {
      this.serviceCleanup = this.service.bridge.close();
      this.service = undefined;
    }
  }

  private clearDocument(): void {
    this.unwatch?.();
    this.unwatch = undefined;
    this.stopService();
    this.rendered = undefined;
  }

  private watchMemory(): void {
    this.unwatch = monitorMemory(reason => {
      this.abort?.abort(new Error(reason));
      this.clearDocument();
      this.loaded = undefined;
      void this.report(new Error(reason));
    }, bytes => {
      if (this.rendered?.canvas && this.service) {
        void this.panel?.webview.postMessage({ type: 'canvasMemory', serviceId: this.service.id, bytes });
      }
    });
  }

  bind(panel: vscode.WebviewPanel, source: Source): void {
    clearTimeout(this.idleCleanup);
    this.generation++;
    this.abort?.abort(cancelled());
    this.clearDocument();
    const previous = this.panel;
    this.panel = panel;
    if (previous !== panel) { previous?.dispose(); }
    this.error = undefined;
    this.nonce = randomBytes(24).toString('base64');
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')] };
    panel.webview.html = webviewHtml(panel.webview, this.context.extensionUri, this.nonce);
    panel.onDidDispose(() => {
      if (this.panel !== panel) { return; }
      this.clearDocument();
      this.generation++; this.abort?.abort(cancelled()); this.panel = undefined;
      if (this.loaded) { this.loaded.home = undefined; }
      // A quick close/reopen can reuse the archive, but a closed editor should
      // not retain parsed data for the rest of the VS Code session.
      this.idleCleanup = setTimeout(() => this.dispose(), 30_000);
      this.idleCleanup.unref();
    });
    panel.onDidChangeViewState(() => {
      if (this.panel === panel && this.rendered?.canvas && this.service) {
        void panel.webview.postMessage({ type: 'canvasVisibility', serviceId: this.service.id, visible: panel.visible });
      }
    });
    panel.webview.onDidReceiveMessage((data: unknown) => {
      if (this.panel !== panel || !data || typeof data !== 'object' || !('command' in data)) { return; }
      void this.handle(data as Record<string, unknown>).catch(error => this.report(error));
    });
    this.enqueue(() => this.select(source, false));
  }

  private async handle(data: Record<string, unknown>): Promise<void> {
    switch (data.command) {
      case 'ready': await this.state(); await this.document(); break;
      case 'canvasFailure': {
        const service = this.service;
        if (!service || service.id !== data.serviceId || !this.rendered?.canvas || service.failureLogged) return;
        // Do not copy arbitrary exception text, resource names or arguments
        // from the APK into the VS Code output channel.
        const op = typeof data.operation === 'string' && /^[\w$]{1,60}\.(?:[\w$-]{1,80}|<init>)$/.test(data.operation)
          ? data.operation : '';
        const kind = typeof data.exception === 'string' && /^[\w$]{1,64}$/.test(data.exception) ? data.exception : '';
        service.failureLogged = true;
        this.output.appendLine([data.ready === true ? '交互预览停止' : '首屏加载失败', op, kind].filter(Boolean).join(' · '));
        break;
      }
      case 'backgroundSearch': {
        const service = this.service;
        if (!service || data.serviceId !== service.id || !vscode.workspace.isTrusted) { return; }
        if (data.phase === 'start') { service.searching = true; return; }
        if (!service.searching) { return; }
        service.searching = false;
        if (this.panel?.visible !== false || Date.now() - this.lastNotification < 5000) { return; }
        if (data.phase === 'complete' && typeof data.count === 'number' && Number.isSafeInteger(data.count) &&
            data.count >= 0 && data.count <= 1000) {
          void vscode.window.showInformationMessage(`轨迹已完成后台规划，共找到 ${data.count} 条方案。`);
        } else if (data.phase === 'failed') {
          void vscode.window.showWarningMessage('轨迹后台规划失败，请返回 APK 预览查看详情。');
        } else { return; }
        this.lastNotification = Date.now();
        break;
      }
      case 'serviceRequest': {
        const service = this.service;
        const { id } = data;
        if (!service || data.serviceId !== service.id || !vscode.workspace.isTrusted ||
            typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) { return; }
        const reply = await service.bridge.request(data);
        if (this.service !== service) { return; }
        if (reply.notice && reply.status >= 400) { this.output.appendLine(reply.notice); }
        await this.panel?.webview.postMessage({ type: 'serviceReply', serviceId: service.id, id, ...reply });
        break;
      }
      case 'cancel': this.abort?.abort(cancelled()); break;
      case 'logs': this.output.show(true); break;
      case 'load':
      case 'reload':
        if (!this.busy) { this.enqueue(() => this.load(data.command === 'reload')); }
        break;
      case 'choose':
      case 'url': {
        const panel = this.panel;
        let source: Source | undefined;
        if (data.command === 'url') { source = await askUrl(); }
        else {
          const files = await vscode.window.showOpenDialog({ filters: { Android: ['apk'] }, canSelectMany: false, openLabel: '加载 APK' });
          if (files?.[0]) { source = fromUri(files[0]); }
        }
        if (source && this.panel === panel) { this.abort?.abort(cancelled()); const next = source; this.enqueue(() => this.select(next, true)); }
        break;
      }
      case 'recent': {
        const item = this.history.find(entry => entry.id === data.id);
        if (item && !this.busy) { this.enqueue(() => this.select(item.source, true)); }
        break;
      }
      case 'mode':
        if (data.mode === 'phone' || data.mode === 'tablet') { this.mode = data.mode; await this.state(); }
        break;
      case 'localPage': {
        const panel = this.panel, local = this.loaded;
        const previous = this.rendered?.state;
        if (this.busy || !local || !previous) { return; }
        const id = data.id;
        if (typeof id !== 'string' || !previous.pages.some(page => page.id === id)) { return; }
        this.enqueue(async () => {
          if (this.loaded !== local || !this.rendered) { return; }
          await requireMemory();
          if (this.loaded !== local || !this.rendered || this.panel !== panel) return;
          const name = previous.pages.find(page => page.id === id)?.deferred;
          const next = name ? await local.apk.activity(name, this.nonce) : await this.render(local, id);
          if (this.loaded !== local || !this.rendered || this.panel !== panel) return;
          this.rendered = next; this.error = undefined;
          await this.state(); await this.document();
        });
        break;
      }
    }
  }

  private async report(error: unknown): Promise<void> {
    this.error = isCancelled(error) ? undefined : message(error);
    if (this.error) { this.output.appendLine(this.error); }
    await this.state();
  }

  private enqueue(task: () => Promise<void>): void {
    const generation = this.generation;
    this.queue = this.queue.then(async () => {
      if (this.generation !== generation || !this.panel) { return; }
      try { await task(); }
      catch (error) { if (this.generation === generation) { await this.report(error); } }
    });
  }

  private async select(source: Source, load: boolean): Promise<void> {
    this.clearDocument();
    this.error = undefined; this.source = source;
    const root = workspaceRoot(source);
    if (this.root !== root || !this.cache) {
      this.root = root; this.cache = new ApkCache(root); this.loaded = undefined;
    }
    this.history = await this.cache.list();
    await this.state();
    if (load) { await this.load(false); }
  }

  private async render(local: LoadedApk, id: string, signal?: AbortSignal): Promise<PageDocument> {
    if (id === local.apk.initial && local.home?.nonce === this.nonce) { return local.home.document; }
    const nonce = this.nonce;
    const document = await local.apk.display(id, nonce, signal);
    aborted(signal);
    if (id === local.apk.initial) { local.home = { nonce, document }; }
    return document;
  }

  private async load(force: boolean): Promise<void> {
    const source = this.source, cache = this.cache, panel = this.panel;
    if (!source || !cache || !panel) { return; }
    if (!vscode.workspace.isTrusted) { throw new Error('请先信任当前工作区，再加载 APK 预览。'); }
    this.clearDocument();
    const controller = new AbortController(); this.abort = controller;
    this.busy = true; this.error = undefined;
    await this.state();
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'APK Preview', cancellable: true }, async (reporter, token) => {
        const subscription = token.onCancellationRequested(() => controller.abort(cancelled()));
        if (token.isCancellationRequested) { controller.abort(cancelled()); }
        let stage = '', percent = 0;
        const progress: Progress = (text, transfer) => {
          if (controller.signal.aborted) { return; }
          void panel.webview.postMessage({ type: 'progress', message: text, transfer });
          if (stage !== text) { stage = text; percent = 0; }
          const next = transfer?.total ? transfer.received / transfer.total * 100 : percent;
          reporter.report({ message: text, increment: Math.max(0, next - percent) }); percent = next;
        };
        try {
          await this.serviceCleanup;
          aborted(controller.signal);
          await requireMemory();
          aborted(controller.signal);
          this.watchMemory();
          const entry = await cache.get(source, progress, controller.signal, force);
          aborted(controller.signal);
          await requireMemory();
          aborted(controller.signal);
          if (!this.loaded || this.loaded.sha256 !== entry.sha256) {
            this.loaded = undefined;
            const { openLocalApk } = await import('./local-apk');
            const apk = await openLocalApk(cache.file(entry), entry.source.name, progress, controller.signal);
            aborted(controller.signal);
            this.loaded = { id: entry.id, sha256: entry.sha256, apk };
          } else {
            this.loaded.id = entry.id;
          }
          const page = await this.render(this.loaded, this.loaded.apk.initial, controller.signal);
          await requireMemory(page.page.length * 4);
          aborted(controller.signal);
          this.rendered = page;
        } finally { subscription.dispose(); }
      });
    } finally {
      this.busy = false; this.abort = undefined;
      if (!this.rendered) { this.clearDocument(); this.loaded = undefined; }
      if (this.panel === panel) {
        this.history = await cache.list();
        await this.state(); await this.document(force);
      }
    }
  }

  private async state(): Promise<void> {
    await this.panel?.webview.postMessage({ type: 'state', engine: 'local', mode: this.mode, local: this.rendered?.state,
      busy: this.busy, ready: !!this.rendered, error: this.error,
      source: this.source && { name: this.source.name, display: displaySource(this.source) },
      history: this.history.map(entry => ({ id: entry.id, name: entry.source.name, bytes: entry.bytes, lastAccess: entry.lastAccess, current: entry.source.uri === this.source?.uri })) });
  }

  private async document(refresh = false): Promise<void> {
    const { panel, rendered, root } = this;
    if (!panel || !rendered || !root) { return; }
    this.stopService();
    const generation = this.serviceSequence;
    if (rendered.canvas && this.loaded && vscode.workspace.isTrusted) {
      const { id, sha256, apk } = this.loaded;
      const { CanvasBridge } = await import('./canvas-bridge');
      await this.serviceCleanup;
      if (this.serviceSequence !== generation || this.panel !== panel || this.rendered !== rendered) { return; }
      this.service = { id: generation, bridge: new CanvasBridge(rendered.canvas, root, id, sha256,
        (name, signal) => apk.activity(name, this.nonce, signal)), searching: false };
    } else if (rendered.api && vscode.workspace.isTrusted) {
      const { ApiBridge } = await import('./apk-service');
      await this.serviceCleanup;
      if (this.serviceSequence !== generation || this.panel !== panel || this.rendered !== rendered) return;
      const runtime = path.join(this.context.extensionUri.fsPath, 'dist', 'python');
      this.service = { id: generation, bridge: new ApiBridge(rendered.api, runtime, root), searching: false };
    } else if (rendered.rail && vscode.workspace.isTrusted) {
      const { RailBridge } = await import('./rail-bridge');
      await this.serviceCleanup;
      if (this.serviceSequence !== generation || this.panel !== panel || this.rendered !== rendered) { return; }
      const runtime = path.join(this.context.extensionUri.fsPath, 'dist', 'python');
      this.service = { id: generation, bridge: new RailBridge(rendered.rail, runtime, root, refresh), searching: false };
    }
    const sent = await panel.webview.postMessage({ type: 'localDocument', page: rendered.page,
      scripts: rendered.state.kind === 'web' || !!rendered.canvas, canvas: !!rendered.canvas, rail: !!rendered.rail, visible: panel.visible, serviceId: this.service?.id });
    if (!sent && this.serviceSequence === generation) { this.stopService(); }
  }

  dispose(): void {
    clearTimeout(this.idleCleanup);
    this.clearDocument();
    this.generation++; this.abort?.abort(cancelled()); this.panel = undefined;
    this.loaded = undefined; this.cache = undefined; this.root = undefined;
  }
  async shutdown(): Promise<void> { this.dispose(); await this.queue; await this.serviceCleanup; }
}

async function askUrl(): Promise<Source | undefined> {
  const input = await vscode.window.showInputBox({ prompt: '输入可直接下载 APK 的 HTTP / HTTPS 链接', placeHolder: 'https://example.com/app.apk', ignoreFocusOut: true,
    validateInput: value => { try { fromUrl(value); return undefined; } catch { return '请输入有效的 HTTP / HTTPS 下载地址。'; } } });
  return input ? fromUrl(input.trim()) : undefined;
}
let preview: Preview | undefined;
export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('APK Preview');
  preview = new Preview(context, output);
  context.subscriptions.push(output, preview, vscode.window.registerCustomEditorProvider(viewType, {
    openCustomDocument: async uri => ({ uri, dispose() {} }),
    resolveCustomEditor: async (document, panel) => { preview!.bind(panel, fromUri(document.uri)); }
  }, { supportsMultipleEditorsPerDocument: false, webviewOptions: { retainContextWhenHidden: true } }),
  vscode.commands.registerCommand('apkPreview.open', async (uri?: vscode.Uri) => {
    const selected = uri ?? (await vscode.window.showOpenDialog({ filters: { Android: ['apk'] }, canSelectMany: false }))?.[0];
    if (selected) { await vscode.commands.executeCommand('vscode.openWith', selected, viewType); }
  }),
  vscode.commands.registerCommand('apkPreview.openUrl', async () => {
    try {
      const source = await askUrl(); if (!source) { return; }
      workspaceRoot(source);
      const panel = vscode.window.createWebviewPanel(viewType, 'APK 本地预览', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
      preview!.bind(panel, source);
    } catch (error) { await vscode.window.showErrorMessage(message(error)); }
  }), vscode.commands.registerCommand('apkPreview.logs', () => output.show(true)));
}
export function deactivate(): Promise<void> | undefined { return preview?.shutdown(); }
