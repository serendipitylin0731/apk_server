import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ApkArchive } from './apk-archive';
import type { CanvasApp } from './canvas-page';
import { atomicJson } from './io';

const mib = 1024 * 1024;
type Reply = { status: number; body: string; notice?: string };
const reject = (status = 400): Reply => ({ status, body: 'null' });
const ok = (value: unknown): Reply => ({ status: 200, body: JSON.stringify(value) });
const base64 = (value: unknown): value is string =>
  typeof value === 'string' && value.length % 4 === 0 && /^[a-zA-Z0-9+/]*={0,2}$/.test(value);
function valid(value: unknown, images: boolean): value is unknown[] {
  if (!Array.isArray(value) || value.length > (images ? 128 : 2)) { return false; }
  if (!images) {
    return value.every(pair => Array.isArray(pair) && pair.length === 2 && ['current', 'previous'].includes(pair[0]) &&
      base64(pair[1])) && JSON.stringify(value, null, 2).length <= mib / 2;
  }
  return value.every((r, i) => r && typeof r === 'object' && Object.keys(r).length === 5 &&
    r.id === i + 1 && (r.skin === 0 || r.skin === 1) && typeof r.name === 'string' && r.name.length <= 120 &&
    typeof r.digest === 'string' && /^[a-f0-9]{64}$/.test(r.digest) && base64(r.image) && r.image.startsWith('iVBORw0KGgo')) &&
    Buffer.byteLength(JSON.stringify(value, null, 2)) <= 4 * mib + 32768;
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
  constructor(private readonly app: CanvasApp, private readonly root: string, id: string, private readonly digest: string) {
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
