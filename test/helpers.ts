import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as http from 'node:http';
import { mock } from 'node:test';

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) { crc ^= byte; for (let j = 0; j < 8; j++) { crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1; } }
  return (crc ^ 0xffffffff) >>> 0;
}
export function zip(files: Record<string, string | Buffer>, modes: Record<string, number> = {}): Buffer {
  const bodies: Buffer[] = []; const directory: Buffer[] = []; let offset = 0;
  for (const [name, value] of Object.entries(files)) {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value); const filename = Buffer.from(name);
    const header = Buffer.alloc(30); header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt32LE(crc32(data), 14); header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50); central.writeUInt16LE(0x314, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc32(data), 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(filename.length, 28); central.writeUInt32LE(((modes[name] ?? 0o100644) * 65536) >>> 0, 38); central.writeUInt32LE(offset, 42);
    bodies.push(header, filename, data); directory.push(central, filename); offset += header.length + filename.length + data.length;
  }
  const central = Buffer.concat(directory); const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...bodies, central, end]);
}
export const apk = (version = '1'): Buffer => zip({ 'AndroidManifest.xml': `<manifest package="test.app" version="${version}"/>`, 'classes.dex': `dex-${version}` });
export interface HttpFixture { body?: Buffer | string; status?: number; headers?: Record<string, string>; chunks?: Buffer[]; }
export function mockHttp(module: { get: typeof http.get }, fixtures: Record<string, HttpFixture>, calls: string[] = []): ReturnType<typeof mock.method> {
  return mock.method(module, 'get', ((url: URL, _options: unknown, callback: (response: http.IncomingMessage) => void) => {
    calls.push(url.href);
    const fixture = fixtures[url.href];
    if (!fixture) { throw new Error(`Unexpected URL: ${url.href}`); }
    const request = new EventEmitter() as EventEmitter & { setTimeout: () => unknown; destroy: () => unknown };
    request.setTimeout = () => request; request.destroy = () => request;
    const input = new PassThrough() as PassThrough & { statusCode: number; headers: Record<string, string> };
    const body = Buffer.from(fixture.body ?? '');
    input.statusCode = fixture.status ?? 200; input.headers = fixture.headers ?? { 'content-length': String(body.length) };
    queueMicrotask(() => { callback(input as unknown as http.IncomingMessage); for (const chunk of fixture.chunks ?? [body]) { input.write(chunk); } input.end(); });
    return request;
  }) as unknown as typeof http.get);
}
export function packageXml(packagePath: string, archiveUrl: string, body: Buffer, extra = ''): string {
  return `<remotePackage path="${packagePath}"><display-name>${packagePath}</display-name><uses-license ref="android-license"/><channelRef ref="channel-0"/>${extra}<archives><archive><complete><size>${body.length}</size><checksum type="sha256">${createHash('sha256').update(body).digest('hex')}</checksum><url>${archiveUrl}</url></complete></archive></archives></remotePackage>`;
}
export const repositoryXml = (packages: string[]): string => `<sdk-repository><license id="android-license">Test Android license &amp; terms</license>${packages.join('')}</sdk-repository>`;
