import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import https from 'node:https';
import { repairWindowsJumpRegisters, TcgBuild, WindowsSoftwareRuntime } from '../src/windows-tcg';
import { mockHttp, zip } from './helpers';
import { run } from '../src/process';

// Small assembly fixture, never a downloaded Android SDK binary.
const originalCode = Buffer.from(
  '4889114c8941084c8949104c8951184c8959204c8961284c8979304889793848897140488959484889695048896158488b042448894160b800000000c3' +
  '488b6158488b4160488904244889d0488b114c8b41084c8b49104c8b51184c8b59204c8b61284c8b7930488b7938488b7140488b5948488b6950c3', 'hex');
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const original = Buffer.concat([Buffer.from('MZ-fixture-prefix'), originalCode, Buffer.from('unchanged-suffix')]);
function profile(image: Buffer) {
  const offset = image.indexOf(originalCode); assert.ok(offset >= 0);
  const patches = [{ offset: offset + 5, before: 0x41, after: 0x69 }, { offset: offset + 9, before: 0x49, after: 0x71 },
    { offset: offset + 81, before: 0x41, after: 0x69 }, { offset: offset + 85, before: 0x49, after: 0x71 }];
  const expected = Buffer.from(image); for (const patch of patches) { expected[patch.offset] = patch.after; }
  return { originalSha256: sha(image), patchedSha256: sha(expected), patches };
}
const repairProfile = profile(original);
const repaired = repairWindowsJumpRegisters(original, repairProfile);
const relative = path.join('qemu', 'windows-x86_64', 'qemu-system-x86_64-headless.exe');
const archive = zip({ ['emulator/' + relative.split(path.sep).join('/')]: original, 'emulator/LICENSE': 'fixture license' });
const build: TcgBuild = { version: '0.0.0', url: 'https://dl.google.com/android/repository/tcg-fixture.zip', size: archive.length,
  archiveSha256: sha(archive), ...repairProfile };

test('Windows jump repair preserves the image and changes only four register encodings', () => {
  const changed = Array.from(original.keys()).filter(i => original[i] !== repaired[i]);
  assert.equal(changed.length, 4);
  assert.deepEqual(changed.map(i => [original[i], repaired[i]]), [[0x41, 0x69], [0x49, 0x71], [0x41, 0x69], [0x49, 0x71]]);
  assert.equal(original.indexOf(originalCode), Buffer.byteLength('MZ-fixture-prefix'));
  assert.throws(() => repairWindowsJumpRegisters(Buffer.from('unknown image')), /不匹配/);
  assert.throws(() => repairWindowsJumpRegisters(Buffer.concat([originalCode, originalCode])), /不匹配/);
});
test('native Windows ABI keeps R13/R14 across a real nonlocal jump after the repair', { skip: process.platform !== 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-tcg-abi-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const image = Buffer.from((await fs.readFile(path.resolve(__dirname, '../../test/fixtures/windows-jump-abi.hex'), 'utf8')).trim(), 'hex');
  const before = path.join(root, 'before.exe'); const after = path.join(root, 'after.exe');
  await fs.writeFile(before, image); await fs.writeFile(after, repairWindowsJumpRegisters(image, profile(image)));
  // The independently assembled harness sets sentinels, clobbers R13/R14,
  // longjmps and checks the values. It fails with the upstream routine.
  await assert.rejects(run(before, [], { timeout: 15_000 }), /退出：1/);
  await run(after, [], { timeout: 15_000 });
});
test('Windows software preparation keeps the SDK original intact and repairs corrupted copies', async t => {
  const sdk = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-tcg-'));
  t.after(() => fs.rm(sdk, { recursive: true, force: true }));
  const source = path.join(sdk, 'emulator', relative); await fs.mkdir(path.dirname(source), { recursive: true }); await fs.writeFile(source, original);
  const runtime = new WindowsSoftwareRuntime({ sdk, emulator: path.join(sdk, 'emulator', 'emulator.exe') }, build);
  const [one, two] = await Promise.all([runtime.ensure(() => undefined), runtime.ensure(() => undefined)]);
  assert.equal(one, two); assert.notEqual(one, source); assert.deepEqual(await fs.readFile(source), original);
  assert.deepEqual(await fs.readFile(one), repaired);
  await fs.writeFile(one, 'damaged'); assert.equal(await runtime.ensure(() => undefined), one); assert.deepEqual(await fs.readFile(one), repaired);
  assert.ok(!(await fs.readdir(path.dirname(one))).some(name => name.endsWith('.part') || name.endsWith('.lock')));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(runtime.ensure(() => undefined, controller.signal), { name: 'AbortError' });
});
test('an unknown SDK downloads the exact validated software build with progress and reuses it', async t => {
  const sdk = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-tcg-download-'));
  t.after(() => fs.rm(sdk, { recursive: true, force: true }));
  const calls: string[] = []; const mocked = mockHttp(https, { [build.url]: { body: archive } }, calls); t.after(() => mocked.mock.restore());
  const runtime = new WindowsSoftwareRuntime({ sdk, emulator: path.join(sdk, 'emulator', 'emulator.exe') }, build);
  const messages: string[] = [];
  const file = await runtime.ensure(text => messages.push(text));
  assert.deepEqual(await fs.readFile(file), repaired); assert.equal(calls.length, 1);
  assert.ok(messages.some(text => text.includes('下载'))); assert.ok(messages.some(text => text.includes('解压')));
  assert.equal(await runtime.ensure(() => undefined), file); assert.equal(calls.length, 1);
  assert.equal(await fs.readFile(path.join(sdk, 'apk-preview-software-0.0.0', 'emulator', 'LICENSE'), 'utf8'), 'fixture license');
});
test('software build checksum or post-repair mismatch leaves no runnable partial file', async t => {
  const sdk = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-tcg-integrity-'));
  t.after(() => fs.rm(sdk, { recursive: true, force: true }));
  const mocked = mockHttp(https, { [build.url]: { body: archive } }); t.after(() => mocked.mock.restore());
  const runtime = { sdk, emulator: path.join(sdk, 'emulator', 'emulator.exe') };
  await assert.rejects(new WindowsSoftwareRuntime(runtime, { ...build, archiveSha256: '0'.repeat(64) }).ensure(() => undefined), /校验/);
  assert.deepEqual(await fs.readdir(sdk), []);
  const source = path.join(sdk, 'emulator', relative); await fs.mkdir(path.dirname(source), { recursive: true }); await fs.writeFile(source, original);
  await assert.rejects(new WindowsSoftwareRuntime(runtime, { ...build, patchedSha256: '0'.repeat(64) }).ensure(() => undefined), /修复校验/);
  assert.deepEqual(await fs.readFile(source), original);
  assert.deepEqual(await fs.readdir(path.dirname(source)), [path.basename(source)]);
});
