import * as vscode from 'vscode';
import * as path from 'node:path';
import { ApkCache } from './cache';
import { AndroidSession, AppInfo } from './android';
import { defaultRuntimeRoot, Provisioner } from './provision';
import { Archive } from './repository';
import { hash } from './io';
import { CacheEntry, cancelled, isCancelled, message, Mode, Progress, Source } from './types';
import { webviewHtml } from './webview';

const viewType = 'apkPreview.editor';
function fromUri(uri: vscode.Uri): Source {
  if (uri.scheme !== 'file') { throw new Error('请选择本机或远程工作区中的 APK 文件，网络安装包请使用 URL 下载入口。'); }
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
  if (root && root.uri.scheme === 'file') { return root.uri.fsPath; }
  if (source.localPath) { return path.dirname(source.localPath); }
  throw new Error('请先在 VS Code 中打开一个本地文件夹，用于存储 .apk_server APK 缓存。');
}

class Preview implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private source?: Source;
  private root?: string;
  private cache?: ApkCache;
  private history: CacheEntry[] = [];
  private session?: AndroidSession;
  private sessionKey?: string;
  private abort?: AbortController;
  private queue = Promise.resolve();
  private busy = false;
  private ready = false;
  private error?: string;
  private app?: AppInfo;
  private mode: Mode = 'phone';
  private generation = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private dimensions = { width: 720, height: 1280 };
  private disposed = false;
  constructor(private readonly context: vscode.ExtensionContext, private readonly output: vscode.OutputChannel) {}
  bind(panel: vscode.WebviewPanel, source: Source): void {
    this.disposed = false;
    const previous = this.panel; this.panel = panel;
    previous?.dispose(); // one shared emulator, one preview tab
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')] };
    panel.webview.html = webviewHtml(panel.webview, this.context.extensionUri);
    panel.onDidDispose(() => { if (this.panel === panel) { this.panel = undefined; this.dispose(); } });
    panel.onDidChangeViewState(() => { if (panel.visible && this.ready) { this.startFrames(); } else if (!panel.visible) { this.pauseFrames(); } });
    panel.webview.onDidReceiveMessage((data: unknown) => {
      if (!data || typeof data !== 'object' || !('command' in data)) { return; }
      void this.handle(data as Record<string, unknown>).catch(error => { this.error = message(error); this.output.appendLine(this.error); void this.state(); });
    });
    this.abort?.abort(cancelled());
    this.enqueue(() => this.select(source, false));
  }
  private async handle(data: Record<string, unknown>): Promise<void> {
    switch (data.command) {
      case 'ready': await this.state(); break;
      case 'cancel': this.abort?.abort(cancelled()); break;
      case 'logs': this.output.show(true); break;
      case 'load': if (!this.busy) { this.enqueue(() => this.load()); } break;
      case 'reload': if (!this.busy) { this.enqueue(() => this.load(true)); } break;
      case 'choose': {
        const files = await vscode.window.showOpenDialog({ filters: { Android: ['apk'] }, canSelectMany: false, openLabel: '加载 APK' });
        if (files?.[0]) { this.abort?.abort(cancelled()); this.enqueue(() => this.select(fromUri(files[0]), true)); } break;
      }
      case 'url': {
        const source = await askUrl();
        if (source) { this.abort?.abort(cancelled()); this.enqueue(() => this.select(source, true)); } break;
      }
      case 'recent': {
        const item = this.history.find(entry => entry.id === data.id);
        if (item && !this.busy) { this.enqueue(() => this.select(item.source, true)); } break;
      }
      case 'mode': {
        if ((data.mode !== 'phone' && data.mode !== 'tablet') || this.busy) { return; }
        const mode = data.mode;
        this.enqueue(async () => {
          if (mode === this.mode) { return; }
          this.pauseFrames(); this.busy = true; this.abort = new AbortController(); await this.state();
          try { if (this.ready) { await this.session?.setMode(mode, this.abort.signal); } this.mode = mode; }
          finally { this.busy = false; this.abort = undefined; await this.state(); if (this.ready) { this.startFrames(); } }
        }); break;
      }
      case 'input': {
        if (this.ready && !this.busy && data.action && typeof data.action === 'object') {
          await this.session?.input(data.action as Parameters<AndroidSession['input']>[0], this.dimensions);
        } break;
      }
    }
  }
  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(async () => {
      if (this.disposed) { return; }
      try { await task(); }
      catch (error) { this.error = isCancelled(error) ? undefined : message(error); if (this.error) { this.output.appendLine(this.error); } await this.state(); }
    });
  }
  private async select(source: Source, load: boolean): Promise<void> {
    this.pauseFrames(); this.ready = false; this.app = undefined; this.error = undefined;
    const root = workspaceRoot(source);
    if (this.root !== root) { await this.session?.stop(); this.session = undefined; }
    this.source = source; this.root = root; this.cache = new ApkCache(root); this.history = await this.cache.list();
    await this.state();
    if (load) { await this.load(); }
  }
  private async load(force = false): Promise<void> {
    if (!this.source || !this.cache || !this.root) { return; }
    if (!vscode.workspace.isTrusted) { throw new Error('请先信任当前工作区，再运行 APK。'); }
    this.busy = true; this.ready = false; this.error = undefined; this.app = undefined; this.pauseFrames();
    const controller = new AbortController(); this.abort = controller;
    await this.state();
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'APK Preview', cancellable: true }, async (reporter, token) => {
        const subscription = token.onCancellationRequested(() => controller.abort(cancelled()));
        if (token.isCancellationRequested) { controller.abort(cancelled()); }
        let stage = ''; let percent = 0;
        const progress: Progress = (text, transfer) => {
          void this.panel?.webview.postMessage({ type: 'progress', message: text, transfer });
          if (stage !== text) { stage = text; percent = 0; }
          const next = transfer?.total ? transfer.received / transfer.total * 100 : percent;
          reporter.report({ message: text, increment: Math.max(0, next - percent) }); percent = next;
        };
        try {
          const entry = await this.cache!.get(this.source!, progress, controller.signal, force);
          this.history = await this.cache!.list(); await this.state();
          const config = vscode.workspace.getConfiguration('apkPreview');
          const configured = config.get<string>('runtimeDirectory', '').trim();
          if (configured && !path.isAbsolute(configured)) { throw new Error('运行环境目录必须使用绝对路径。'); }
          const savedRoot = this.context.globalState.get<string>('runtime-directory');
          const runtimeRoot = configured || savedRoot || await defaultRuntimeRoot(this.context.globalStorageUri.fsPath);
          if (!configured && !savedRoot) { await this.context.globalState.update('runtime-directory', runtimeRoot); }
          const runtime = await new Provisioner(this.root!, (packages, total) => this.consent(packages, total, runtimeRoot), runtimeRoot).ensure(config.get<number>('androidApi', 35), progress, controller.signal);
          const sessionKey = `${runtime.sdk}:${config.get('acceleration')}:${config.get('bootTimeoutSeconds')}:${config.get('quickBoot')}`;
          if (this.session && this.sessionKey !== sessionKey) { await this.session.stop(); this.session = undefined; }
          if (!this.session) {
            this.session = new AndroidSession(runtime, { acceleration: config.get('acceleration', 'auto'), bootTimeoutSeconds: config.get('bootTimeoutSeconds', 900), quickBoot: config.get('quickBoot', true) }, line => this.output.appendLine(line));
            this.sessionKey = sessionKey;
          }
          this.app = await this.session.start(this.cache!.file(entry), this.mode, progress, controller.signal, entry.sha256);
          this.ready = true;
        } finally { subscription.dispose(); }
      });
    } catch (error) {
      await this.session?.stop(); this.session = undefined; throw error;
    } finally {
      this.busy = false; this.abort = undefined;
      this.history = await this.cache.list(); await this.state();
      if (this.ready) { this.startFrames(); }
    }
  }
  private async consent(packages: Archive[], total: number, directory: string): Promise<boolean> {
    const licenses = [...new Set(packages.map(pkg => pkg.license))];
    const key = `license-${hash(licenses.join('\n'))}`;
    if (this.context.globalState.get<boolean>(key)) { return true; }
    const detail = `将从 Google 官方仓库下载约 ${(total / 1024 ** 3).toFixed(2)} GiB 的运行环境，只需准备一次，后续工作区共同复用。需要至少 10 GiB 可用空间。\n\n保存位置：${directory}\n\n包含：${packages.map(pkg => pkg.name).join('、')}。\n\n首次使用需阅读并同意 Android SDK 和系统镜像许可。`;
    while (true) {
      const result = await vscode.window.showInformationMessage('下载 Android 运行环境', { modal: true, detail }, '阅读许可全文', '同意许可并下载');
      if (result === '同意许可并下载') { await this.context.globalState.update(key, true); return true; }
      if (result !== '阅读许可全文') { return false; }
      const document = await vscode.workspace.openTextDocument({ content: licenses.join('\n\n──────────\n\n'), language: 'plaintext' });
      await vscode.window.showTextDocument(document, { preview: true, viewColumn: vscode.ViewColumn.Beside });
      const accepted = await vscode.window.showInformationMessage('请阅读打开的 Android 许可全文，阅读完成后可同意并下载运行环境。', '同意许可并下载', '取消');
      if (accepted === '同意许可并下载') { await this.context.globalState.update(key, true); return true; }
      return false;
    }
  }
  private async state(): Promise<void> {
    await this.panel?.webview.postMessage({ type: 'state', source: this.source && { name: this.source.name, display: displaySource(this.source) },
      busy: this.busy, ready: this.ready, error: this.error, app: this.app, mode: this.mode, executionMode: this.session?.executionMode,
      history: this.history.map(entry => ({ id: entry.id, name: entry.source.name, bytes: entry.bytes, lastAccess: entry.lastAccess, current: entry.source.uri === this.source?.uri })) });
  }
  private pauseFrames(): void { this.generation++; clearTimeout(this.timer); this.timer = undefined; }
  private startFrames(): void {
    this.pauseFrames(); const generation = this.generation; let failures = 0;
    const tick = async () => {
      if (!this.ready || !this.panel?.visible || !this.session || generation !== this.generation) { return; }
      try {
        const png = await this.session.frame();
        if (generation !== this.generation) { return; }
        this.dimensions = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
        await this.panel.webview.postMessage({ type: 'frame', png: png.toString('base64') }); failures = 0;
      } catch (error) {
        if (generation !== this.generation || this.disposed) { return; }
        this.output.appendLine(`画面刷新失败：${message(error)}`);
        if (++failures >= 3) { this.ready = false; this.error = '无法获取 Android 画面，请查看日志后重新加载。'; await this.session?.stop(); this.session = undefined; await this.state(); return; }
      }
      if (generation === this.generation) { this.timer = setTimeout(() => { void tick(); }, vscode.workspace.getConfiguration('apkPreview').get('frameIntervalMs', 500)); }
    };
    void tick();
  }
  dispose(): void {
    void this.shutdown();
  }
  shutdown(): Promise<void> {
    this.disposed = true; this.pauseFrames(); this.abort?.abort(cancelled());
    // Wait for install/boot cancellation before terminating the owned emulator.
    this.queue = this.queue.then(async () => { await this.session?.stop(); this.session = undefined; });
    return this.queue;
  }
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
      const panel = vscode.window.createWebviewPanel(viewType, 'APK 安装预览', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
      preview!.bind(panel, source);
    } catch (error) { await vscode.window.showErrorMessage(message(error)); }
  }), vscode.commands.registerCommand('apkPreview.logs', () => output.show(true)));
}
export function deactivate(): Promise<void> | undefined { return preview?.shutdown(); }
