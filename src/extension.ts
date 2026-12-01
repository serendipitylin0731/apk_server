import * as vscode from 'vscode';
import * as path from 'node:path';
import { ApkCache } from './cache';
import { encodeRgb } from './screenshot';
import { AndroidSession, AppInfo } from './android';
import { RuntimeSetup } from './setup';
import { aborted, CacheEntry, cancelled, isCancelled, message, Mode, Progress, Source } from './types';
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
  private capturing = false;
  private frameRequested = false;
  private interactiveUntil = 0;
  private captureFailures = 0;
  private frameAbort = new AbortController();
  private firstFrame?: Buffer;
  private previousFrame?: Buffer;
  private warmDisplay = false;
  private dimensions = { width: 720, height: 1280 };
  private disposed = false;
  constructor(private readonly context: vscode.ExtensionContext, private readonly output: vscode.OutputChannel, private readonly setup: RuntimeSetup) {}
  bind(panel: vscode.WebviewPanel, source: Source): void {
    this.disposed = false;
    const previous = this.panel; this.panel = panel;
    previous?.dispose(); // one shared emulator, one preview tab
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')] };
    panel.webview.html = webviewHtml(panel.webview, this.context.extensionUri);
    panel.onDidDispose(() => { if (this.panel === panel) { this.panel = undefined; this.dispose(); } });
    panel.onDidChangeViewState(() => { if (panel.visible && this.ready) { this.startFrames(); } else if (this.panel === panel && !panel.visible) { this.pauseFrames(); void this.session?.leaveInput().catch(e => this.output.appendLine(message(e))); } });
    panel.webview.onDidReceiveMessage((data: unknown) => {
      if (this.panel !== panel || !data || typeof data !== 'object' || !('command' in data)) { return; }
      void this.handle(data as Record<string, unknown>).catch(error => {
        if (isCancelled(error) || this.panel !== panel) { return; }
        this.error = message(error); this.output.appendLine(this.error); void this.state();
      });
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
      case 'hover': {
        if (this.ready && !this.busy && this.panel?.visible) {
          this.session?.startDisplayStream(this.dimensions.width, this.dimensions.height, () => this.requestFrame());
        }
        break;
      }
      case 'input': {
        if (this.ready && !this.busy && data.action && typeof data.action === 'object') {
          const session = this.session;
          const action = data.action as Parameters<AndroidSession['input']>[0];
          if (action.type !== 'releaseKeyboard' && action.phase !== 'cancel') {
            session?.startDisplayStream(this.dimensions.width, this.dimensions.height, () => this.requestFrame());
          }
          await session?.input(action, this.dimensions);
          if (session && this.session === session) {
            this.interactiveUntil = performance.now() + 650;
            this.requestFrame();
          }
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
    await this.session?.leaveInput();
    this.source = source; this.root = root; this.cache = new ApkCache(root); this.history = await this.cache.list();
    await this.state();
    if (load) { await this.load(); }
  }
  private async load(force = false, recovery?: AndroidSession): Promise<void> {
    if (!this.source || !this.cache || !this.root) { return; }
    if (recovery && (this.session !== recovery || !recovery.canRecoverDisplay)) { return; }
    if (!vscode.workspace.isTrusted) { throw new Error('请先信任当前工作区，再运行 APK。'); }
    this.busy = true; this.ready = false; this.error = undefined; this.app = undefined; this.pauseFrames();
    const controller = new AbortController(); this.abort = controller;
    let firstFrame: Buffer | undefined;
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
          progress('正在等待 Android 运行环境就绪');
          const runtime = await this.setup.forPreview(controller.signal);
          const config = vscode.workspace.getConfiguration('apkPreview');
          const sessionKey = JSON.stringify([runtime.sdk, runtime.avdHome, runtime.api, runtime.aapt2, config.get('acceleration'), config.get('bootTimeoutSeconds'), config.get('quickBoot')]);
          if (this.session && this.sessionKey !== sessionKey) { await this.session.stop(); this.session = undefined; }
          if (!this.session) {
            const session: AndroidSession = new AndroidSession(runtime, { acceleration: config.get('acceleration', 'auto'), bootTimeoutSeconds: config.get('bootTimeoutSeconds', 900), quickBoot: config.get('quickBoot', true) }, line => this.output.appendLine(line), error => {
              if (this.session !== session) { return; }
              this.ready = false;
              this.error = error.message;
              this.output.appendLine(error.message);
              this.pauseFrames();
              this.abort?.abort(error);
              void this.state();
              this.enqueue(async () => {
                if (this.session === session) { await session.stop(); this.session = undefined; }
              });
            });
            this.session = session;
            this.sessionKey = sessionKey;
          }
          // Both operations start only after an explicit load. The APK can be
          // downloaded or verified while Android boots. Join both on failure
          // before releasing the device or moving on to the next request.
          let caching = true, bootStage = '';
          const cacheTask = this.cache!.get(this.source!, progress, controller.signal, force).finally(() => {
            caching = false;
            if (bootStage && !controller.signal.aborted) { progress(bootStage); }
          });
          const session = this.session;
          const bootProgress: Progress = text => {
            bootStage = text;
            if (!caching) { progress(text); }
          };
          const bootTask = recovery === session
            ? session.recoverDisplay(bootProgress, controller.signal)
            : session.prepareDevice(this.mode, bootProgress, controller.signal);
          const [entry] = await Promise.all([cacheTask, bootTask]).catch(async error => {
            controller.abort(cancelled());
            await Promise.allSettled([cacheTask, bootTask]); throw error;
          });
          const apk = this.cache!.file(entry);
          this.app = await session.start(apk, this.mode, progress, controller.signal, entry.sha256);
          progress('正在获取应用首帧');
          try {
            firstFrame = await session.frame(controller.signal);
          } catch (error) {
            aborted(controller.signal);
            this.output.appendLine(`应用首帧获取失败：${message(error)}`);
            if (!session.canRecoverDisplay) { throw new Error(`无法获取 Android 画面：${message(error)}`); }
            await session.recoverDisplay(progress, controller.signal);
            this.app = await session.start(apk, this.mode, progress, controller.signal, entry.sha256);
            progress('正在获取冷启动后的应用首帧');
            firstFrame = await session.frame(controller.signal);
          }
          this.ready = true;
        } finally { subscription.dispose(); }
      });
    } catch (error) {
      await this.session?.stop(); this.session = undefined; throw error;
    } finally {
      this.busy = false; this.abort = undefined;
      this.history = await this.cache.list(); await this.state();
      if (this.ready) { this.startFrames(firstFrame); }
    }
  }
  private async state(): Promise<void> {
    await this.panel?.webview.postMessage({ type: 'state', source: this.source && { name: this.source.name, display: displaySource(this.source) },
      busy: this.busy, ready: this.ready, error: this.error, app: this.app, mode: this.mode, executionMode: this.session?.executionMode,
      history: this.history.map(entry => ({ id: entry.id, name: entry.source.name, bytes: entry.bytes, lastAccess: entry.lastAccess, current: entry.source.uri === this.source?.uri })) });
  }
  private pauseFrames(): void {
    this.session?.stopDisplayStream();
    this.frameAbort.abort(cancelled()); this.frameAbort = new AbortController();
    this.firstFrame = undefined;
    this.generation++; this.frameRequested = false; this.captureFailures = 0; this.previousFrame = undefined;
    clearTimeout(this.timer); this.timer = undefined;
  }
  private startFrames(frame?: Buffer): void {
    this.pauseFrames(); this.firstFrame = frame; this.warmDisplay = true; this.requestFrame();
  }
  private requestFrame(): void {
    if (this.disposed || !this.ready || this.busy || !this.panel?.visible || !this.session) { return; }
    clearTimeout(this.timer);
    if (this.capturing) { this.frameRequested = true; return; }
    this.capturing = true; this.frameRequested = false;
    void this.capture(this.session, this.panel, this.generation).catch(error => this.output.appendLine(message(error)));
  }
  private async capture(session: AndroidSession, panel: vscode.WebviewPanel, generation: number): Promise<void> {
    try {
      const stream = session.displayStream;
      let png: Buffer;
      if (stream) {
        const frame = stream.take();
        if (!frame) { return; }
        png = stream.format === 'png' ? frame : await encodeRgb(frame, stream.width, stream.height);
      } else {
        png = this.firstFrame ?? await session.frame(this.frameAbort.signal);
        this.firstFrame = undefined;
      }
      if (stream !== session.displayStream) { return; }
      if (this.generation !== generation || this.panel !== panel) { return; }
      this.captureFailures = 0;
      if (this.previousFrame?.equals(png)) { return; }
      if (!stream) { this.dimensions = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }; }
      const bytes = png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength);
      if (await panel.webview.postMessage({ type: 'frame', bytes, ...this.dimensions }) && this.generation === generation) {
        this.previousFrame = png;
        if (this.warmDisplay) {
          this.warmDisplay = false;
          session.warmKeyboard();
          session.startDisplayStream(this.dimensions.width, this.dimensions.height, () => this.requestFrame());
        }
      }
    } catch (error) {
      if (generation !== this.generation || this.disposed) { return; }
      this.output.appendLine(`画面刷新失败：${message(error)}`);
      if (++this.captureFailures >= (session.canRecoverDisplay ? 2 : 3)) {
        this.ready = false;
        this.enqueue(async () => {
          if (this.session !== session || this.panel !== panel || this.generation !== generation) { return; }
          if (session.canRecoverDisplay) { await this.load(false, session); return; }
          this.error = `无法获取 Android 画面：${message(error)}`;
          await session.stop(); this.session = undefined;
          await this.state();
        });
      }
    } finally {
      this.capturing = false;
      if (this.ready && !this.busy && this.panel?.visible && (this.generation === generation || this.frameRequested)) {
        const idle = vscode.workspace.getConfiguration('apkPreview').get('frameIntervalMs', 500);
        const wait = this.frameRequested ? 0 : performance.now() < this.interactiveUntil ? Math.min(idle, 50) : idle;
        this.timer = setTimeout(() => this.requestFrame(), wait);
      }
    }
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
  const setup = new RuntimeSetup(context, output);
  preview = new Preview(context, output, setup);
  context.subscriptions.push(output, preview, setup,
    vscode.commands.registerCommand('apkPreview.prepareRuntime', () => setup.start(true)),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('apkPreview.runtimeDirectory') || event.affectsConfiguration('apkPreview.androidApi')) { setup.reconfigure(); }
    }), vscode.window.registerCustomEditorProvider(viewType, {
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
  void setup.start();
}
export function deactivate(): Promise<void> | undefined { return preview?.shutdown(); }
