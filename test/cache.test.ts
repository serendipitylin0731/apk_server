import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ApkCache } from '../src/cache';
import { Source } from '../src/types';
import { apk } from './helpers';

async function setup(t: import('node:test').TestContext): Promise<{ cache: ApkCache; root: string; sources: Source[] }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-preview-cache-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sources = await Promise.all(Array.from({ length: 7 }, async (_, i) => {
    const localPath = path.join(root, `app-${i}.apk`); await fs.writeFile(localPath, apk(String(i)));
    return { uri: pathToFileURL(localPath).href, localPath, name: path.basename(localPath) };
  }));
  return { cache: new ApkCache(root, () => 1000), root, sources };
}
test('LRU cache keeps five APKs, updates on hits, and evicts before the sixth transfer', async t => {
  const { cache, sources } = await setup(t);
  for (const source of sources.slice(0, 5)) { await cache.get(source, () => undefined); }
  const before = await cache.list(); const first = before.find(e => e.source.uri === sources[0].uri)!;
  const hit = await cache.get(sources[0], () => undefined); assert.equal(hit.id, first.id);
  assert.ok(hit.lastAccess > Math.max(...before.map(e => e.lastAccess)));
  let countDuringDownload = 0;
  await cache.get(sources[5], (_text, transfer) => {
    if (transfer) {
      assert.equal(readdirSync(cache.directory).filter(name => name.endsWith('.apk')).length, 4);
      countDuringDownload++;
    }
  });
  const entries = await cache.list(); assert.equal(entries.length, 5); assert.ok(countDuringDownload > 0);
  assert.ok(entries.some(e => e.source.uri === sources[0].uri)); assert.ok(!entries.some(e => e.source.uri === sources[1].uri));
  assert.equal((await fs.readdir(cache.directory)).filter(name => name.endsWith('.apk')).length, 5);
  assert.ok(entries[0].lastAccess > entries[1].lastAccess);
});

test('unchanged APKs skip full reads only within the host which verified the inode', async t => {
  const { cache, root, sources } = await setup(t);
  const source = sources[0];
  const first = await cache.get(source, () => {});
  const file = cache.file(first);
  const open = t.mock.method(fs, 'open');
  const reads = () => open.mock.calls.filter(call => call.arguments[0] === file).length;

  const hot = await cache.get(source, () => {});
  assert.ok(hot.lastAccess > first.lastAccess);
  assert.equal(reads(), 0, 'freshly transferred APK already has a verified identity');

  const other = new ApkCache(root);
  await other.get(source, () => {});
  assert.equal(reads(), 1, 'another host reads the complete cache file once');
  await other.get(source, () => {});
  assert.equal(reads(), 1);

  // Replace the inode with different content of exactly the same length.
  const original = await fs.readFile(file);
  const corrupt = Buffer.from(original); corrupt[0] ^= 0xff;
  const previous = await fs.stat(file);
  await fs.writeFile(file + '.replacement', corrupt);
  await fs.utimes(file + '.replacement', previous.atime, previous.mtime);
  await fs.rename(file + '.replacement', file);
  const repaired = await cache.get(source, () => {});
  assert.equal(reads(), 2, 'a replacement with the same size and timestamp is checked');
  assert.deepEqual(await fs.readFile(cache.file(repaired)), original);

  let recopied = false;
  await cache.get(source, (_stage, progress) => { if (progress) { recopied = true; } }, undefined, true);
  assert.equal(recopied, true);
});

test('parallel requests serialize and never leave more than five APKs', async t => {
  const { cache, sources } = await setup(t);
  const otherHost = new ApkCache(path.dirname(path.dirname(cache.directory)));
  await Promise.all(sources.map((s, i) => (i % 2 ? cache : otherHost).get(s, () => undefined)));
  assert.equal((await cache.list()).length, 5);
  assert.equal((await fs.readdir(cache.directory)).filter(name => name.endsWith('.apk')).length, 5);
});
test('changed local APK replaces stale revision; corrupt cached bytes are repaired', async t => {
  const { cache, sources } = await setup(t);
  const old = await cache.get(sources[0], () => undefined);
  await fs.writeFile(sources[0].localPath!, apk('updated-longer'));
  const fresh = await cache.get(sources[0], () => undefined); assert.notEqual(fresh.id, old.id); assert.equal((await cache.list()).length, 1);
  await fs.writeFile(cache.file(fresh), 'corrupt');
  const repaired = await cache.get(sources[0], () => undefined); assert.deepEqual(await fs.readFile(cache.file(repaired)), apk('updated-longer'));
});
test('cancelled / invalid downloads never become APK cache entries', async t => {
  const { cache, sources } = await setup(t);
  const controller = new AbortController();
  await assert.rejects(cache.get(sources[0], (_text, transfer) => { if (transfer) { controller.abort(); } }, controller.signal), { name: 'AbortError' });
  assert.deepEqual(await cache.list(), []);
  await fs.writeFile(sources[0].localPath!, '<html>login</html>');
  await assert.rejects(cache.get(sources[0], () => undefined), /不是有效的 APK/);
  assert.equal((await fs.readdir(cache.directory)).filter(name => /\.(apk|part)$/.test(name)).length, 0);
});
test('corrupt manifest and orphaned download files recover without touching unrelated files', async t => {
  const { cache, sources } = await setup(t); await fs.mkdir(cache.directory, { recursive: true });
  await fs.writeFile(path.join(cache.directory, 'index.json'), '{');
  await fs.writeFile(path.join(cache.directory, 'a'.repeat(64) + '.apk'), apk());
  await fs.writeFile(path.join(cache.directory, 'b'.repeat(64) + '.part'), 'partial');
  await fs.writeFile(path.join(cache.directory, 'keep.txt'), 'user file');
  await cache.get(sources[0], () => undefined);
  const files = await fs.readdir(cache.directory); assert.equal(files.length, 3); assert.ok(files.includes('keep.txt'));
});
