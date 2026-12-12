import * as yauzl from 'yauzl';
import { aborted, cancelled } from './types';

function open(file: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => yauzl.open(file, { lazyEntries: true, autoClose: true }, (error, zip) => error ? reject(error) : resolve(zip)));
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
  const zip = await open(file);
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
