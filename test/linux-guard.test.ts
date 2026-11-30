import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { linuxGuardSha256, prepareLinuxGuard } from '../src/linux-guard';
import { run } from '../src/process';

const source = path.resolve(__dirname, '../../native/linux-x64/libapk-preview-nodump.so');
test('Linux guard copies only a verified library and supports runtime paths containing spaces', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk guard ')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const emulator = path.join(root, 'emulator');
  const before = { LD_PRELOAD: 'existing.so', LD_LIBRARY_PATH: '/existing' };
  const env = await prepareLinuxGuard(emulator, before, undefined, source);
  assert.equal(before.LD_PRELOAD, 'existing.so');
  assert.equal(env.LD_PRELOAD, 'libapk-preview-nodump.so existing.so');
  assert.ok(env.LD_LIBRARY_PATH?.startsWith(path.join(root, 'lib64') + path.delimiter));
  const file = path.join(root, 'lib64/libapk-preview-nodump.so');
  assert.equal(createHash('sha256').update(await fs.readFile(file)).digest('hex'), linuxGuardSha256);
  await fs.writeFile(file, 'damaged');
  await prepareLinuxGuard(emulator, {}, undefined, source);
  assert.equal(createHash('sha256').update(await fs.readFile(file)).digest('hex'), linuxGuardSha256);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(prepareLinuxGuard(emulator, {}, abort.signal, source), { name: 'AbortError' });
});
test('native guard prevents re-enabling core capture and survives exec before a real fatal signal', { skip: process.platform !== 'linux' || process.arch !== 'x64' }, async t => {
  if (spawnSync('cc', ['--version'], { stdio: 'ignore' }).status !== 0) { t.skip('native developer regression requires a C compiler'); return; }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk guard native ')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const code = path.join(root, 'probe.c'), executable = path.join(root, 'apk-preview-guard-probe');
  await fs.writeFile(code, `#include <sys/prctl.h>
#include <unistd.h>
#include <signal.h>
int main(int argc,char**argv) {
 if(prctl(PR_GET_DUMPABLE,0L,0L,0L,0L)!=0)return 70;
 if(prctl(PR_SET_DUMPABLE,1L,0L,0L,0L)!=0)return 71;
 if(prctl(PR_GET_DUMPABLE,0L,0L,0L,0L)!=0)return 72;
 if(argc==1){execl("/proc/self/exe",argv[0],"child",(char*)0);return 73;}
 raise(SIGSEGV);return 74;
}
`);
  await run('cc', ['-O2', '-o', executable, code]);
  const env = await prepareLinuxGuard(path.join(root, 'emulator'), { ...process.env, LD_PRELOAD: '', APK_PREVIEW_DUMP_GUARD_LOG: '1' }, undefined, source);
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((resolve, reject) => {
    const child = spawn(executable, [], { env, stdio: ['ignore', 'ignore', 'pipe'] }); let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; }); child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stderr }));
  });
  assert.equal(result.code, null); assert.equal(result.signal, 'SIGSEGV');
  assert.equal(result.stderr.split('[APK Preview no-dump] apk-preview-guard-probe').length - 1, 2);
});
