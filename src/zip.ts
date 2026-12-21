import { Readable } from 'node:stream';
import * as fs from 'node:fs/promises';
import * as yauzl from 'yauzl';
import { aborted, cancelled } from './types';

// A ZIP reader normally performs two filesystem reads per directory entry.
// Buffer only adjacent metadata reads, and release the page before streaming
// payloads. Yield periodically even when a large directory is already in RAM.
class DirectoryReader extends yauzl.RandomAccessReader {
  private page?: Buffer;
  private start = 0;
  private reads = 0;
  private scanning = true;
  constructor(private readonly file: fs.FileHandle, private readonly size: number) { super(); }

  finishDirectory(): void { this.scanning = false; this.page = undefined; }
  override read(buffer: Buffer, offset: number, length: number, position: number,
    callback: (error: Error | null, bytesRead?: number) => void): void {
    this.copy(buffer, offset, length, position).then(n => {
      if (++this.reads % 256 === 0) { setImmediate(callback, null, n); }
      else { callback(null, n); }
    }, callback);
  }
  private async copy(buffer: Buffer, offset: number, length: number, position: number) {
    if (!Number.isSafeInteger(position) || position < 0 || position + length > this.size) {
      throw new Error('ZIP 目录超出文件范围。');
    }
    if (!this.scanning) { return (await this.file.read(buffer, offset, length, position)).bytesRead; }
    if (!this.page || position < this.start || position + length > this.start + this.page.length) {
      const capacity = Math.max(length, 192 * 1024);
      const start = Math.max(0, Math.min(position, this.size - capacity));
      const page = Buffer.allocUnsafe(Math.min(capacity, this.size - start));
      const { bytesRead } = await this.file.read(page, 0, page.length, start);
      if (bytesRead < position + length - start) { throw new Error('ZIP 目录不完整。'); }
      this.start = start;
      this.page = page.subarray(0, bytesRead);
    }
    return this.page.copy(buffer, offset, position - this.start, position - this.start + length);
  }
  private async *chunks(start: number, end: number) {
    // Destroying a FileHandle stream would also close the shared descriptor.
    for (let pos = start; pos < end;) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, end - pos));
      const { bytesRead } = await this.file.read(buffer, 0, buffer.length, pos);
      if (!bytesRead) { throw new Error('ZIP 资源不完整。'); }
      pos += bytesRead;
      yield buffer.subarray(0, bytesRead);
    }
  }
  override _readStreamForRange(start: number, end: number) {
    return Readable.from(this.chunks(start, end), { objectMode: false });
  }
  override close(callback: (error?: Error) => void): void {
    this.file.close().then(() => callback(), callback);
  }
}

export async function openZip(file: string, autoClose: boolean, strictFileNames = false) {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const reader = new DirectoryReader(handle, size);
    const zip = await yauzl.fromRandomAccessReaderPromise(reader, size, { lazyEntries: true, autoClose, strictFileNames });
    zip.once('end', () => reader.finishDirectory());
    return zip;
  } catch (error) {
    await handle.close();
    throw error;
  }
}
export function apkDirectoryBudget(zip: yauzl.ZipFile): (entry: yauzl.Entry) => void {
  if (zip.entryCount > 40000) { throw new Error('安装包条目超过轻量预览上限。'); }
  let bytes = 0;
  return entry => {
    bytes += 46 + entry.fileNameLength + entry.extraFieldLength + entry.fileCommentLength;
    if (bytes > 6 * 1024 ** 2) { throw new Error('安装包目录超出轻量预览预算。'); }
  };
}

async function entries(file: string, visit: (entry: yauzl.Entry, zip: yauzl.ZipFile) => Promise<void>, signal?: AbortSignal): Promise<void> {
  aborted(signal);
  const zip = await openZip(file, true);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) { return; } settled = true;
      signal?.removeEventListener('abort', onAbort); zip.close();
      error ? reject(error) : resolve();
    };
    const onAbort = () => finish(signal?.reason ?? cancelled());
    signal?.addEventListener('abort', onAbort, { once: true });
    zip.on('error', finish);
    zip.on('end', () => finish());
    let check: (entry: yauzl.Entry) => void;
    try { check = apkDirectoryBudget(zip); } catch (error) { finish(error); return; }
    zip.on('entry', (entry: yauzl.Entry) => {
      if (settled) { return; }
      try { check(entry); } catch (error) { finish(error); return; }
      void visit(entry, zip).then(() => { if (!settled) { zip.readEntry(); } }, finish);
    });
    if (signal?.aborted) { onAbort(); } else { zip.readEntry(); }
  });
}
export async function validateApk(file: string, signal?: AbortSignal): Promise<void> {
  let manifest = false;
  try { await entries(file, async entry => { if (entry.fileName === 'AndroidManifest.xml' && entry.uncompressedSize > 0) { manifest = true; } }, signal); }
  catch (error) { aborted(signal); throw new Error(`文件不是有效的 APK（ZIP 目录损坏）：${(error as Error).message}`); }
  if (!manifest) { throw new Error('文件不是有效的 APK：缺少 AndroidManifest.xml，可能下载到了网页。'); }
}
