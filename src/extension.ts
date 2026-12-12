import * as vscode from 'vscode';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ApkCache } from './cache';
import type { LocalApk, LocalState } from './local-apk';
import { aborted, CacheEntry, cancelled, isCancelled, message, Mode, Progress, Source } from './types';
import { webviewHtml } from './webview';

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

interface PageDocument { state: LocalState; page: string }
interface LoadedApk {
  sha256: string;
  apk: LocalApk;
  // Cache only the passive first page. An interactive page is always rebuilt
  // after explicit consent and a different Webview has its own CSP nonce.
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
  private queue = Promise.resolve();
  private idleCleanup?: NodeJS.Timeout;
  private generation = 0;

  constructor(private readonly context: vscode.ExtensionContext, private readonly output: vscode.OutputChannel) {}

  bind(panel: vscode.WebviewPanel, source: Source): void {
    clearTimeout(this.idleCleanup);
    this.generation++;
    this.abort?.abort(cancelled());
    const previous = this.panel;
    this.panel = panel;
    if (previous !== panel) { previous?.dispose(); }
    this.rendered = undefined; this.error = undefined;
    this.nonce = randomBytes(24).toString('base64');
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')] };
    panel.webview.html = webviewHtml(panel.webview, this.context.extensionUri, this.nonce);
    panel.onDidDispose(() => {
      if (this.panel !== panel) { return; }
      this.generation++; this.abort?.abort(cancelled()); this.panel = undefined; this.rendered = undefined;
      if (this.loaded) { this.loaded.home = undefined; }
      // A quick close/reopen can reuse the archive, but a closed editor should
      // not retain parsed data for the rest of the VS Code session.
      this.idleCleanup = setTimeout(() => this.dispose(), 30_000);
      this.idleCleanup.unref();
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
      case 'localPage':
      case 'localScripts': {
        const local = this.loaded;
        const previous = this.rendered?.state;
        if (this.busy || !local || !previous) { return; }
        const id = data.command === 'localPage' ? data.id : previous.selected;
        if (typeof id !== 'string' || !previous.pages.some(page => page.id === id)) { return; }
        const enabled = data.command === 'localScripts' ? data.enabled === true : previous.scripts;
        this.enqueue(async () => {
          if (this.loaded !== local || !this.rendered) { return; }
          this.rendered = this.render(local, id, enabled); this.error = undefined;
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
    this.rendered = undefined; this.error = undefined; this.source = source;
    const root = workspaceRoot(source);
    if (this.root !== root || !this.cache) {
      this.root = root; this.cache = new ApkCache(root); this.loaded = undefined;
    }
    this.history = await this.cache.list();
    await this.state();
    if (load) { await this.load(false); }
  }

  private render(local: LoadedApk, id: string, scripts: boolean): PageDocument {
    if (!scripts && id === local.apk.initial && local.home?.nonce === this.nonce) { return local.home.document; }
    const document = local.apk.render(id, scripts, this.nonce);
    if (!scripts && id === local.apk.initial) { local.home = { nonce: this.nonce, document }; }
    return document;
  }

  private async load(force: boolean): Promise<void> {
    const source = this.source, cache = this.cache, panel = this.panel;
    if (!source || !cache || !panel) { return; }
    if (!vscode.workspace.isTrusted) { throw new Error('请先信任当前工作区，再加载 APK 预览。'); }
    const controller = new AbortController(); this.abort = controller;
    this.rendered = undefined; this.busy = true; this.error = undefined;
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
          const entry = await cache.get(source, progress, controller.signal, force);
          aborted(controller.signal);
          if (!this.loaded || this.loaded.sha256 !== entry.sha256) {
            this.loaded = undefined;
            const { openLocalApk } = await import('./local-apk');
            const apk = await openLocalApk(cache.file(entry), entry.source.name, progress, controller.signal);
            aborted(controller.signal);
            this.loaded = { sha256: entry.sha256, apk };
          }
          this.rendered = this.render(this.loaded, this.loaded.apk.initial, false);
        } finally { subscription.dispose(); }
      });
    } finally {
      this.busy = false; this.abort = undefined;
      if (this.panel === panel) {
        this.history = await cache.list();
        await this.state(); await this.document();
      }
    }
  }

  private async state(): Promise<void> {
    await this.panel?.webview.postMessage({ type: 'state', engine: 'local', mode: this.mode, local: this.rendered?.state,
      busy: this.busy, ready: !!this.rendered, error: this.error,
      source: this.source && { name: this.source.name, display: displaySource(this.source) },
      history: this.history.map(entry => ({ id: entry.id, name: entry.source.name, bytes: entry.bytes, lastAccess: entry.lastAccess, current: entry.source.uri === this.source?.uri })) });
  }

  private async document(): Promise<void> {
    if (this.rendered) { await this.panel?.webview.postMessage({ type: 'localDocument', page: this.rendered.page, scripts: this.rendered.state.scripts }); }
  }

  dispose(): void {
    clearTimeout(this.idleCleanup);
    this.generation++; this.abort?.abort(cancelled()); this.panel = undefined;
    this.rendered = undefined; this.loaded = undefined; this.cache = undefined; this.root = undefined;
  }
  shutdown(): Promise<void> { this.dispose(); return this.queue; }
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
