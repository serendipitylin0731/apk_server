import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { atomicJson, exists, hash, locked, transfer } from './io';
import { validateApk } from './zip';
import { aborted, CacheEntry, Progress, Source } from './types';

export class ApkCache {
  readonly directory: string;
  private readonly manifest: string;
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
      for (const name of await fs.readdir(this.directory)) {
        if ((/^[a-f0-9]{64}\.apk$/.test(name) && !entries.some(e => `${e.id}.apk` === name)) || /^[a-f0-9]{64}\.part$/.test(name)) {
          await fs.rm(path.join(this.directory, name), { force: true });
        }
      }
      const valid: CacheEntry[] = [];
      for (const entry of entries) { if (await exists(this.file(entry)) && !valid.some(e => e.id === entry.id)) { valid.push(entry); } }
      entries = valid;
      const fingerprint = await this.fingerprint(source);
      const id = hash(source.uri + '\n' + fingerprint);
      const hit = entries.find(e => e.id === id);
      if (hit && !force) {
        progress('正在校验缓存');
        const digest = createHash('sha256');
        for await (const chunk of createReadStream(this.file(hit))) { aborted(signal); digest.update(chunk); }
        if (digest.digest('hex') === hit.sha256) {
          hit.lastAccess = this.nextAccess(entries);
          await atomicJson(this.manifest, entries);
          progress('已命中最近使用缓存'); return hit;
        }
      }
      // A modified local file replaces its former revision, rather than occupying two slots.
      for (const entry of [...entries]) {
        if (entry.source.uri === source.uri) { await fs.rm(this.file(entry), { force: true }); entries = entries.filter(e => e !== entry); }
      }
      // Evict BEFORE starting a new transfer: never retain six APKs even temporarily.
      while (entries.length >= 5) {
        const oldest = entries.reduce((a, b) => a.lastAccess <= b.lastAccess ? a : b);
        progress(`清理最久未访问的缓存：${oldest.source.name}`);
        await fs.rm(this.file(oldest), { force: true }); entries = entries.filter(e => e.id !== oldest.id);
      }
      await atomicJson(this.manifest, entries);
      const temp = path.join(this.directory, `${id}.part`);
      try {
        const details = await transfer(source, temp, value => progress(source.localPath ? '正在缓存本地 APK' : '正在下载 APK', value), signal);
        await validateApk(temp, signal);
        if (source.localPath && await this.fingerprint(source) !== fingerprint) { throw new Error('源 APK 在复制过程中发生变化，请重新加载。'); }
        aborted(signal);
        await fs.rename(temp, path.join(this.directory, `${id}.apk`));
        const entry: CacheEntry = { id, source, fingerprint, ...details, lastAccess: this.nextAccess(entries) };
        await atomicJson(this.manifest, [...entries, entry]);
        return entry;
      } finally { await fs.rm(temp, { force: true }); }
    });
  }
  private nextAccess(entries: CacheEntry[]): number { return Math.max(this.clock(), ...entries.map(e => e.lastAccess + 1)); }
  private async fingerprint(source: Source): Promise<string> {
    if (!source.localPath) { return 'url'; }
    const stat = await fs.stat(source.localPath);
    if (!stat.isFile()) { throw new Error('请选择 APK 文件。'); }
    return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  }
}
