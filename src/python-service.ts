import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PythonBundle, ApiRequest, ApiReply } from './apk-service';
import type { RailDownload } from './rail-network';
import { ServiceError } from './types';

type Download = (url: string, headers: unknown, signal: AbortSignal) => Promise<RailDownload>;
interface Pending { resolve: (reply: ApiReply) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
const mib = 1024 ** 2;
const stopped = '包内 Python 服务已停止，请重新加载预览。';
const windows = process.platform === 'win32';
const isolation = windows
  ? '无法启用 Windows 受限令牌或作业对象。请在本地 NTFS 工作区中加载预览。'
  : '无法启用包内 Python 服务隔离。请使用支持 Landlock ABI 3 和 seccomp 的 Linux x64 系统。';

export function checkServiceMemory(meminfo: string | number): void {
  const available = typeof meminfo === 'number' ? meminfo
    : Number(/^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1]) * 1024;
  if (!Number.isSafeInteger(available) || available < 512 * mib) {
    throw new ServiceError('当前可用内存不足 512 MiB 或无法确认余量，已暂停启动包内 Python 服务。请释放内存后重新加载。');
  }
}

async function scratchParent(workspace: string): Promise<string> {
  if (windows) {
    // Never fall back to the Windows user profile or TEMP. The APK and its
    // unpacked service modules should stay on the same local volume.
    const parent = path.join(await fs.realpath(workspace), '.apk_server');
    if (!/^[a-z]:\\/i.test(parent)) { throw new ServiceError(isolation); }
    await fs.mkdir(parent, { recursive: true });
    if (!(await fs.lstat(parent)).isDirectory()) { throw new ServiceError(isolation); }
    return parent;
  }
  const tmp = await fs.realpath(os.tmpdir());
  if (/^\/mnt\/[a-z](?:\/|$)/i.test(tmp)) { throw new ServiceError('包内 Python 服务需要 Linux 本地临时目录。'); }
  return tmp;
}

function launchWindows(runtime: string, directory: string): ChildProcess {
  const bin = path.join(runtime, 'windows');
  return spawn(path.join(bin, 'python.exe'),
    ['-I', '-B', '-S', '-u', '-X', 'utf8', path.join(bin, 'win_sandbox.py')], {
      cwd: directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        SystemRoot: process.env.SystemRoot, windir: process.env.windir,
        TEMP: directory, TMP: directory, TMPDIR: directory, HOME: directory,
        USERPROFILE: directory, HOMEDRIVE: directory.slice(0, 2), HOMEPATH: directory.slice(2),
        LOCALAPPDATA: directory, APPDATA: directory, ProgramData: directory, ALLUSERSPROFILE: directory,
        PUBLIC: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory
      }
    });
}

// One isolated application worker per active page. The Windows supervisor
// owns the job handle and never loads the APK or reads the request pipes.
export class PythonService {
  private child?: ChildProcess;
  private readonly controller = new AbortController();
  private readonly pending = new Map<number, Pending>();
  private serial = 0;
  private downloads = 0;
  private readonly started: Promise<void>;
  private closed = Promise.resolve();
  private failure?: Error;

  constructor(runtime: string, workspace: string, bundle: PythonBundle, private readonly download?: Download) {
    this.started = this.start(runtime, workspace, bundle);
  }

