import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import http from 'node:http';
import { transfer, readUrl } from '../src/io';
import { ApkCache } from '../src/cache';
import { apk, mockHttp } from './helpers';

test('HTTP redirect streams a valid APK, reports progress, and cache hits avoid redownload', async t => {
  const body = apk(); const calls: string[] = [];
  const mocked = mockHttp(http, { 'http://test/start': { status: 302, headers: { location: '/app' } }, 'http://test/app': { body } }, calls); t.after(() => mocked.mock.restore());
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-http-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = new ApkCache(root); const updates: number[] = []; const source = { uri: 'http://test/start', name: 'remote.apk' };
  const entry = await cache.get(source, (_text, value) => { if (value) { updates.push(value.received); } });
  assert.deepEqual(await fs.readFile(cache.file(entry)), body); assert.equal(updates[0], 0); assert.equal(updates.at(-1), body.length);
  await cache.get(source, () => undefined); assert.equal(calls.length, 2);
  await cache.get(source, () => undefined, undefined, true); assert.equal(calls.length, 4);
});
test('unknown content length still reports bytes and reaches completion', async t => {
  const mocked = mockHttp(http, { 'http://test/app': { body: apk(), headers: {} } }); t.after(() => mocked.mock.restore());
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-length-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const values: { received: number; total?: number }[] = [];
  await transfer({ uri: 'http://test/app' }, path.join(root, 'app.part'), value => values.push(value));
  assert.equal(values[0].total, undefined); assert.equal(values.at(-1)?.total, apk().length);
});
test('HTTP errors, truncation, checksum failures, and redirect loops remove temporary files', async t => {
  const mocked = mockHttp(http, {
    'http://test/404': { status: 404 }, 'http://test/short': { body: 'short', headers: { 'content-length': '100' } },
    'http://test/hash': { body: 'bytes' }, 'http://test/loop': { status: 302, headers: { location: '/loop' } }
  }); t.after(() => mocked.mock.restore());
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-errors-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const name of ['404', 'short', 'hash', 'loop']) {
    const target = path.join(root, name);
    await assert.rejects(transfer({ uri: `http://test/${name}` }, target, () => undefined, undefined, name === 'hash' ? { algorithm: 'sha256', value: '0'.repeat(64) } : undefined));
    await assert.rejects(fs.access(target));
  }
  await assert.rejects(readUrl('file:///etc/passwd'), /HTTP/);
});
