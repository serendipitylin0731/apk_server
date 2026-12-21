import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import { atomicJson, exists, hash, locked, transfer } from './io';
import { validateApk } from './zip';
import { aborted, CacheEntry, Progress, Source } from './types';

// The index is shared by extension hosts. Keep verification witnesses only in
// the process that hashed the file and only for that exact manifest revision.
function inodeVersion(stat: BigIntStats): string {
  return [stat.size, stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(':');
}
function fileIdentity(stat: BigIntStats, entry: CacheEntry): string {
  return entry.fingerprint + ':' + entry.sha256 + ':' + inodeVersion(stat);
}
function cacheFileMissing(error: NodeJS.ErrnoException): false {
  if (error.code === 'ENOENT') { return false; }
  throw error;
}
export class ApkCache {
  readonly directory: string;
  private readonly manifest: string;
  private readonly verified = new Map<string, string>();
  constructor(root: string, private readonly clock = Date.now) {
    this.directory = path.join(root, '.apk_server', 'cache');
    this.manifest = path.join(this.directory, 'index.json');
  }
  file(entry: CacheEntry): string { return path.join(this.directory, `${entry.id}.apk`); }
  async list(): Promise<CacheEntry[]> {
    try {
      const entries: unknown = JSON.parse(await fs.readFile(this.manifest, 'utf8'));
      if (!Array.isArray(entries)) { return []; }
      return entries.filter((entry): entry is CacheEntry => {
        const e = entry as Partial<CacheEntry> | null;
        return !!e && typeof e.id === 'string' && /^[a-f0-9]{64}$/.test(e.id)
          && typeof e.source?.uri === 'string' && typeof e.source.name === 'string'
          && (e.source.localPath === undefined || typeof e.source.localPath === 'string')
          && typeof e.fingerprint === 'string' && typeof e.sha256 === 'string'
          && Number.isFinite(e.lastAccess) && Number.isFinite(e.bytes);
      }).sort((a, b) => b.lastAccess - a.lastAccess);
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') { return []; }
      throw error;
    }
  }
  async get(source: Source, progress: Progress, signal?: AbortSignal, force = false): Promise<CacheEntry> {
    return locked(`${this.directory}.lock`, signal, async () => {
      await fs.mkdir(this.directory, { recursive: true });
      let entries = await this.list();
      // Recover incomplete transfers and unindexed files after a killed host.
      const files = await fs.readdir(this.directory);
      for (const name of files) {
        if ((/^[a-f0-9]{64}\.apk$/.test(name) && !entries.some(e => `${e.id}.apk` === name)) || /^[a-f0-9]{64}\.part$/.test(name)) {
          await fs.rm(path.join(this.directory, name), { force: true });
        }
      }
      const valid: CacheEntry[] = [];
      for (const entry of entries) { if (await exists(this.file(entry)) && !valid.some(e => e.id === entry.id)) { valid.push(entry); } }
      entries = valid;
      const clearSnapshots = async (keep?: string) => {
        for (const name of files) {
          const digest = /^([a-f0-9]{64})\.canvas(?:-images)?\.json$/.exec(name)?.[1];
          if (digest && digest !== keep && !entries.some(e => e.sha256 === digest)) {
            await fs.rm(path.join(this.directory, name), { force: true });
          }
        }
      };
      await clearSnapshots();
      for (const key of this.verified.keys()) {
        if (!entries.some(entry => entry.id === key)) { this.verified.delete(key); }
      }
      const fingerprint = await this.fingerprint(source);
      const id = hash(source.uri + '\n' + fingerprint);
      const hit = entries.find(e => e.id === id);
      if (hit && hit.fingerprint === fingerprint && !force && await this.checkFile(hit, progress, signal).catch(cacheFileMissing)) {
        aborted(signal);
        hit.lastAccess = this.nextAccess(entries);
        await atomicJson(this.manifest, entries);
        progress('已命中最近使用缓存'); return hit;
      }
      // A changed timestamp may still point to identical bytes. Defer clearing
      // this source's snapshot until the new digest is known.
      const previous = hit ?? entries.find(entry => entry.source.uri === source.uri);
      for (const entry of [...entries]) {
        if (entry.source.uri === source.uri || entry.id === id) {
          this.verified.delete(entry.id);
          await fs.rm(this.file(entry), { force: true }); entries = entries.filter(e => e !== entry);
        }
      }
      // Evict BEFORE starting a new transfer: never retain six APKs even temporarily.
      while (entries.length >= 5) {
        const oldest = entries.reduce((a, b) => a.lastAccess <= b.lastAccess ? a : b);
        progress(`清理最久未访问的缓存：${oldest.source.name}`);
        this.verified.delete(oldest.id);
        await fs.rm(this.file(oldest), { force: true }); entries = entries.filter(e => e.id !== oldest.id);
      }
      await clearSnapshots(previous?.sha256);
      await atomicJson(this.manifest, entries);
      const temp = path.join(this.directory, `${id}.part`);
      try {
        const details = await transfer(source, temp, value => progress(source.localPath ? '正在缓存本地 APK' : '正在下载 APK', value), signal);
        const staged = await fs.lstat(temp, { bigint: true });
        await validateApk(temp, signal);
        if (source.localPath && await this.fingerprint(source) !== fingerprint) { throw new Error('源 APK 在复制过程中发生变化，请重新加载。'); }
        aborted(signal);
        if (!staged.isFile() || Number(staged.size) !== details.bytes ||
            inodeVersion(staged) !== inodeVersion(await fs.lstat(temp, { bigint: true }))) {
          throw new Error('临时 APK 在写入后发生变化，请重新加载。');
        }
        await fs.rename(temp, path.join(this.directory, `${id}.apk`));
        const entry: CacheEntry = { id, source, fingerprint, ...details, lastAccess: this.nextAccess(entries) };
        // transfer hashed every byte written to the private temporary file.
        // Capture the committed inode after rename, which can update its ctime.
        const current = await fs.lstat(this.file(entry), { bigint: true });
        await atomicJson(this.manifest, [...entries, entry]);
        if (previous && previous.sha256 !== entry.sha256) { await clearSnapshots(entry.sha256); }
        if (current.isFile() && current.ino !== 0n && current.ino === staged.ino && current.dev === staged.dev &&
            current.size === staged.size && current.mtimeNs === staged.mtimeNs) {
          this.verified.set(entry.id, fileIdentity(current, entry));
        }
        return entry;
      } finally { await fs.rm(temp, { force: true }); }
    });
  }
  private async checkFile(entry: CacheEntry, progress: Progress, signal?: AbortSignal): Promise<boolean> {
    const file = this.file(entry);
    const before = await fs.lstat(file, { bigint: true });
    if (!before.isFile() || Number(before.size) !== entry.bytes) { return false; }
    const identity = fileIdentity(before, entry);
    if (before.ino !== 0n && this.verified.get(entry.id) === identity) { return true; }
    this.verified.delete(entry.id);
    progress('正在校验缓存');
    const handle = await fs.open(file, 'r');
    try {
      // Bind the digest to an open inode, and recheck the path after reading.
      // A concurrent replacement must never inherit the preceding file's hash.
      if (fileIdentity(await handle.stat({ bigint: true }), entry) !== identity) { return false; }
      const digest = createHash('sha256');
      const buffer = Buffer.allocUnsafe(128 * 1024);
      let remaining = entry.bytes;
      while (remaining > 0) {
        aborted(signal);
        const { bytesRead } = await handle.read(buffer, 0, Math.min(remaining, buffer.length), null);
        if (!bytesRead) { return false; }
        digest.update(buffer.subarray(0, bytesRead));
        remaining -= bytesRead;
      }
      if (digest.digest('hex') !== entry.sha256 ||
          fileIdentity(await fs.lstat(file, { bigint: true }), entry) !== identity) { return false; }
      if (before.ino !== 0n) { this.verified.set(entry.id, identity); }
      return true;
    } finally { await handle.close(); }
  }
  private nextAccess(entries: CacheEntry[]): number { return Math.max(this.clock(), ...entries.map(e => e.lastAccess + 1)); }
  private async fingerprint(source: Source): Promise<string> {
    if (!source.localPath) { return 'url'; }
    const stat = await fs.stat(source.localPath);
    if (!stat.isFile()) { throw new Error('请选择 APK 文件。'); }
    return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  }
}