  private async start(runtime: string, workspace: string, bundle: PythonBundle): Promise<void> {
    if ((!windows && process.platform !== 'linux') || process.arch !== 'x64') { throw new ServiceError(isolation); }
    checkServiceMemory(windows ? os.freemem() : await fs.readFile('/proc/meminfo', 'utf8').catch(() => ''));
    const tmp = await scratchParent(workspace);
    const directory = await fs.mkdtemp(path.join(tmp, 'apk-preview-service-'));
    try {
      const guard = windows ? undefined : await fs.open(path.join(runtime, 'guard.so'), 'r');
      try {
        if (this.failure) { throw this.failure; }
        // Use an inherited descriptor so spaces and colons in the extension
        // path cannot change the set of libraries loaded by ld.so.
        const child = !guard ? launchWindows(runtime, directory) : spawn(path.join(runtime, 'bin', 'python3.13'),
          ['-I', '-B', '-S', '-u', path.join(runtime, 'worker.py')], {
            cwd: directory, stdio: ['pipe', 'pipe', 'ignore', guard.fd],
            env: { LD_PRELOAD: '/proc/self/fd/3', LC_ALL: 'C.UTF-8', TMPDIR: directory,
              MALLOC_ARENA_MAX: '1', MALLOC_MMAP_THRESHOLD_: '131072', MALLOC_TRIM_THRESHOLD_: '131072' }
          });
        this.child = child;
        child.stderr?.resume();
        this.closed = new Promise<void>(resolve => child.once('close', () => {
          this.stop(stopped);
          resolve();
        })).then(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 2 })).catch(() => undefined);
        const failed = () => this.stop('内置 Python 启动失败，请检查插件安装和文件执行权限。');
        child.once('error', failed);
        child.stdin!.on('error', failed);
        void this.consume(child.stdout!).catch(() => this.stop('包内 Python 服务返回了无效数据。'));
        await this.send(0, { module: bundle.module, mode: bundle.mode, rail: !!this.download,
          app: bundle.app.toString('base64'), requirements: bundle.requirements.toString('base64') },
          bundle.timetable ? 30_000 : 15_000);
      } finally { await guard?.close(); }
    } catch (error) {
      if (!this.child) { await fs.rm(directory, { recursive: true, force: true }); }
      this.stop(stopped);
      await this.closed;
      throw error;
    }
  }

  async request(request: ApiRequest): Promise<ApiReply> {
    await this.started;
    if (this.failure) { throw this.failure; }
    if (this.pending.size >= 8) { throw new ServiceError('包内 Python 服务请求过多，请稍后再试。'); }
    const id = ++this.serial;
    return this.send(id, { ...request, type: 'request', id }, this.download && request.path === '/api/live/sync' ? 600_000 : 60_000);
  }

  private send(id: number, message: object, timeout: number): Promise<ApiReply> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.stop('包内 Python 服务响应超时，请重新加载预览。'), timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.write(message);
    });
  }

  private write(message: object): void {
    if (this.failure) { return; }
    const stream = this.child!.stdin!;
    const line = JSON.stringify(message) + '\n';
    if (!stream.writable || stream.writableLength + Buffer.byteLength(line) > 16 * mib) {
      this.stop('包内 Python 服务未能及时处理请求，请重新加载预览。');
      return;
    }
    stream.write(line);
  }

  private async consume(stream: NodeJS.ReadableStream): Promise<void> {
    // A single bounded buffer also caps memory if an app emits one byte at a time.
    const frame = Buffer.allocUnsafe(6 * mib);
    let bytes = 0, since = Date.now(), count = 0;
    for await (const block of stream) {
      let rest = block as Buffer;
      while (rest.length && !this.failure) {
        const end = rest.indexOf(10);
        const part = end === -1 ? rest : rest.subarray(0, end);
        if (bytes + part.length > frame.length) { throw new Error('oversized frame'); }
        bytes += part.copy(frame, bytes);
        if (end === -1) { break; }
        if (Date.now() - since >= 1000) { since = Date.now(); count = 0; }
        if (++count > 80) { throw new Error('excessive frames'); }
        this.receive(JSON.parse(frame.toString('utf8', 0, bytes)));
        bytes = 0;
        rest = rest.subarray(end + 1);
      }
    }
  }

  private receive(data: Record<string, unknown>): void {
    if (data.type === 'fatal') {
      const reason = typeof data.error === 'string' ? data.error : '';
      this.stop(reason.startsWith('isolation') ? isolation : reason === 'incompatible bytecode'
        ? '安装包的 Python 字节码与内置运行环境不兼容。' : '包内 Python 服务启动失败，请检查安装包及依赖。');
      return;
    }
    const id = data.type === 'ready' ? 0 : data.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) { throw new Error('invalid id'); }
    if (data.type === 'get') {
      if (!this.download || typeof data.url !== 'string' || data.url.length > 2048 || this.downloads >= 2 ||
          !data.headers || typeof data.headers !== 'object' || Object.keys(data.headers).length > 32) { throw new Error('invalid GET'); }
      void this.get(id, data.url, data.headers);
      return;
    }
    const call = this.pending.get(id);
    if (!call) { throw new Error('unexpected response'); }
    if (data.type === 'ready') { call.resolve({ status: 200, body: '' }); }
    else if (data.type === 'failure' && id > 0) { call.reject(new ServiceError('APK 处理应用请求时发生错误。')); }
    else if (data.type === 'reply' && id > 0 && typeof data.body === 'string' && typeof data.status === 'number' &&
      Number.isInteger(data.status) && data.status >= 200 && data.status <= 599) {
      call.resolve({ status: data.status, body: data.body });
    } else { throw new Error('invalid response'); }
    this.pending.delete(id);
    clearTimeout(call.timer);
  }

  private async get(id: number, url: string, headers: unknown): Promise<void> {
    this.downloads++;
    const message = { type: 'download', id };
    try {
      const response = await this.download!(url, headers, this.controller.signal);
      this.write({ ...message, ...response, body: response.body.toString('base64') });
    } catch {
      this.write({ ...message, error: '宿主机无法访问铁路数据源，请检查网络或代理。' });
    } finally { this.downloads--; }
  }

  private stop(reason: string): void {
    if (this.failure) { return; }
    this.failure = new ServiceError(reason);
    this.controller.abort();
    for (const call of this.pending.values()) { clearTimeout(call.timer); call.reject(this.failure); }
    this.pending.clear();
    if (this.child?.exitCode === null && this.child.signalCode === null) { this.child.kill('SIGKILL'); }
  }

  async close(): Promise<void> {
    this.stop(stopped);
    await this.started.catch(() => undefined);
    await this.closed;
  }
}
