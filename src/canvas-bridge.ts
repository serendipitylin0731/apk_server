import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ApkArchive } from './apk-archive';
import type { CanvasApp } from './canvas-page';
import { atomicJson } from './io';
import { memoryBudget } from './memory';

const mib = 1024 * 1024;
type Reply = { status: number; body: string; notice?: string };
const reject = (status = 400): Reply => ({ status, body: 'null' });
const ok = (value: unknown): Reply => ({ status: 200, body: JSON.stringify(value) });
const base64 = (value: unknown): value is string =>
  typeof value === 'string' && value.length % 4 === 0 && /^[a-zA-Z0-9+/]*={0,2}$/.test(value);
function valid(value: unknown, tables: boolean): value is unknown[] {
  if (!Array.isArray(value) || value.length > (tables ? 128 : 1024)) return false;
  // Count raw strings before serializing to bound work even for repeated
  // references received via structured clone. Validate the on-disk size too.
  const limit = tables ? 4 * mib + 32768 : mib / 2;
  let left = limit, rows = 1024;
  const text = (s: unknown, max = limit): s is string =>
    typeof s === 'string' && s.length <= max && (left -= s.length) >= 0;
  const long = (s: unknown) => text(s, 20) && /^-?\d{1,19}$/.test(s);
  function preference(item: unknown) {
    if (!Array.isArray(item)) return false;
    // Legacy snapshots stored unscoped Base64 pairs.
    if (item.length === 2) return text(item[0], 128) && /^[\w.-]+$/.test(item[0]) && text(item[1]) && base64(item[1]);
    if (item.length !== 4 || !text(item[0], 256) || !text(item[1], 512)) return false;
    const v = item[3];
    switch (item[2]) {
      case 'String': return text(v);
      case 'StringSet': return Array.isArray(v) && v.length <= 512 && v.every(s => text(s));
      case 'Long': return long(v);
      case 'Float': return Number.isFinite(v);
      case 'Int': return Number.isInteger(v) && (v | 0) === v;
      case 'Boolean': return typeof v === 'boolean';
      default: return false;
    }
  }
  function cell(v: unknown): boolean {
    if ((left -= 3) < 0) return false;
    if (v === null || Number.isFinite(v) || text(v)) return true;
    if (!Array.isArray(v)) return false;
    return v.length === 1 ? text(v[0]) && base64(v[0]) : v.length === 2 && v[0] === 'i' && long(v[1]);
  }
  function table(item: unknown): boolean {
    if (!Array.isArray(item) || (item.length !== 3 && item.length !== 4) || !text(item[0], 256) ||
        !text(item[1], 4096) || !/^CREATE TABLE /i.test(item[1])) return false;
    if (item.length === 4 && (!Number.isSafeInteger(item[3]) || item[3] < 0)) return false;
    const list: unknown = item[2];
    return Array.isArray(list) && (rows -= list.length) >= 0 &&
      list.every(row => Array.isArray(row) && row.length > 0 && row.length <= 48 && row.every(cell));
  }
  // Old records have named columns. These stay untrusted data during import.
  function legacy(item: unknown): boolean {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const entries = Object.entries(item);
    return entries.length > 0 && entries.length <= 48 && entries.every(([key, v]) =>
      /^[a-z_]\w{0,95}$/i.test(key) && (text(v) || Number.isFinite(v)));
  }
  if (tables ? !value.every(Array.isArray(value[0]) ? table : legacy) : !value.every(preference)) return false;
  return Buffer.byteLength(JSON.stringify(value, null, 2)) <= limit;
}

// A session can only read indexed resources in its APK and update its own
// snapshots. Neither a filesystem path nor a URL is accepted from the frame.
export class CanvasBridge {
  private readonly directory: string;
  private readonly file: string;
  private archive?: ApkArchive;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private pending = 0;
  private readonly stop = new AbortController();
  private activityAt = 0;
  constructor(private readonly app: CanvasApp, private readonly root: string, id: string, private readonly digest: string,
    private readonly activity?: (name: string, signal: AbortSignal) => Promise<{ page: string; state: { detail: string } }>) {
    if (![id, digest].every(key => /^[0-9a-f]{64}$/.test(key))) { throw new Error('APK 缓存标识无效。'); }
    this.directory = path.join(root, '.apk_server', 'cache');
    this.file = path.join(this.directory, id + '.apk');
  }

  request(message: Record<string, unknown>): Promise<Reply> {
    if (this.closed || this.pending >= 8) { return Promise.resolve(reject(429)); }
    this.pending++;
    const reply = this.queue.then(() => this.handle(message)).catch(() =>
      ({ ...reject(500), notice: '画布资源读取或进度保存失败。' }));
    this.queue = reply.then(() => { this.pending--; });
    return reply;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stop.abort();
    await this.queue;
    this.archive?.close();
    this.archive = undefined;
  }

  private snapshot(images: boolean): string {
    return path.join(this.directory, this.digest + (images ? '.canvas-images.json' : '.canvas.json'));
  }
  private async restore(images: boolean): Promise<unknown[]> {
    const name = this.snapshot(images);
    const info = await fs.lstat(name).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') { throw e; }
    });
    if (!info?.isFile() || info.size > (images ? 4 * mib + 32768 : mib / 2)) { return []; }
    const data = await fs.readFile(name, 'utf8');
    try {
      const value: unknown = JSON.parse(data);
      if (valid(value, images)) { return value; }
    } catch { /* Discard malformed local preview data. */ }
    return [];
  }

  private async handle({ action, value }: Record<string, unknown>): Promise<Reply> {
    if (action === 'memory') {
      if (this.closed || value !== undefined) return reject();
      return ok((await memoryBudget()).bytes);
    }
    if (action === 'entry') {
      if (!this.activity || typeof value !== 'string' || value.length > 230 || this.closed) return reject(403);
      const now = Date.now();
      if (now - this.activityAt < 350) return reject(429);
      this.activityAt = now;
      const doc = await this.activity(value, this.stop.signal);
      return ok(doc.page ? { page: doc.page } : { error: doc.state.detail.slice(0, 180) });
    }
    if (action === 'read') {
      if (this.closed || !Array.isArray(value) || !value.length || value.length > 24) { return reject(); }
      let total = 0;
      for (const name of value) {
        const size = this.app.assets.get(name);
        if (size === undefined || (total += size) > 3 * mib) { return reject(403); }
      }
      const signal = this.stop.signal;
      this.archive ??= await ApkArchive.open(this.file, signal);
      const files: string[] = [];
      for (const name of value) {
        const data = await this.archive.read(name, this.app.assets.get(name)!, signal);
        files.push(data.toString('base64'));
      }
      return ok(files);
    }
    if (action !== 'save' && action !== 'images' && action !== 'restore') { return reject(); }
    const parent = await fs.realpath(this.root);
    if (await fs.realpath(this.directory) !== path.join(parent, '.apk_server', 'cache') ||
        !(await fs.lstat(this.file)).isFile()) { return reject(403); }
    if (action === 'restore') {
      return ok({ prefs: await this.restore(false), images: await this.restore(true) });
    }
    const images = action === 'images';
    if (!valid(value, images)) { return reject(); }
    await atomicJson(this.snapshot(images), value);
    return ok(true);
  }
}
