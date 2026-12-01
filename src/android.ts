import { ChildProcess, spawn } from 'node:child_process';
import * as net from 'node:net';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { acquireLock, delay } from './io';
import { run } from './process';
import { EmulatorDisplay, PreviewStream } from './emulator-display';
import { DisplayStream } from './display-stream';
import { androidKey, canUseInputText, GuestKeyboard, keyboardPackage } from './keyboard';
import { createAvd, RuntimePaths } from './provision';
import { prepareSoftwareBoot } from './software-boot';
import { prepareLinuxGuard } from './linux-guard';
import { aborted, message, Mode, Progress } from './types';

import { checkWslAdmission, isWslHost, spawnLimitedEmulator } from './wsl-memory';

export interface AppInfo { packageName: string; activity: string; version: string; label: string }
export interface AndroidOptions { acceleration: 'auto' | 'software' | 'hardware'; bootTimeoutSeconds: number; quickBoot?: boolean }
export type ExecutionMode = 'hardware' | 'software';
export function isAccelerationFailure(diagnostics: string): boolean {
  return diagnostics.split('\n').some(line =>
    /\b(?:KVM|WHPX|WHP|HVF|HAXM|AEHD|VT-x|AMD-V|SVM)\b|hypervisor|hardware accel/i.test(line)
    && /fail|unavailable|disabled|unsupported|not (?:available|installed|usable|supported)|permission denied|doesn't have|cannot|could not|requires hardware/i.test(line));
}
export const profiles = { phone: { size: '720x1280', density: '320', rotation: '0' }, tablet: { size: '1200x1920', density: '240', rotation: '1' } } as const;
export function parseBadging(output: string): AppInfo {
  const packageName = /^package:.*?name='([^']+)'/m.exec(output)?.[1] ?? '';
  const activity = /^launchable-activity:.*?name='([^']+)'/m.exec(output)?.[1] ?? '';
  if (!/^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*$/.test(packageName)) { throw new Error('APK 包名无法识别。'); }
  if (!/^[\w.$]+$/.test(activity)) { throw new Error('APK 没有可启动的桌面 Activity，不能直接预览。'); }
  return { packageName, activity, version: /^package:.*?versionName='([^']*)'/m.exec(output)?.[1] ?? '', label: /^application-label(?:-zh-CN)?:'([^']*)'/m.exec(output)?.[1] ?? packageName };
}
export function shellQuote(value: string): string { return "'" + value.replace(/'/g, "'\\''") + "'"; }
interface InputAction { type: string; phase?: string; x?: number; y?: number; x2?: number; y2?: number; deltaX?: number; deltaY?: number; duration?: number; key?: string; text?: string }
const maxInputTextLength = 4096;
export class AndroidSession {
  private process?: ChildProcess;
  private serial = '';
  private serverPort = 0;
  private env: NodeJS.ProcessEnv;
  private diagnostics = '';
  private stream?: PreviewStream;
  private display?: EmulatorDisplay;
  private displayDir?: string;
  private nativeFrameFailed = false;
  private nativeTouch?: { x: number; y: number };
  private nativeTouchFailed = false;
  private canStream = true;
  private captureController = new AbortController();
  private control = Promise.resolve();
  private stopPromise?: Promise<void>;
  private pendingInput?: { action: InputAction; done: Promise<void> };
  private touchDown = false;
  private keyboard?: GuestKeyboard;
  private booted = false;
  private stoppingDevice = false;
  private restoredSnapshot = false;
  private skipSnapshots = false;
  private runtimeReady = false;
  private screenMode?: Mode;
  private selectedMode?: ExecutionMode;
  private activeAvd: string;
  private releaseLock?: () => Promise<void>;
  get executionMode(): ExecutionMode | undefined { return this.selectedMode; }
  get canRecoverDisplay(): boolean { return this.restoredSnapshot && !isWslHost(); }
  // SDK 37's TCG snapshots fail RAM-state validation even after a full boot.
  // Only enable snapshots for the hardware path validated on Linux.
  private get quickBoot(): boolean { return process.platform === 'linux' && this.selectedMode === 'hardware' && this.options.quickBoot !== false && !this.skipSnapshots; }
  private get displayRecoveryFile(): string { return path.join(this.runtime.avdHome, `${this.activeAvd}.avd`, 'apk-preview-display-recovery'); }
  constructor(private readonly runtime: RuntimePaths, private readonly options: AndroidOptions, private readonly log: (line: string) => void,
    private readonly onUnexpectedStop?: (error: Error) => void) {
    this.activeAvd = runtime.avd;
    this.env = { ...process.env, ANDROID_HOME: runtime.sdk, ANDROID_SDK_ROOT: runtime.sdk, ANDROID_AVD_HOME: runtime.avdHome,
      ANDROID_USER_HOME: runtime.androidHome, ANDROID_EMULATOR_HOME: runtime.androidHome,
      // Keep ADB keys/state inside the plugin's runtime instead of changing ~/.android.
      ANDROID_SDK_HOME: path.dirname(runtime.androidHome) };
  }
  async start(apk: string, mode: Mode, progress: Progress, signal: AbortSignal, sha256?: string): Promise<AppInfo> {
    await this.prepareDevice(mode, progress, signal);
    const info = parseBadging((await run(this.runtime.aapt2, ['dump', 'badging', apk], { signal, env: this.env })).toString());
    return this.install(apk, info, progress, signal, sha256);
  }
  async prepareDevice(mode: Mode, progress: Progress, signal: AbortSignal): Promise<void> {
    if (isWslHost() && !this.booted) { checkWslAdmission(); }
    if (!this.runtimeReady) {
      aborted(signal);
      const temp = path.join(this.runtime.androidHome, 'temp'); await fs.mkdir(temp, { recursive: true });
      this.env = { ...this.env, TEMP: temp, TMP: temp, TMPDIR: temp };
      if (process.platform === 'linux') { this.env = await prepareLinuxGuard(this.runtime.emulator, this.env, signal, undefined, this.runtime.androidHome); }
      this.runtimeReady = true;
    }
    if (!this.booted) { await this.boot(progress, signal); }
    await this.setMode(mode, signal);
  }
  private async boot(progress: Progress, signal: AbortSignal): Promise<void> {
    progress('正在准备独立 Android 设备（其他窗口使用时会等待）');
    progress('正在检查 Android 运行方式');
    let software = this.options.acceleration === 'software';
    if (this.options.acceleration !== 'software') {
      try {
        const result = (await run(this.runtime.emulator, ['-accel-check'], { env: this.env, signal })).toString();
        // Some SDK releases report an unavailable hypervisor in stdout while
        // returning a successful process exit code.
        const code = /^\s*accel:\s*[\r\n]+\s*(-?\d+)/im.exec(result)?.[1];
        if (code !== undefined && Number(code) !== 0) { throw new Error(result.trim()); }
      }
      catch (error) {
        aborted(signal);
        if (this.options.acceleration === 'hardware') { throw new Error(`硬件加速不可用，可在设置中切换到 auto / software。${(error as Error).message}`); }
        this.log(`硬件加速检查未通过，使用软件兼容模式：${message(error)}`);
        software = true;
      }
    }
    await this.acquireDevice(software, signal);
    try { await this.launchWithRecovery(software, progress, signal); }
    catch (error) {
      aborted(signal);
      if (isWslHost() || software || this.options.acceleration !== 'auto' || !isAccelerationFailure(this.diagnostics)) { throw error; }
      this.log(`硬件加速启动失败，正在切换软件兼容模式：${message(error)}`);
      progress('硬件加速暂不可用，自动切换软件兼容模式');
      // Keep the old lease until the process has stopped, then use a separate
      // software AVD: hardware-generated ART/CPU caches are not TCG-compatible.
      await this.stopEmulator();
      await this.acquireDevice(true, signal);
      await this.launchWithRecovery(true, progress, signal);
    }
  }
  private async acquireDevice(software: boolean, signal: AbortSignal): Promise<void> {
    await this.releaseLock?.(); this.releaseLock = undefined;
    this.activeAvd = software ? `${this.runtime.avd}_software_v1` : this.runtime.avd;
    this.selectedMode = software ? 'software' : 'hardware';
    this.releaseLock = await acquireLock(path.join(this.runtime.avdHome, `${this.activeAvd}.session.lock`), signal);
    await createAvd({ ...this.runtime, avd: this.activeAvd });
    this.skipSnapshots = await fs.stat(this.displayRecoveryFile).then(stat => stat.isFile(), () => false);
  }
  async recoverDisplay(progress: Progress, signal: AbortSignal): Promise<void> {
    aborted(signal);
    // This device's QEMU snapshot resumed, but its Android display stopped
    // answering. Keep the app data and bypass that snapshot on future loads.
    await fs.writeFile(this.displayRecoveryFile, 'Cold boot required after a display capture failure.\n');
    progress('设备快照恢复后画面卡住，正在冷启动 Android');
    this.stopDisplayStream();
    this.captureController.abort(signal.reason);
    await this.control;
    await this.stopEmulator();
    this.skipSnapshots = true;
    this.captureController = new AbortController();
    await this.launch(false, progress, signal, true);
    this.log('已绕过失效设备快照并完成冷启动。');
  }
  private async launchWithRecovery(software: boolean, progress: Progress, signal: AbortSignal): Promise<void> {
    const snapshot = path.join(this.runtime.avdHome, `${this.activeAvd}.avd`, 'snapshots', 'default_boot', 'snapshot.pb');
    const restoring = this.quickBoot && await fs.stat(snapshot).then(stat => stat.isFile(), () => false);
    try { await this.launch(software, progress, signal, !restoring, restoring); }
    catch (error) {
      aborted(signal);
      if (isWslHost() || !restoring || isAccelerationFailure(this.diagnostics)) { throw error; }
      this.log(`设备快照启动失败，改为冷启动：${message(error)}`);
      progress('设备快照暂不可用，正在重新启动 Android');
      await this.stopEmulator();
      await this.launch(software, progress, signal, true);
    }
  }
  private async launch(software: boolean, progress: Progress, signal: AbortSignal, cold = false, restoring = false): Promise<void> {
    aborted(signal);
    if (isWslHost()) { checkWslAdmission(); }
    this.stoppingDevice = false;
    this.diagnostics = '';
    this.selectedMode = software ? 'software' : 'hardware';
    this.serverPort = await this.freePort();
    const port = await this.emulatorPort(); this.serial = `emulator-${port}`;
    this.env.ANDROID_ADB_SERVER_PORT = String(this.serverPort);
    this.env.ADB_SERVER_SOCKET = `tcp:localhost:${this.serverPort}`;
    // This unattended runtime must not wait for the SDK's metrics consent UI.
    let ramdisk: string | undefined;
    if (software && process.platform === 'linux') {
      try { ramdisk = await prepareSoftwareBoot(this.runtime.image, this.runtime.api, progress, signal, this.runtime.androidHome); }
      catch (error) { aborted(signal); this.log(`启动优化配置不可用，使用官方启动配置：${message(error)}`); }
    }
    let grpcPort: number | undefined;
    if (!software && process.platform === 'linux') {
      this.displayDir = await fs.mkdtemp(path.join(this.env.TMPDIR!, 'display-'));
      this.env.XDG_RUNTIME_DIR = this.displayDir;
      grpcPort = await this.freePort();
    }
    const args = ['-avd', this.activeAvd, '-port', String(port), '-no-window', '-no-metrics', '-no-audio', '-no-boot-anim',
      ...(grpcPort ? ['-grpc', String(grpcPort), '-grpc-use-token'] : []),
      ...(this.quickBoot ? cold ? ['-no-snapshot-load'] : [] : ['-no-snapshot']), '-gpu', 'swiftshader',
      ...(software ? ['-cores', '2'] : []), ...(ramdisk ? ['-ramdisk', ramdisk] : []), '-accel', software ? 'off' : 'on'];
    if (software) { this.env.ANDROID_I_WANT_MY_TCG = 'yes'; }
    else { delete this.env.ANDROID_I_WANT_MY_TCG; }
    this.log(`启动 Android ${this.runtime.api} (${this.runtime.abi}), ${software ? '纯软件模式' : '硬件加速'}，设备 ${this.serial}`);
    progress(restoring ? '正在恢复 Android 设备快照' : software ? '正在启动 Android（软件兼容模式，首次启动较慢）' : '正在启动 Android（硬件加速）');
    await run(this.runtime.adb, ['-P', String(this.serverPort), 'start-server'], { env: this.env, signal });
    aborted(signal);
    this.process = isWslHost() ? spawnLimitedEmulator(this.runtime.emulator, args, this.env)
      : spawn(this.runtime.emulator, args, { env: this.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    if (isWslHost()) {
      const owned = this.process;
      owned.once('close', () => {
        if (this.process === owned && this.booted && !this.stoppingDevice) {
          this.onUnexpectedStop?.(this.protectedExit());
        }
      });
    }
    let spawnError: Error | undefined;
    this.process.on('error', error => { spawnError = error; });
    const output = (chunk: Buffer) => { const line = chunk.toString(); this.diagnostics = (this.diagnostics + line).slice(-12_000); this.log(line); };
    this.process.stdout?.on('data', output); this.process.stderr?.on('data', output);
    const start = Date.now(); let configured = !ramdisk; let rooted = false;
    const detectColdFallback = () => {
      if (restoring && /Failed to load snapshot|starting from scratch|performing a cold boot/i.test(this.diagnostics)) {
        // Keep the emulator's own cold boot alive beyond the restore deadline.
        restoring = false; progress('设备快照已失效，正在重新启动 Android');
      }
    };
    while (true) {
      aborted(signal);
      if (spawnError) { throw isWslHost() ? this.protectedExit(spawnError.message) : spawnError; }
      if (this.process.exitCode !== null || this.process.signalCode !== null) {
        if (isWslHost()) { throw this.protectedExit(); }
        const code = this.process.exitCode;
        const exit = code === null ? this.process.signalCode : process.platform === 'win32' ? `0x${(code >>> 0).toString(16).toUpperCase()}` : String(code);
        const detail = software ? '当前主机的 Android 软件兼容模式未能启动。可重试 auto 使用已有的系统加速；软件模式是上游实验能力，部分主机不支持。' : '';
        throw new Error(`Android 启动失败（退出状态 ${exit}）。${detail}${this.diagnostics}`);
      }
      if (!software && isAccelerationFailure(this.diagnostics)) { throw new Error(`硬件加速无法启动。${this.diagnostics}`); }
      detectColdFallback();
      const timeout = restoring ? Math.min(this.options.bootTimeoutSeconds, 90) : this.options.bootTimeoutSeconds;
      if (Date.now() - start > timeout * 1000) { throw new Error(`Android 启动超时。纯软件模式较慢，可增加 bootTimeoutSeconds 或启用系统虚拟化。${this.diagnostics}`); }
      try {
        const completed = (await this.adb(['shell', 'getprop', 'sys.boot_completed'], signal, 5000)).toString().trim() === '1';
        detectColdFallback();
        if (!configured) {
          if (!rooted) {
            // Google APIs userdebug images permit root ADB in this private
            // emulator. No host permissions or external device are changed.
            const result = (await this.adb(['root'], signal, 5000)).toString(); rooted = true;
            if (/cannot run as root/i.test(result)) { configured = true; this.log('此镜像保留默认的应用编译策略。'); }
            else { await delay(1500, signal); }
          }
          if (!configured) {
            const policy = ['first-boot', 'boot-after-ota', 'boot-after-mainline-update', 'post-boot', 'bg-dexopt', 'install'].map(reason => `setprop pm.dexopt.${reason} skip`).join('; ');
            const result = (await this.adb(['shell', `${policy}; getprop pm.dexopt.install`], signal, 5000)).toString().trim();
            if (result === 'skip') { configured = true; this.log('软件设备使用按需编译策略。'); }
          }
        }
        if (completed) { break; }
      } catch { aborted(signal); }
      progress(`等待 Android 启动${software ? '（纯软件模式）' : ''} · ${Math.floor((Date.now() - start) / 1000)} 秒`);
      await delay(software ? 1500 : 400, signal);
    }
    await this.adb(['shell', 'wm', 'dismiss-keyguard'], signal);
    this.booted = true;
    this.restoredSnapshot = restoring;
    if (grpcPort && this.displayDir) {
      this.display = await EmulatorDisplay.connect(this.displayDir, grpcPort).catch(() => undefined);
      this.log(this.display ? '已连接模拟器显示服务。' : '模拟器显示服务不可用，使用 ADB 显示。');
    }
  }
  private protectedExit(detail = this.diagnostics): Error {
    const cause = detail.match(/WSL 预览内存保护：[^\r\n]+/g)?.at(-1);
    if (cause) { return new Error(cause); }
    if (/already (?:exists|loaded)|already has a fragment/i.test(detail)) { return new Error('WSL 已有 APK 预览占用模拟器，请关闭该预览后再试。'); }
    if (isAccelerationFailure(detail)) { return new Error('WSL 受保护的模拟器无法使用硬件加速。请检查 systemd 用户服务对 /dev/kvm 的权限，或在设置中选择 software 后手动重试。'); }
    if (/out.of.memory|oom.kill|status=9\/KILL|SIGKILL/i.test(detail)) { return new Error('WSL 受保护的模拟器已被终止。请检查内存余量后手动重试。'); }
    return new Error(`WSL 受保护的模拟器未能继续运行。请检查 systemd 用户服务及内存余量后手动重试。\n${detail.trim()}`);
  }
  private async installed(packageName: string, sha256: string | undefined, signal: AbortSignal): Promise<boolean> {
    if (!sha256 || !/^[a-f0-9]{64}$/.test(sha256)) { return false; }
    try {
      const paths = (await this.adb(['shell', 'pm', 'path', packageName], signal)).toString().trim().split(/\r?\n/);
      if (paths.length !== 1 || !/^package:\/[^\r\n]+\.apk$/.test(paths[0])) { return false; }
      const checksum = (await this.adb(['shell', 'sha256sum', shellQuote(paths[0].slice('package:'.length))], signal)).toString();
      return checksum.split(/\s/)[0] === sha256;
    } catch { aborted(signal); return false; }
  }
  private async install(apk: string, info: AppInfo, progress: Progress, signal: AbortSignal, sha256?: string): Promise<AppInfo> {
    if (info.packageName === keyboardPackage) { throw new Error('此包名专用于预览设备的键盘组件。'); }
    if (await this.installed(info.packageName, sha256, signal)) {
      progress('APK 已安装且内容一致，正在直接打开');
    } else {
      progress(`正在安装 ${info.label}${info.version ? ' · ' + info.version : ''}`);
      // Push then install in software mode: a slow guest can otherwise stall the
      // streamed package-install pipe. Include time for first-use dex compilation.
      const installFlags = this.selectedMode === 'software' ? ['--no-streaming'] : [];
      const installTimeout = this.selectedMode === 'software' ? 600_000 : 180_000;
      let installed: string;
      try { installed = (await this.adb(['install', ...installFlags, '-r', '-d', apk], signal, installTimeout)).toString(); }
      catch (error) {
        aborted(signal);
        if (!/INSTALL_FAILED_VERSION_DOWNGRADE|INSTALL_FAILED_UPDATE_INCOMPATIBLE/.test((error as Error).message)) { throw error; }
        // Only our private AVD is touched. Release APK downgrades and different
        // signing keys need a fresh install; Android otherwise refuses the switch.
        progress('版本或签名不兼容，正在重置此应用的预览数据');
        const removed = (await this.adb(['uninstall', info.packageName], signal)).toString();
        if (!/Success/.test(removed)) { throw new Error(`无法重置预览应用：${removed}`); }
        progress(`正在安装 ${info.label}${info.version ? ' · ' + info.version : ''}`);
        installed = (await this.adb(['install', ...installFlags, apk], signal, installTimeout)).toString();
      }
      if (!/Success/.test(installed)) { throw new Error(`APK 安装失败：${installed}`); }
    }
    progress('正在启动应用');
    const launched = (await this.adb(['shell', 'am', 'start', '-W', '-n', `${info.packageName}/${info.activity}`], signal, 120_000)).toString();
    const status = /^Status:\s*(\S+)/im.exec(launched)?.[1].toLowerCase();
    if (/Error:|Exception/i.test(launched) || (status && status !== 'ok' && status !== 'timeout')) { throw new Error(`应用启动失败：${launched}`); }
    if (status === 'timeout') {
      // ActivityManager's own short wait can expire while a software-emulated
      // app is still starting. System dialogs can own the focused window while
      // the app already owns the foreground activity; keep those dialogs usable.
      const started = Date.now();
      while (Date.now() - started < 180_000) {
        aborted(signal);
        progress(`等待应用窗口进入前台 · ${Math.floor((Date.now() - started) / 1000)} 秒`);
        const windows = (await this.adb(['shell', 'dumpsys', 'window', 'displays'], signal)).toString();
        const focus = windows.split('\n').find(line => line.includes('mCurrentFocus='));
        const activity = windows.split('\n').find(line => line.includes('mFocusedApp='));
        if (focus?.includes(`${info.packageName}/`) || activity?.includes(`${info.packageName}/`)) { return info; }
        await delay(1500, signal);
      }
      throw new Error(`应用窗口长时间未进入前台：${info.packageName}。请检查应用崩溃日志或尝试硬件加速。`);
    }
    return info;
  }
  async setMode(mode: Mode, signal?: AbortSignal): Promise<void> {
    if (this.screenMode === mode) { return; }
    await this.leaveInput();
    const changingMode = this.screenMode !== undefined;
    this.screenMode = undefined;
    const profile = profiles[mode];
    const rotationCommand = this.runtime.api <= 30 ? 'set-user-rotation' : 'user-rotation';
    const changes: string[][] = [];
    let state = '';
    if (!changingMode && this.quickBoot) {
      // Applying identical wm overrides can restart an activity restored from
      // a snapshot. The final size/density lines reflect any existing override.
      try { state = (await this.adb(['shell', 'wm', 'size', '&&', 'wm', 'density', '&&', 'wm', rotationCommand], signal)).toString(); }
      catch { aborted(signal); }
    }
    const size = [...state.matchAll(/^(?:Physical|Override) size:\s*(\d+x\d+)\s*$/gm)].at(-1)?.[1];
    const density = [...state.matchAll(/^(?:Physical|Override) density:\s*(\d+)\s*$/gm)].at(-1)?.[1];
    const rotation = /^lock\s+([0-3])\s*$/m.exec(state)?.[1];
    if (size !== profile.size) { changes.push(['wm', 'size', profile.size]); }
    if (density !== profile.density) { changes.push(['wm', 'density', profile.density]); }
    if (rotation !== profile.rotation) { changes.push(['wm', rotationCommand, 'lock', profile.rotation]); }
    if (changes.length) { await this.adb(['shell', ...changes.flatMap((cmd, i) => i ? ['&&', ...cmd] : cmd)], signal); }
    this.nativeFrameFailed = false;
    if (changingMode) { await delay(400, signal); }
    this.screenMode = mode;
  }
  startDisplayStream(width: number, height: number, notify: () => void): void {
    if (this.captureController.signal.aborted) { return; }
    if (this.stream) { this.stream.touch(); return; }
    if (this.display && !this.nativeFrameFailed && this.screenMode === 'phone' && width < height) {
      this.stream = this.display.stream(width, height, notify, paused => {
        this.stream = undefined;
        if (!paused) {
          this.nativeFrameFailed = true;
          this.log('显示服务未返回匹配的画面，已切换到 ADB 显示。');
          this.startDisplayStream(width, height, notify);
          notify();
        }
      });
      return;
    }
    // On WSL the screenrecord virtual display can freeze screencap after a
    // Quick Boot restore, even when the initial screenshot was successful.
    if (!this.canStream || this.skipSnapshots || (this.restoredSnapshot && isWslHost()) ||
        process.platform !== 'linux' || this.selectedMode !== 'hardware' || this.captureController.signal.aborted) { return; }
    const scale = Math.min(1, 720 / Math.max(width, height));
    const w = Math.max(2, 2 * Math.round(width * scale / 2)), h = Math.max(2, 2 * Math.round(height * scale / 2));
    const args = ['-P', String(this.serverPort), '-s', this.serial, 'shell', '-T', 'screenrecord',
      '--size', w + 'x' + h, '--output-format=raw-frames', '--time-limit', '15', '-'];
    const child = spawn(this.runtime.adb, args, { env: this.env, windowsHide: true, stdio: 'pipe' });
    child.stdin.end();
    this.stream = new DisplayStream(w, h, child, notify, (available, paused) => {
      this.stream = undefined;
      if (paused) { return; }
      if (!available) { this.canStream = false; this.log('此设备的交互画面流不可用，继续使用 Android 截图。'); }
      notify();
    });
  }
  get displayStream(): PreviewStream | undefined { return this.stream; }
  stopDisplayStream(): void { this.stream?.stop(true); }
  async frame(signal?: AbortSignal): Promise<Buffer> {
    const captureSignal = signal ? AbortSignal.any([signal, this.captureController.signal]) : this.captureController.signal;
    const png = await this.adb(['exec-out', 'screencap', '-p'], captureSignal, this.selectedMode === 'software' ? 60_000 : 15_000);
    if (!png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) { throw new Error('Android 返回了无效的截图。'); }
    return png;
  }
  warmKeyboard(): void {
    this.keyboard ??= new GuestKeyboard(this.adb.bind(this), this.installed.bind(this));
    void this.keyboard.warm(this.captureController.signal).catch(() => { /* Retry on actual input. */ });
  }
  async leaveInput(): Promise<void> {
    await this.cancelTouch();
    if (this.keyboard) { await this.input({ type: 'releaseKeyboard' }, { width: 1, height: 1 }); }
  }
  cancelTouch(): Promise<void> {
    return this.input({ type: 'pointer', phase: 'cancel' }, { width: 1, height: 1 });
  }
  input(action: InputAction, dimensions: { width: number; height: number }): Promise<void> {
    // Batch adjacent events while ADB is busy. Key presses and touch edges
    // always keep their position relative to text, movement and scrolling.
    const pending = this.pendingInput;
    const moving = action.type === 'pointer' && action.phase === 'move';
    if (moving && pending?.action.type === 'pointer') {
      pending.action = action; return pending.done;
    }
    if (action.type === 'text') {
      if (typeof action.text !== 'string' || !action.text.length || action.text.length > maxInputTextLength) {
        return Promise.reject(new Error(`每次请输入 1–${maxInputTextLength} 个字符。`));
      }
      if (pending?.action.type === 'text' && pending.action.text && pending.action.text.length + action.text.length <= maxInputTextLength) {
        pending.action = { type: 'text', text: pending.action.text + action.text };
        return pending.done;
      }
    }
    if (action.type === 'wheel') {
      if (!Number.isFinite(action.deltaX) || !Number.isFinite(action.deltaY)) { return Promise.reject(new Error('无效的滚动距离。')); }
      if (pending?.action.type === 'wheel' && pending.action.x === action.x && pending.action.y === action.y) {
        pending.action = { ...action, deltaX: pending.action.deltaX! + action.deltaX!, deltaY: pending.action.deltaY! + action.deltaY! };
        return pending.done;
      }
    }
    const entry = { action, done: this.control };
    this.pendingInput = moving || action.type === 'wheel' || action.type === 'text' ? entry : undefined;
    entry.done = this.control.then(() => {
      if (this.pendingInput === entry) { this.pendingInput = undefined; }
      return this.sendInput(entry.action, dimensions);
    });
    this.control = entry.done.catch(() => undefined); return entry.done;
  }
  private async sendInput(action: InputAction, dimensions: { width: number; height: number }): Promise<void> {
    const coordinate = (value: unknown, max: number) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) { throw new Error('无效的触控坐标。'); }
      return String(Math.max(0, Math.min(max - 1, Math.round(value))));
    };
    const args = ['shell', 'input'];
    if (action.type === 'prepareKeyboard') {
      this.keyboard ??= new GuestKeyboard(this.adb.bind(this), this.installed.bind(this));
      // A cancelled composition can finish before the component is ready.
      // A confirmed commit will surface any persistent preparation error.
      await this.keyboard.prepare(this.captureController.signal).catch(() => undefined);
      return;
    }
    if (action.type === 'releaseKeyboard') { await this.keyboard?.release(); return; }
    if (action.type === 'wheel') {
      if (this.touchDown || (!action.deltaX && !action.deltaY)) { return; }
      const x = coordinate(action.x, dimensions.width), y = coordinate(action.y, dimensions.height);
      const dx = Math.max(-dimensions.width, Math.min(dimensions.width, action.deltaX!));
      const dy = Math.max(-dimensions.height, Math.min(dimensions.height, action.deltaY!));
      if (this.runtime.api >= 35) {
        // Android's mouse axes are in scroll units. Positive VSCROLL moves
        // towards the top. Android's default scroll factor is 48 dp per unit.
        const unit = 48 * Number(profiles[this.screenMode ?? 'phone'].density) / 160;
        args.push('mouse', 'scroll', x, y, '--axis', 'HSCROLL,' + dx / unit, '--axis', 'VSCROLL,' + -dy / unit);
      } else {
        // Earlier input tools only support touch gestures. Leave room for the
        // entire stroke when a scroll starts at the edge of the display.
        const stroke = (at: number, delta: number, limit: number) => {
          const distance = Math.sign(delta) * Math.min(limit - 1, Math.max(32, Math.round(Math.abs(delta))));
          const end = Math.max(0, Math.min(limit - 1, at - distance));
          return [String(end + distance), String(end)];
        };
        const [x1, x2] = stroke(Number(x), dx, dimensions.width);
        const [y1, y2] = stroke(Number(y), dy, dimensions.height);
        args.push('touchscreen', 'swipe', x1, y1, x2, y2, '200');
      }
    } else if (action.type === 'pointer') {
      const phase = action.phase;
      const nativeDown = phase === 'down' && !this.nativeTouchFailed && this.stream?.format === 'png' &&
        this.screenMode === 'phone' && dimensions.width === 720 && dimensions.height === 1280;
      if (this.display && (nativeDown || this.nativeTouch)) {
        if (!['down', 'move', 'up', 'cancel'].includes(phase ?? '')) { throw new Error('无效的触控阶段。'); }
        const point = phase === 'cancel' ? this.nativeTouch! : {
          x: Number(coordinate(action.x, dimensions.width)), y: Number(coordinate(action.y, dimensions.height))
        };
        this.touchDown = phase === 'down' || phase === 'move';
        this.nativeTouch = this.touchDown ? point : undefined;
        try { await this.display.finger(point.x, point.y, this.touchDown); }
        catch (error) {
          this.nativeTouchFailed = true; this.touchDown = false; this.nativeTouch = undefined;
          await this.display.finger(point.x, point.y, false).catch(() => undefined);
          throw error;
        }
        return;
      }
      if (phase === 'cancel') {
        if (!this.touchDown) { return; }
        this.touchDown = false;
        // Android 11's input tool has DOWN/MOVE/UP, but no CANCEL action.
        if (this.runtime.api === 30) {
          await this.adb([...args, 'motionevent', 'MOVE', '-1', '-1'], this.captureController.signal);
          args.push('motionevent', 'UP', '-1', '-1');
        } else { args.push('motionevent', 'CANCEL'); }
      } else {
        if (phase !== 'down' && phase !== 'move' && phase !== 'up') { throw new Error('无效的触控阶段。'); }
        if (phase !== 'down' && !this.touchDown) { return; }
        args.push('motionevent', phase.toUpperCase(), coordinate(action.x, dimensions.width), coordinate(action.y, dimensions.height));
        this.touchDown = phase !== 'up';
      }
    } else if (action.type === 'tap') { args.push('tap', coordinate(action.x, dimensions.width), coordinate(action.y, dimensions.height)); }
    else if (action.type === 'swipe') {
      args.push('swipe', coordinate(action.x, dimensions.width), coordinate(action.y, dimensions.height), coordinate(action.x2, dimensions.width), coordinate(action.y2, dimensions.height), String(Math.max(100, Math.min(2000, Math.round(Number(action.duration) || 300)))));
    } else if (action.type === 'key') {
      args.push('keyevent', androidKey(action.key));
    } else if (action.type === 'text' && typeof action.text === 'string') {
      if (!canUseInputText(action.text)) {
        this.keyboard ??= new GuestKeyboard(this.adb.bind(this), this.installed.bind(this));
        return this.keyboard.commit(action.text, this.captureController.signal);
      }
      args.push('text', shellQuote(action.text.replace(/ /g, '%s')));
      try { await this.adb(args, this.captureController.signal); }
      catch { aborted(this.captureController.signal); throw new Error('Android 文字输入失败。'); }
      return;
    } else { throw new Error('未知操作。'); }
    await this.adb(args, this.captureController.signal);
  }
  stop(): Promise<void> { return this.stopPromise ??= this.stopInternal(); }
  private async stopInternal(): Promise<void> {
    this.captureController.abort(); this.stopDisplayStream();
    await this.stopEmulator();
    this.selectedMode = undefined;
    await this.releaseLock?.(); this.releaseLock = undefined;
  }
  private async stopEmulator(): Promise<void> {
    this.stoppingDevice = true;
    await this.control;
    await this.keyboard?.release().catch(error => this.log(message(error)));
    this.keyboard = undefined;
    this.stopDisplayStream();
    this.display?.close(); this.display = undefined;
    this.nativeTouch = undefined; this.nativeTouchFailed = false; this.nativeFrameFailed = false;
    const child = this.process;
    if (child && child.exitCode === null && child.signalCode === null) {
      if (isWslHost() && !this.booted) {
        // A rejected or pending launch has never proved ownership of the ADB
        // serial. Close only its private supervision pipe.
        await this.killEmulator(child); await this.waitForExit(child, 5000);
      } else if (process.platform === 'linux' && this.selectedMode === 'software') {
        // SDK 37's TCG teardown can segfault after the guest has stopped.
        // Flush the private guest, then terminate only this owned process.
        if (this.booted) { await this.adb(['shell', 'sync'], undefined, 10_000).catch(error => this.log(message(error))); }
        await this.killEmulator(child); await this.waitForExit(child, 5000);
      } else {
        const exitTimeout = this.quickBoot && this.booted ? 30_000 : 5000;
        try { await this.adb(['emu', 'kill'], undefined, exitTimeout); } catch { await this.killEmulator(child); }
        await this.waitForExit(child, exitTimeout);
      }
      if (child.exitCode === null && child.signalCode === null) {
        await this.killEmulator(child);
        await this.waitForExit(child, 5000);
      }
      if (child.exitCode === null && child.signalCode === null) { throw new Error('无法结束旧的 Android 进程，请关闭预览后重试。'); }
    }
    if (this.serverPort) { await run(this.runtime.adb, ['-P', String(this.serverPort), 'kill-server'], { env: this.env, timeout: 5000 }).catch(error => this.log(String(error))); }
    if (this.displayDir) {
      await fs.rm(this.displayDir, { recursive: true, force: true }).catch(error => this.log(message(error)));
      this.displayDir = undefined;
    }
    this.process = undefined;
    this.booted = false;
    this.restoredSnapshot = false;
    this.touchDown = false;
    this.screenMode = undefined;
    this.serverPort = 0;
    this.serial = '';
    // Remove stale locks only after our emulator has exited.
    if (this.releaseLock && (!child || child.exitCode !== null || child.signalCode !== null)) {
      const avd = path.join(this.runtime.avdHome, `${this.activeAvd}.avd`);
      for (const name of await fs.readdir(avd).catch(() => [])) { if (name.endsWith('.lock')) { await fs.rm(path.join(avd, name), { recursive: true, force: true }); } }
    }
  }
  private async killEmulator(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) { return; }
    if (isWslHost()) { child.stdin?.end(); return; }
    if (process.platform === 'win32' && child.pid) {
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      await run(taskkill, ['/PID', String(child.pid), '/T', '/F'], { timeout: 5000 }).catch(error => this.log(message(error)));
    } else { child.kill('SIGKILL'); }
  }
  private waitForExit(child: ChildProcess, timeout: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) { return Promise.resolve(); }
    return new Promise(resolve => {
      const finish = () => { clearTimeout(timer); child.removeListener('close', finish); resolve(); };
      const timer = setTimeout(finish, timeout);
      child.once('close', finish);
    });
  }
  private async adb(args: string[], signal?: AbortSignal, timeout?: number): Promise<Buffer> {
    const target = ['-P', String(this.serverPort), '-s', this.serial];
    const invoke = () => run(this.runtime.adb, [...target, ...args], { signal, timeout, env: this.env });
    try { return await invoke(); }
    catch (error) {
      aborted(signal);
      // Only retry an explicit transport rejection, before Android received
      // the operation. A guest command error or timeout may have side effects.
      if (!this.booted || this.captureController.signal.aborted ||
          !/^(?:adb: (?:error: )?|error: )(?:device offline|device 'emulator-\d+' not found)\s*$/i.test(message(error))) { throw error; }
      this.log('正在等待预览设备的 ADB 连接恢复');
      await run(this.runtime.adb, [...target, 'wait-for-device'], { signal, timeout: 10000, env: this.env });
      return invoke();
    }
  }
  private freePort(port = 0): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer(); server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { const result = (server.address() as net.AddressInfo).port; server.close(error => error ? reject(error) : resolve(result)); });
    });
  }
  private async emulatorPort(): Promise<number> {
    // The system ADB server automatically claims ports 5555..5585. Use the
    // upper documented emulator range for our independently owned ADB server.
    for (let port = 5586; port <= 5682; port += 2) {
      try { await this.freePort(port); await this.freePort(port + 1); return port; } catch { /* next pair */ }
    }
    throw new Error('没有可用的 Android 模拟器端口。');
  }
}
