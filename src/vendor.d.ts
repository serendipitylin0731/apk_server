declare module 'yauzl' {
  import { EventEmitter } from 'node:events';
  import { Readable } from 'node:stream';
  export interface Entry { fileName: string; fileNameLength: number; extraFieldLength: number; fileCommentLength: number; compressedSize: number; uncompressedSize: number; externalFileAttributes: number; versionMadeBy: number }
  export interface ZipFile extends EventEmitter {
    entryCount: number; readEntry(): void; close(): void;
    openReadStream(entry: Entry, callback: (error: Error | null, stream: Readable) => void): void;
  }
  interface Options { lazyEntries: boolean; autoClose: boolean; strictFileNames?: boolean }
  export function fromBuffer(data: Buffer, options: Options, callback: (error: Error | null, zip: ZipFile) => void): void;
  export function open(file: string, options: Options, callback: (error: Error | null, zip: ZipFile) => void): void;
}
