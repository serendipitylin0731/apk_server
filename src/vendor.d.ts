declare module 'yauzl' {
  import { EventEmitter } from 'node:events';
  import { Readable } from 'node:stream';
  export interface Entry { fileName: string; fileNameLength: number; extraFieldLength: number; fileCommentLength: number; compressedSize: number; uncompressedSize: number; externalFileAttributes: number; versionMadeBy: number }
  export interface ZipFile extends EventEmitter {
    entryCount: number; readEntry(): void; close(): void;
    openReadStream(entry: Entry, callback: (error: Error | null, stream: Readable) => void): void;
  }
  export class RandomAccessReader extends EventEmitter {
    read(buffer: Buffer, offset: number, length: number, position: number,
      callback: (error: Error | null, bytesRead?: number) => void): void;
    _readStreamForRange(start: number, end: number): Readable;
    close(callback: (error?: Error) => void): void;
  }
  export function fromRandomAccessReaderPromise(reader: RandomAccessReader, size: number, options: Options): Promise<ZipFile>;
  interface Options { lazyEntries: boolean; autoClose: boolean; strictFileNames?: boolean }
  export function fromBuffer(data: Buffer, options: Options, callback: (error: Error | null, zip: ZipFile) => void): void;
  export function open(file: string, options: Options, callback: (error: Error | null, zip: ZipFile) => void): void;
}
