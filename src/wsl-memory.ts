import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { release } from 'node:os';
import * as path from 'node:path';

const gib = 1024 ** 3;
const maximum = 4 * gib;
const high = 3.5 * gib;
const reserve = 2 * gib;
const unit = 'apk-preview-emulator.service';
const root = '/sys/fs/cgroup';
const read = (file: string) => readFileSync(file, 'utf8').trim();
export function isWslHost(): boolean {
  return process.platform === 'linux' && Boolean(/microsoft|\bwsl\b/i.test(release()) || process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP);
}

function refused(detail: string): Error { return new Error(`WSL 预览内存保护：${detail}`); }

function ownGroup(): string {
  const name = /^0::(\/[^\n]*)$/m.exec(read('/proc/self/cgroup'))?.[1];
  if (!name || name.split('/').includes('..')) { throw refused('无法确定 cgroup v2 路径。'); }
  return path.resolve(root, '.' + name);
}

export function availableBytes(meminfo: string): number {
  const kb = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo)?.[1];
  if (!kb || !Number.isSafeInteger(Number(kb) * 1024)) { throw refused('无法读取 Linux 可用内存。'); }
  return Number(kb) * 1024;
}

function bytes(value: string): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) { throw refused('内核未返回有效的内存限制。'); }
  return Number(value);
}

export function checkHeadroom(available: number, pressure: string, starting: boolean): void {
  const full = /^full avg10=(\d+(?:\.\d+)?)(?: |$)/m.exec(pressure)?.[1];
  if (!full) { throw refused('无法读取 Linux 内存压力。'); }
  const needed = starting ? maximum + reserve : 1.5 * gib;
  if (available < needed) {
    throw refused(`当前有效可用内存 ${(available / gib).toFixed(2)} GiB，${starting ? '启动需要至少 6 GiB' : '低于运行保护线 1.5 GiB，正在结束本次预览'}。`);
  }
  // memory.high can briefly stall the emulator itself during snapshot I/O.
  // On an otherwise spacious VM, reserve termination for severe host stalls.
  const stallLimit = !starting && available >= maximum + reserve ? 10 : 2;
  if (Number(full) >= stallLimit) { throw refused(`Linux 内存持续阻塞（最近 10 秒 full avg10 为 ${full}%）。请在压力下降后手动加载。`); }
}

// A WSL VM or an ancestor cgroup can have a lower ceiling than host RAM.
// In the service skip its own intentionally small budget, but include its parents.
export function effectiveAvailable(groups: string[], physical: number, readControl = read): number {
  let available = physical;
  const seen = new Set<string>();
  for (let group of groups) {
    while (!seen.has(group)) {
      if (group !== root && !group.startsWith(root + '/')) { throw refused('无法验证 cgroup 层级。'); }
      seen.add(group);
      let max: string;
      try { max = readControl(path.join(group, 'memory.max')); }
      catch (error) {
        // A real hierarchy root omits memory.max. A namespace rooted at a
        // bounded cgroup exposes the controller files at the mount itself.
        if (group === root && (error as NodeJS.ErrnoException).code === 'ENOENT') { break; }
        throw error;
      }
      const limits = [max, readControl(path.join(group, 'memory.high'))].filter(value => value !== 'max').map(bytes);
      if (limits.length) {
        const remaining = Math.min(...limits) - bytes(readControl(path.join(group, 'memory.current')));
        available = Math.min(available, Math.max(0, remaining));
      }
      if (group === root) { break; }
      group = path.dirname(group);
    }
  }
  return available;
}

function memoryCheck(groups: string[], starting: boolean): void {
  const available = effectiveAvailable(groups, availableBytes(read('/proc/meminfo')));
  checkHeadroom(available, read('/proc/pressure/memory'), starting);
}

export function checkWslAdmission(): void {
  try { memoryCheck([ownGroup()], true); }
  catch (error) { throw refusedDetail(error); }
}

function refusedDetail(error: unknown): Error {
  if (error instanceof Error && error.message.startsWith('WSL 预览内存保护')) { return error; }
  return refused(`无法核实内存保护条件（${error instanceof Error ? error.message : String(error)}）。`);
}

