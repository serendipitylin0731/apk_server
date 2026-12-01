import * as vscode from 'vscode';
import * as path from 'node:path';
import { delay, hash } from './io';
import { defaultRuntimeRoot, Provisioner, RuntimePaths } from './provision';
import { Archive } from './repository';
import { componentNames, systemSdkRoots } from './sdk';
import { aborted, cancelled, isCancelled, message, Progress } from './types';

async function waitForFocusedWindow(signal: AbortSignal): Promise<void> {
  aborted(signal);
  if (vscode.window.state.focused) { return; }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => { subscription.dispose(); reject(signal.reason); };
    const subscription = vscode.window.onDidChangeWindowState(state => {
      if (state.focused) { signal.removeEventListener('abort', onAbort); subscription.dispose(); resolve(); }
    });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class RuntimeSetup implements vscode.Disposable {
  private pending?: Promise<void>;
  private controller?: AbortController;
  private runtime?: RuntimePaths;
  private failure?: string;
  constructor(private readonly context: vscode.ExtensionContext, private readonly output: vscode.OutputChannel) {}

  start(manual = false): Promise<void> {
    if (this.pending) { return this.pending; }
    const controller = new AbortController();
    this.controller = controller;
    this.runtime = undefined;
    this.failure = undefined;
    const task = this.prepare(controller, manual).then(runtime => {
      aborted(controller.signal);
      this.runtime = runtime;
    }).catch(error => {
      if (this.controller !== controller) { return; }
      this.failure = isCancelled(error) ? 'Android 运行环境准备已取消。' : message(error);
      this.output.appendLine(this.failure);
      if (!isCancelled(error)) {
        void vscode.window.showErrorMessage(this.failure, '重试').then(action => { if (action === '重试' && this.controller === controller) { void this.start(true); } });
      }
    }).finally(() => { if (this.controller === controller) { this.pending = undefined; } });
    this.pending = task;
    return task;
  }
  reconfigure(): void { this.dispose(); void this.start(); }
  dispose(): void {
    this.controller?.abort(cancelled());
    this.controller = undefined; this.pending = undefined; this.runtime = undefined;
  }
  async forPreview(signal: AbortSignal): Promise<RuntimePaths> {
    aborted(signal);
    while (this.pending) {
      const task = this.pending;
      await new Promise<void>((resolve, reject) => {
        const stop = () => reject(signal.reason);
        signal.addEventListener('abort', stop, { once: true });
        void task.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
      });
      aborted(signal);
    }
    if (!this.runtime) { throw new Error((this.failure ?? '') + '请在命令面板执行「APK Preview: 准备 Android 运行环境」。'); }
    return this.runtime;
  }
  private async prepare(controller: AbortController, manual: boolean): Promise<RuntimePaths> {
    const { signal } = controller;
    const config = vscode.workspace.getConfiguration('apkPreview');
    const api = config.get<number>('androidApi', 35);
    const configured = config.get<string>('runtimeDirectory', '').trim();
    if (configured && !path.isAbsolute(configured)) { throw new Error('运行环境目录必须使用绝对路径。'); }
    const remembered = this.context.globalState.get<string>('runtime-directory');
    let root = configured || remembered || await defaultRuntimeRoot(this.context.globalStorageUri.fsPath);
    const workspaces = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file' || f.uri.scheme === 'vscode-remote').map(f => f.uri.fsPath);
    const sdks = systemSdkRoots();
    const originalRoot = root;
    const provisioner = () => new Provisioner(workspaces, (packages, total) => this.consent(packages, total, root, signal), root, root === originalRoot ? sdks : [...sdks, path.join(originalRoot, `${process.platform}-${process.arch}-api${api}`, 'sdk')]);
    let inventory = await provisioner().inspect(api);
    if (inventory.missing.length) {
      if (!manual) {
        await waitForFocusedWindow(signal);
        // Windows activated by the same VSIX install can start a few ticks
        // apart. Give the window with a reusable workspace SDK time to claim
        // the install lock before presenting a download prompt.
        await delay(400, signal);
      }
      root = configured || this.context.globalState.get<string>('runtime-directory') || root;
      inventory = await provisioner().inspectBeforePrompt(api, signal);
    }
    aborted(signal);
    if (inventory.missing.length) {
      const missing = inventory.missing.map(kind => componentNames[kind]).join('、');
      this.output.appendLine(`Android API ${api} 在 ${root} 缺少 ${missing}，等待确认下载目录。`);
      let chosenRoot: string | undefined;
      if (configured) {
        const action = await vscode.window.showInformationMessage(`Android API ${api} 缺少 ${missing}。`, { modal: true, detail: '运行环境将下载到已设置的目录：' + configured }, '使用此目录');
        if (action) { chosenRoot = configured; }
      } else {
        const chosen = await vscode.window.showOpenDialog({ title: `Android API ${api} 缺少 ${missing}，请选择运行环境下载目录`,
          defaultUri: vscode.Uri.file(root), canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: '使用此目录' });
        if (chosen?.length) {
          if (!['file', 'vscode-remote'].includes(chosen[0].scheme) || !path.isAbsolute(chosen[0].fsPath)) { throw new Error('请选择扩展宿主上的文件夹。'); }
          chosenRoot = chosen[0].fsPath;
        }
      }
      aborted(signal);
      if (chosenRoot) {
        root = chosenRoot;
        if (!configured) { await this.context.globalState.update('runtime-directory', root); }
      } else {
        // A native folder dialog can stay open while another window finishes
        // setup. Closing it should reuse the completed SDK if one now exists.
        root = configured || this.context.globalState.get<string>('runtime-directory') || root;
        inventory = await provisioner().inspectBeforePrompt(api, signal);
        if (inventory.missing.length) { throw cancelled(); }
      }
    }
    aborted(signal);
    const provision = provisioner();
    const runtime = inventory.ready ?? await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification, title: 'APK Preview · 准备 Android 运行环境', cancellable: true
    }, async (reporter, token) => {
      const sub = token.onCancellationRequested(() => controller.abort(cancelled()));
      if (token.isCancellationRequested) { controller.abort(cancelled()); }
      let percent = 0;
      const progress: Progress = (text, transfer) => {
        const next = transfer?.total ? transfer.received / transfer.total * 100 : percent;
        reporter.report({ message: text, increment: Math.max(0, next - percent) }); percent = next;
      };
      try { return await provision.prepare(api, progress, signal, inventory.missing.length > 0); } finally { sub.dispose(); }
    });
    aborted(signal);
    this.output.appendLine(`Android API ${api} 已就绪：${runtime.sdk}`);
    if (manual || !inventory.ready) { void vscode.window.showInformationMessage('Android 运行环境已就绪，可以加载 APK 预览。'); }
    return runtime;
  }
  private async consent(packages: Archive[], total: number, directory: string, signal: AbortSignal): Promise<boolean> {
    aborted(signal);
    const licenses = [...new Set(packages.map(pkg => pkg.license))];
    const key = `license-${hash(licenses.join('\n'))}`;
    if (this.context.globalState.get<boolean>(key)) { return true; }
    const detail = `将从 Google 官方仓库下载约 ${(total / 1024 ** 3).toFixed(2)} GiB 的运行环境，只需准备一次，后续工作区共同复用。需要至少 10 GiB 可用空间。\n\n保存位置：${directory}\n\n包含：${packages.map(pkg => pkg.name).join('、')}。\n\n首次使用需阅读并同意 Android SDK 和系统镜像许可。`;
    while (true) {
      const result = await vscode.window.showInformationMessage('下载 Android 运行环境', { modal: true, detail }, '阅读许可全文', '同意许可并下载');
      aborted(signal);
      if (result === '同意许可并下载') { await this.context.globalState.update(key, true); return true; }
      if (result !== '阅读许可全文') { return false; }
      const document = await vscode.workspace.openTextDocument({ content: licenses.join('\n\n──────────\n\n'), language: 'plaintext' });
      await vscode.window.showTextDocument(document, { preview: true, viewColumn: vscode.ViewColumn.Beside });
      const accepted = await vscode.window.showInformationMessage('请阅读打开的 Android 许可全文，阅读完成后可同意并下载运行环境。', '同意许可并下载', '取消');
      aborted(signal);
      if (accepted === '同意许可并下载') { await this.context.globalState.update(key, true); return true; }
      return false;
    }
  }
}
