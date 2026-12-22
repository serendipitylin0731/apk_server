import { readFile } from 'node:fs/promises';
import * as os from 'node:os';
import { posix } from 'node:path';
import { ServiceError } from './types';

export interface Capacity { total: number; available: number; pressure?: string }
export interface MemoryBudget { bytes: number; critical: boolean; reason: string }
const unknown = '无法确认可用内存，已暂停预览。请稍后重新加载。';
const low = '系统或当前进程组的内存余量不足，已暂停预览。请稍后重新加载。';

export function linuxCapacity(info: string, pressure?: string): Capacity {
  const kb = (key: string) => Number(new RegExp('^' + key + ':\\s+(\\d+)\\s+kB$', 'm').exec(info)?.[1]) * 1024;
  return { total: kb('MemTotal'), available: kb('MemAvailable'), pressure };
}

// Keep separate reserves: a process may be in a small container on a large
// host, or in an almost empty container on a machine short of physical RAM.
export function budgetFor(host: Capacity, groups: Capacity[] = []): MemoryBudget {
  let bytes = Infinity;
  let stressed = false;
  for (const scope of [host, ...groups]) {
    const { total, available, pressure } = scope;
    if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(available) || available < 0 || available > total) {
      return { bytes: 0, critical: true, reason: unknown };
    }
    const slack = available - total * (scope === host ? 0.15 : 0.10);
    if (slack <= 0) return { bytes: 0, critical: true, reason: low };
    // PSI reports the share of time tasks spent stalled over the last 10 s.
    const stalled = (key: string) => Number(new RegExp('^' + key + ' avg10=([\\d.]+)', 'm').exec(pressure ?? '')?.[1] ?? 0);
    if (stalled('full') >= 2 || stalled('some') >= 10) stressed = true;
    bytes = Math.min(bytes, scope === host ? Math.min(slack / 6, total / 16) : slack / 2);
  }
  if (stressed) return { bytes: 0, critical: false, reason: '系统正在等待内存回收，已暂停预览。请稍后重新加载。' };
  return { bytes: Math.floor(bytes), critical: false, reason: '' };
}

async function optional(file: string) {
  try { return (await readFile(file, 'utf8')).trim(); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

export function groupCapacity(max: string | undefined, high: string | undefined, current: string | undefined,
  stat: string | undefined, pressure?: string): Capacity | undefined {
  const limit = (s?: string) => s === 'max' || s === undefined ? Infinity : /^\d+$/.test(s) ? Number(s) : NaN;
  const total = Math.min(limit(max), limit(high));
  if (total === Infinity) return;
  // Count only inactive file cache as reclaimable. Never add swap.
  const inactive = Number(/^inactive_file (\d+)$/m.exec(stat ?? '')?.[1] ?? 0);
  const used = Math.max(0, Number(current) - inactive);
  return { total, available: Math.max(0, total - used), pressure };
}

async function linuxGroups() {
  const root = '/sys/fs/cgroup';
  const path = /^0::(\/.*)$/m.exec(await optional('/proc/self/cgroup') ?? '')?.[1];
  const scopes: Capacity[] = [];
  if (path && !path.split('/').includes('..')) {
    let dir = posix.join(root, path);
    while (dir === root || dir.startsWith(root + '/')) {
      const [max, high] = await Promise.all([optional(dir + '/memory.max'), optional(dir + '/memory.high')]);
      if ([max, high].some(s => s !== undefined && s !== 'max')) {
        const [usage, stat, pressure] = await Promise.all(['current', 'stat', 'pressure'].map(key => optional(dir + '/memory.' + key)));
        const group = groupCapacity(max, high, usage, stat, pressure);
        if (group) scopes.push(group);
      }
      if (dir === root) break;
      dir = posix.dirname(dir);
    }
  }
  return scopes;
}

export async function memoryBudget(): Promise<MemoryBudget> {
  try {
    const linux = process.platform === 'linux';
    const host = linux ? linuxCapacity(await readFile('/proc/meminfo', 'utf8'), await optional('/proc/pressure/memory'))
      : { total: os.totalmem(), available: os.freemem() };
    const groups = linux ? await linuxGroups() : [];
    // libuv can also expose a container limit without a readable cgroup v2 tree.
    const limit = process.constrainedMemory?.();
    if (!groups.length && limit && limit < host.total && process.availableMemory) {
      groups.push({ total: limit, available: Math.min(limit, process.availableMemory()) });
    }
    return budgetFor(host, groups);
  } catch { return { bytes: 0, critical: true, reason: unknown }; }
}

export async function requireMemory(estimate = 1): Promise<number> {
  const { bytes, reason } = await memoryBudget();
  if (!bytes || bytes < estimate) throw new ServiceError(reason || low);
  return bytes;
}

// Do not unload a page for a single brief stall. A depleted reserve, however,
// needs an immediate release. A slow or cancelled probe cannot affect a new page.
export function monitorMemory(stop: (reason: string) => void, update: (bytes: number) => void,
  sample = memoryBudget, interval = 2000): () => void {
  let closed = false, delayed = false;
  let timer: NodeJS.Timeout;
  async function check() {
    const result = await sample();
    if (closed) return;
    if (result.critical || (delayed && !result.bytes)) { stop(result.reason || low); return; }
    delayed = !result.bytes;
    if (result.bytes) update(result.bytes);
    schedule();
  }
  function schedule() { timer = setTimeout(() => void check(), interval); timer.unref(); }
  schedule();
  return () => { closed = true; clearTimeout(timer); };
}