function checkOtherEmulators(): void {
  for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    let stat: string;
    try { stat = read(`/proc/${pid}/stat`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { continue; } throw error; }
    if (/^\d+ \((?:qemu-system[^)]*|qemu-kvm|emulator(?:-headless)?)\) [^ZX]/.test(stat)) {
      throw refused(`检测到已有模拟器进程（PID ${pid}）。请在它退出后再加载预览。`);
    }
  }
}

export function spawnLimitedEmulator(file: string, args: string[], env: NodeJS.ProcessEnv) {
  // systemd atomically claims one unit across this user's workspaces and AVDs.
  // Pass the SDK environment over a private pipe. The manager keeps its real
  // user bus address while the emulator gets its private gRPC discovery path.
  const managerEnv = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid!()}`,
    LD_PRELOAD: env.LD_PRELOAD, LD_LIBRARY_PATH: env.LD_LIBRARY_PATH, ELECTRON_RUN_AS_NODE: '1' };
  const caller = ownGroup();
  const child = spawn('/usr/bin/systemd-run', ['--user', '--wait', '--pipe', '--collect', '--service-type=exec', `--unit=${unit}`,
    '-p', `MemoryMax=${maximum}`, '-p', `MemoryHigh=${high}`, '-p', 'MemorySwapMax=0', '-p', 'OOMPolicy=kill',
    '-p', 'KillMode=control-group', '-p', 'KillSignal=SIGKILL', '-p', 'Restart=no',
    '-E', 'LD_PRELOAD', '-E', 'LD_LIBRARY_PATH', '-E', 'ELECTRON_RUN_AS_NODE',
    '--', process.execPath, __filename], { env: managerEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => { /* The launcher's exit reports an unavailable bus or occupied unit. */ });
  child.stdin.write(JSON.stringify({ file, args, env, caller }) + '\n');
  return child;
}

interface Launch { file: string; args: string[]; env: NodeJS.ProcessEnv; caller: string }

function supervise(request: Launch): void {
  const group = ownGroup();
  if (path.basename(group) !== unit || read(path.join(group, 'memory.max')) !== String(maximum)
    || read(path.join(group, 'memory.high')) !== String(high) || read(path.join(group, 'memory.swap.max')) !== '0'
    || read(path.join(group, 'memory.oom.group')) !== '1') {
    throw refused('内核未确认模拟器进程组的硬上限、交换保护或整组回收。');
  }
  const groups = [request.caller, path.dirname(group)];
  memoryCheck(groups, true);
  checkOtherEmulators();
  console.error('WSL 预览内存保护已就绪：硬上限 4 GiB，回收阈值 3.5 GiB，模拟器交换额度为零。');
  const emulator = spawn(request.file, request.args, { env: request.env, stdio: ['ignore', 'inherit', 'inherit'] });
  emulator.once('error', fail);
  emulator.once('exit', (code, signal) => {
    if (signal) { fail(new Error(`模拟器收到 ${signal}`)); }
    process.exit(code ?? 1);
  });
  setInterval(() => {
    try { memoryCheck(groups, false); } catch (error) { fail(error); }
  }, 1000);
}

function fail(error: unknown): never {
  process.stderr.write(refusedDetail(error).message + '\n');
  process.exit(1); // systemd terminates all descendants, including detached SDK helpers.
}

if (require.main === module) {
  let data = Buffer.alloc(0);
  let started = false;
  process.stdin.on('end', () => process.exit(0)); // The extension host closed or crashed.
  process.stdin.on('error', fail);
  process.stdin.on('data', (chunk: Buffer) => {
    try {
      if (started || data.length + chunk.length > 512 * 1024) { throw refused('启动参数无效。'); }
      data = Buffer.concat([data, chunk]);
      if (data.at(-1) !== 10) { return; }
      started = true;
      supervise(JSON.parse(data.toString('utf8')) as Launch);
      data = Buffer.alloc(0);
    } catch (error) { fail(error); }
  });
}
