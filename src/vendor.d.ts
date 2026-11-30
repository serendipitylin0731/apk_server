declare module 'yauzl' {
  import { EventEmitter } from 'node:events';
  import { Readable } from 'node:stream';
  export interface Entry { fileName: string; uncompressedSize: number; externalFileAttributes: number; versionMadeBy: number }
  export interface ZipFile extends EventEmitter {
    readEntry(): void; close(): void;
    openReadStream(entry: Entry, callback: (error: Error | null, stream: Readable) => void): void;
  }
  export function open(file: string, options: { lazyEntries: boolean; autoClose: boolean }, callback: (error: Error | null, zip: ZipFile) => void): void;
}
