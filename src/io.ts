import { createReadStream, createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as http from 'node:http';
import * as https from 'node:https';
import { createHash, randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { aborted, TransferProgress } from './types';

export const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
export const exists = async (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false);
export async function atomicJson(file: string, value: unknown): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  try { await fs.writeFile(temp, JSON.stringify(value, null, 2)); await fs.rename(temp, file); }
  finally { await fs.rm(temp, { force: true }); }
}
export async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  aborted(signal);
  await new Promise<void>((resolve, reject) => {
    const done = () => { signal?.removeEventListener('abort', onAbort); resolve(); };
    const timer = setTimeout(done, ms);
    const onAbort = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(signal?.reason); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// A real filesystem lock also serializes separate VS Code extension hosts.
export async function locked<T>(directory: string, signal: AbortSignal | undefined, task: () => Promise<T>, timeoutMs = 60_000): Promise<T> {
  const release = await acquireLock(directory, signal, timeoutMs);
  try { return await task(); } finally { await release(); }
}
export async function acquireLock(directory: string, signal?: AbortSignal, timeoutMs = 60_000): Promise<() => Promise<void>> {
  await fs.mkdir(path.dirname(directory), { recursive: true });
  const start = Date.now();
  while (true) {
    aborted(signal);
    try { await fs.mkdir(directory); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; } }
    try {
      const owner = JSON.parse(await fs.readFile(path.join(directory, 'owner.json'), 'utf8')) as { pid: number };
      if (!Number.isInteger(owner.pid) || owner.pid <= 0) { throw new Error('invalid owner'); }
      let alive = true;
      try { process.kill(owner.pid, 0); } catch (error) { alive = (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
      if (!alive) { await fs.rm(directory, { recursive: true, force: true }); continue; }
    } catch {
      // A creator may be between mkdir and writing its owner file.
      const stat = await fs.stat(directory).catch(() => undefined);
      if (stat && Date.now() - stat.mtimeMs > 30_000) { await fs.rm(directory, { recursive: true, force: true }); continue; }
    }
    if (Date.now() - start > timeoutMs) { throw new Error('另一个 VS Code 窗口正在更新缓存或运行环境，请稍后重试。'); }
    await delay(150, signal);
  }
  try { await fs.writeFile(path.join(directory, 'owner.json'), JSON.stringify({ pid: process.pid })); }
  catch (error) { await fs.rm(directory, { recursive: true, force: true }); throw error; }
  return () => fs.rm(directory, { recursive: true, force: true });
}

export async function response(url: string, signal?: AbortSignal, redirects = 0): Promise<http.IncomingMessage> {
  aborted(signal);
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol)) { throw new Error('仅支持 HTTP / HTTPS 下载地址。'); }
  if (target.username || target.password) { throw new Error('请使用不含用户名和密码的下载地址。'); }
  const incoming = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const request = (target.protocol === 'https:' ? https : http).get(target, {
      signal, headers: { 'User-Agent': 'VSCode-APK-Preview/0.1', 'Accept-Encoding': 'identity' }
    }, resolve);
    request.setTimeout(30_000, () => request.destroy(new Error('下载连接超时，请检查网络后重试。')));
    request.on('error', reject);
  });
  if ([301, 302, 303, 307, 308].includes(incoming.statusCode ?? 0)) {
    incoming.resume();
    if (!incoming.headers.location || redirects >= 5) { throw new Error('下载重定向次数过多或缺少地址。'); }
    const next = new URL(incoming.headers.location, target);
    if (target.protocol === 'https:' && next.protocol !== 'https:') { throw new Error('拒绝将 HTTPS 下载降级到 HTTP。'); }
    return response(next.href, signal, redirects + 1);
  }
  if (incoming.statusCode !== 200) { incoming.resume(); throw new Error(`下载失败：HTTP ${incoming.statusCode}`); }
  return incoming;
}
export async function readUrl(url: string, signal?: AbortSignal): Promise<string> {
  const input = await response(url, signal);
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of input) {
    bytes += chunk.length;
    if (bytes > 16 * 1024 * 1024) { input.destroy(); throw new Error('下载元数据超过 16 MiB。'); }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}
export async function transfer(source: { localPath?: string; uri: string }, destination: string,
  progress: (value: TransferProgress) => void, signal?: AbortSignal,
  checksum?: { algorithm: string; value: string }, expectedSize?: number): Promise<{ bytes: number; sha256: string }> {
  aborted(signal);
  const input = source.localPath ? createReadStream(source.localPath) : await response(source.uri, signal);
  const total = source.localPath ? (await fs.stat(source.localPath)).size : Number((input as http.IncomingMessage).headers['content-length']) || expectedSize;
  const sha256 = createHash('sha256');
  const verifier = checksum ? createHash(checksum.algorithm) : undefined;
  let received = 0; let last = 0;
  const meter = new Transform({ transform(chunk: Buffer, _encoding, done) {
    received += chunk.length; sha256.update(chunk); verifier?.update(chunk);
    if (Date.now() - last > 100) { last = Date.now(); progress({ received, total }); }
    done(null, chunk);
  } });
  try {
    progress({ received: 0, total });
    await pipeline(input, meter, createWriteStream(destination, { flags: 'wx' }), { signal });
    if (total !== undefined && total !== received) { throw new Error('下载文件不完整，大小与服务器声明不符。'); }
    if (expectedSize !== undefined && expectedSize !== received) { throw new Error('下载文件大小与官方仓库记录不符。'); }
    if (checksum && verifier?.digest('hex').toLowerCase() !== checksum.value.toLowerCase()) { throw new Error('下载文件校验失败，请重新下载。'); }
    progress({ received, total: total ?? received });
    return { bytes: received, sha256: sha256.digest('hex') };
  } catch (error) { input.destroy(); await fs.rm(destination, { force: true }); throw error; }
}
