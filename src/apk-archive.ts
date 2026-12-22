import * as yauzl from 'yauzl';
import { apkDirectoryBudget, openZip } from './zip';
import { aborted } from './types';

// Retain only entries the local renderer can use. All payload reads are
// sequential and bounded. Native libraries are never loaded.
export class ApkArchive {
  private readonly files = new Map<string, yauzl.Entry>();
  readonly markers = new Set<string>();
  readonly abis = new Set<string>();
  private constructor(private readonly zip: yauzl.ZipFile) {}

  static async open(source: string | Buffer, signal?: AbortSignal): Promise<ApkArchive> {
    aborted(signal);
    const options = { lazyEntries: true, autoClose: false, strictFileNames: true };
    const zip = typeof source === 'string' ? await openZip(source, false, true) :
      await new Promise<yauzl.ZipFile>((resolve, reject) => {
        yauzl.fromBuffer(source, options, (error, file) => error ? reject(error) : resolve(file));
      });
    const archive = new ApkArchive(zip);
    try {
      const budget = apkDirectoryBudget(zip);
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: unknown) => {
          if (settled) { return; }
          settled = true;
          signal?.removeEventListener('abort', abort);
          zip.removeListener('entry', entry);
          error ? reject(error) : resolve();
        };
        const abort = () => finish(signal?.reason);
        const entry = (item: yauzl.Entry) => {
          if (settled || signal?.aborted) { abort(); return; }
          try { budget(item); } catch (error) { finish(error); return; }
          if (archive.files.size >= 12000) { finish(new Error('安装包目录超出轻量预览预算。')); return; }
          const name = item.fileName;
          const type = item.externalFileAttributes >>> 28;
          if ((type === 0 || type === 8) && name.length <= 1024 && !/[\\\u0000-\u001f]/.test(name) && !name.split('/').some(part => !part || part === '.' || part === '..')) {
            const abi = /^lib\/([\w-]{1,40})\/[^/]+\.so$/.exec(name)?.[1];
            if (abi) { archive.abis.add(abi); }
            if (/^(?:assets\/flutter_assets\/|lib\/[^/]+\/libflutter\.so$)/.test(name)) archive.markers.add('Flutter');
            if (/^(?:assets\/bin\/Data\/|lib\/[^/]+\/lib(?:unity|il2cpp)\.so$)/.test(name)) archive.markers.add('Unity');
            if (/^(?:assets\/(?:.+\/)?[^/]+\.(?:bundle|jsbundle|hbc)|lib\/[^/]+\/lib(?:hermes|reactnative|reactnativejni)\.so)$/.test(name)) archive.markers.add('React Native');
            if (/^META-INF\/androidx\.compose\./.test(name)) archive.markers.add('Jetpack Compose');
            if (/^assets\/chaquopy\//.test(name)) archive.markers.add('Chaquopy');
            if (/^assets\/(?:www\/cordova\.js|capacitor\.config\.json)$/.test(name)) archive.markers.add('WebView');
            if (/^(?:AndroidManifest\.xml|resources\.arsc|assets\/chaquopy\/(?:app\.imy|requirements-common\.imy|build\.json))$/.test(name)
              || /(?:^|\/)bootstrap\/output_gtfs\.zip$/.test(name) || /\.pyc?$/.test(name) || /^classes(?:[2-9]|[1-9]\d{1,3})?\.dex$/.test(name)
              || /^(?:assets|res)\/.+\.(?:tsv|txt|csv|json|properties|bin|dat|mp3|wav|ogg|m4a|aac|avif|bmp|uxml|bundle|jsbundle|hbc)$/i.test(name)
              || /\.(?:xml|html?|css|js|mjs|json|csv|txt|tsv|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf)$/i.test(name)) {
              if (archive.files.has(name)) { finish(new Error('安装包包含重复的资源路径。')); return; }
              archive.files.set(name, item);
            }
          }
          zip.readEntry();
        };
        signal?.addEventListener('abort', abort, { once: true });
        zip.once('error', finish);
        zip.once('end', () => finish());
        zip.on('entry', entry);
        if (signal?.aborted) { abort(); } else { zip.readEntry(); }
      });
      return archive;
    } catch (error) { archive.close(); throw error; }
  }

  names(): string[] { return [...this.files.keys()]; }
  size(name: string): number | undefined { return this.files.get(name)?.uncompressedSize; }
  async read(name: string, limit: number, signal?: AbortSignal): Promise<Buffer> {
    aborted(signal);
    const entry = this.files.get(name);
    if (!entry || entry.uncompressedSize > limit || entry.compressedSize > 65536 + entry.uncompressedSize * 2) { throw new Error(`资源超过轻量预览预算或无法读取：${name}`); }
    const stream = await new Promise<import('node:stream').Readable>((resolve, reject) =>
      this.zip.openReadStream(entry, (error, input) => error ? reject(error) : resolve(input)));
    const abort = () => { stream.destroy(); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      aborted(signal);
      const result = Buffer.alloc(entry.uncompressedSize);
      let used = 0;
      for await (const chunk of stream) {
        aborted(signal);
        if (used + chunk.length > result.length) { throw new Error('安装包资源长度不符。'); }
        chunk.copy(result, used); used += chunk.length;
      }
      aborted(signal);
      if (used !== result.length) { throw new Error('安装包资源不完整。'); }
      return result;
    } finally { signal?.removeEventListener('abort', abort); stream.destroy(); }
  }
  close(): void { this.zip.close(); }
}
