import { test, mock, TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import childProcess from 'node:child_process';
import net from 'node:net';
import { AndroidSession, AndroidOptions, isAccelerationFailure } from '../src/android';
import * as softwareBoot from '../src/software-boot';
import * as linuxGuard from '../src/linux-guard';
import * as memory from '../src/wsl-memory';

interface Scenario { wsl?: boolean; lowMemory?: boolean; probeCode?: number; hardwareFailure?: string; softwareFailure?: number; abortProbe?: boolean; abortCleanup?: boolean; consoleKillFails?: boolean; snapshotFailure?: boolean; nativeColdFallback?: boolean; snapshotDisplayFailure?: boolean }
async function fixture(t: TestContext, scenario: Scenario, acceleration: AndroidOptions['acceleration'] = 'auto', quickBoot?: boolean) {
  t.mock.method(memory, 'isWslHost', () => !!scenario.wsl);
  t.mock.method(memory, 'checkWslAdmission', () => {
    if (scenario.lowMemory) { throw new Error('WSL 预览内存保护：有效可用内存不足'); }
  });
  const limited = t.mock.method(memory, 'spawnLimitedEmulator', (file: string, args: string[], env: NodeJS.ProcessEnv) =>
    childProcess.spawn(file, args, { env, stdio: ['pipe', 'pipe', 'pipe'] }));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-acceleration-'));
  const avdHome = path.join(root, 'avd'); await fs.mkdir(path.join(avdHome, 'preview.avd'), { recursive: true });
  if (scenario.snapshotFailure || scenario.nativeColdFallback || scenario.snapshotDisplayFailure) { const snapshots = path.join(avdHome, 'preview.avd', 'snapshots', 'default_boot'); await fs.mkdir(snapshots, { recursive: true }); await fs.writeFile(path.join(snapshots, 'snapshot.pb'), 'fixture'); }
  const controller = new AbortController();
  const bootProfile = mock.method(softwareBoot, 'prepareSoftwareBoot', async () => undefined);
  const guard = mock.method(linuxGuard, 'prepareLinuxGuard', async (_file: string, env: NodeJS.ProcessEnv) => env);
  t.after(() => guard.mock.restore());
  class Child extends EventEmitter {
    pid = 12345;
    stdout = new PassThrough(); stderr = new PassThrough(); exitCode: number | null = null; signalCode: NodeJS.Signals | null = null;
    finish(code = 0) { this.exitCode = code; this.emit('close', code); }
    kill() { this.finish(); return true; }
  }
  const calls: string[][] = [];
  const launches: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  let emulator: Child | undefined;
  const spawned = mock.method(childProcess, 'spawn', ((file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    const child = new Child(); calls.push([file, ...args]);
    queueMicrotask(() => {
      if (file.toLowerCase().endsWith('taskkill.exe')) { emulator?.finish(); }
      else if (file === 'fixture-aapt2.exe') { child.stdout.write("package: name='com.example.app' versionName='1'\nlaunchable-activity: name='com.example.app.Main'\n"); }
      else if (file === 'fixture-emulator.exe') {
        if (args.includes('-accel-check')) {
          if (scenario.abortProbe) { controller.abort(); return; }
          child.stdout.write(`accel:\n${scenario.probeCode ?? 0}\nWindows Hypervisor Platform check\naccel\n`);
        } else {
          launches.push({ args: [...args], env: { ...options.env } }); emulator = child;
          if (scenario.snapshotFailure && !args.includes('-no-snapshot-load')) { child.stderr.write('Snapshot restore failed: invalid saved state'); child.finish(1); }
          if (scenario.nativeColdFallback) { child.stderr.write('Failed to load snapshot default_boot\nThe emulator is performing a cold boot'); }
          if (args.at(-1) === 'on' && scenario.hardwareFailure) { child.stderr.write(scenario.hardwareFailure); child.finish(1); }
          if (args.at(-1) === 'off' && scenario.softwareFailure) { child.finish(scenario.softwareFailure); }
          return;
        }
      } else if (file === 'fixture-adb.exe') {
        if (args.includes('getprop')) {
          if (emulator?.exitCode !== null) { child.stderr.write('device offline'); child.finish(1); return; }
          child.stdout.write('1\n');
        } else if (args.includes('install')) { child.stdout.write('Success\n'); }
        else if (args.includes('am')) { child.stdout.write('Status: ok\n'); }
        else if (args.includes('screencap')) {
          if (scenario.snapshotDisplayFailure && !launches.at(-1)?.args.includes('-no-snapshot')) {
            child.stderr.write('display capture interrupted after snapshot'); child.finish(1); return;
          }
          child.stdout.write(Buffer.from('89504e470d0a1a0a', 'hex'));
        }
        else if (args.includes('emu')) {
          if (scenario.consoleKillFails) { child.stderr.write('device offline'); child.finish(1); return; }
          emulator?.finish();
        }
        else if (args.includes('kill-server') && scenario.abortCleanup) { controller.abort(); }
      }
      child.finish();
    });
    return child;
  }) as unknown as typeof childProcess.spawn);
  let nextPort = 45000;
  const ports = mock.method(net, 'createServer', (() => {
    const server = new EventEmitter() as EventEmitter & { listen: (port: number, host: string, callback: () => void) => void; address: () => { port: number }; close: (callback: () => void) => void };
    let port = 0;
    server.listen = (value, _host, callback) => { port = value || nextPort++; callback(); };
    server.address = () => ({ port }); server.close = callback => callback(); return server;
  }) as unknown as typeof net.createServer);
  const runtime = { sdk: root, adb: 'fixture-adb.exe', emulator: 'fixture-emulator.exe', aapt2: 'fixture-aapt2.exe', image: root,
    avd: 'preview', avdHome, androidHome: root, api: 35, abi: 'x86_64' };
  const createSession = () => new AndroidSession(runtime, { acceleration, bootTimeoutSeconds: 60, quickBoot }, () => undefined);
  const session = createSession();
  t.after(async () => {
    try { await session.stop(); }
    finally { spawned.mock.restore(); ports.mock.restore(); bootProfile.mock.restore(); await fs.rm(root, { recursive: true, force: true }); }
  });
  const messages: string[] = [];
  return { session, createSession, limited, launches, calls, messages, signal: controller.signal,
    start: () => session.start('app.apk', 'phone', text => messages.push(text), controller.signal) };
}
test('auto uses software when a Windows probe reports unavailable despite exiting successfully', async t => {
  const f = await fixture(t, { probeCode: 12 }); await f.start();
  assert.equal(f.session.executionMode, 'software'); assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].args.at(-1), 'off'); assert.equal(f.launches[0].env.ANDROID_I_WANT_MY_TCG, 'yes');
});
test('auto retries a failed Windows hypervisor startup in software after cleaning its ADB server', async t => {
  const f = await fixture(t, { hardwareFailure: 'WHPX: failed to initialize hypervisor partition\n' }); await f.start();
  assert.equal(f.session.executionMode, 'software'); assert.equal(f.launches.length, 2);
  assert.equal(f.launches[0].args.at(-1), 'on'); assert.equal(f.launches[0].env.ANDROID_I_WANT_MY_TCG, undefined);
  assert.equal(f.launches[1].args.at(-1), 'off'); assert.equal(f.launches[1].env.ANDROID_I_WANT_MY_TCG, 'yes');
  assert.equal(f.launches[0].args[1], 'preview');
  assert.equal(f.launches[1].args[1], 'preview_software_v1', 'software must not consume hardware-generated CPU caches');
  const cleanup = f.calls.findIndex(args => args.includes('kill-server'));
  const secondStart = f.calls.map(args => args[0] === 'fixture-emulator.exe' && !args.includes('-accel-check')).lastIndexOf(true);
  assert.ok(cleanup >= 0 && cleanup < secondStart);
  assert.ok(f.messages.some(text => text.includes('自动切换软件兼容模式')));
  await f.session.stop(); assert.equal(f.calls.filter(args => args.includes('kill-server')).length, 2);
});
test('forced hardware mode preserves a hypervisor failure instead of silently changing mode', async t => {
  const f = await fixture(t, { hardwareFailure: 'WHPX: failed to initialize hypervisor\n' }, 'hardware');
  await assert.rejects(f.start(), /WHPX/); assert.equal(f.launches.length, 1); assert.equal(f.launches[0].args.at(-1), 'on');
});
test('explicit software mode works without probing or enabling an OS hypervisor', async t => {
  const f = await fixture(t, {}, 'software'); await f.start();
  assert.ok(!f.calls.some(args => args.includes('-accel-check'))); assert.equal(f.session.executionMode, 'software');
  assert.ok(f.launches[0].args.includes('-no-snapshot'), 'TCG must not attempt incompatible RAM snapshots');
});
test('an unsupported software runtime reports its native crash instead of retrying forever', async t => {
  const f = await fixture(t, { softwareFailure: 3221225477 }, 'software');
  await assert.rejects(f.start(), error => {
    assert.match((error as Error).message, /软件兼容模式未能启动/);
    assert.match((error as Error).message, process.platform === 'win32' ? /0xC0000005/ : /3221225477/);
    return true;
  });
  assert.equal(f.launches.length, 1);
});
test('cancelling an acceleration probe never starts an emulator', async t => {
  const f = await fixture(t, { abortProbe: true }); await assert.rejects(f.start(), { name: 'AbortError' }); assert.equal(f.launches.length, 0);
});
test('cancelling cleanup of a failed hardware attempt prevents the software retry', async t => {
  const f = await fixture(t, { hardwareFailure: 'WHPX: failed to initialize hypervisor\n', abortCleanup: true });
  await assert.rejects(f.start(), { name: 'AbortError' }); assert.equal(f.launches.length, 1);
});
test('unrelated startup errors do not trigger a misleading CPU fallback', async t => {
  const f = await fixture(t, { hardwareFailure: 'Could not load Qt platform plugin windows\n' });
  await assert.rejects(f.start(), /Qt/); assert.equal(f.launches.length, 1);
  assert.equal(isAccelerationFailure('ERROR: Could not load the GPU driver'), false);
});
test('unreachable emulator console still cleans up only the owned process tree', async t => {
  const f = await fixture(t, { consoleKillFails: true }, 'software'); await f.start(); await f.session.stop();
  const forced = f.calls.filter(args => args[0].toLowerCase().endsWith('taskkill.exe'));
  if (process.platform === 'win32') {
    assert.equal(forced.length, 1); assert.deepEqual(forced[0].slice(1), ['/PID', '12345', '/T', '/F']);
  } else { assert.equal(forced.length, 0); }
  assert.equal(f.session.executionMode, undefined);
});
test('Linux retries an unusable saved state as a cold boot without changing acceleration', { skip: process.platform !== 'linux' }, async t => {
  const f = await fixture(t, { snapshotFailure: true }); await f.start();
  assert.equal(f.launches.length, 2); assert.equal(f.launches[0].args.includes('-no-snapshot-load'), false);
  assert.equal(f.launches[1].args.includes('-no-snapshot-load'), true); assert.equal(f.session.executionMode, 'hardware');
  assert.ok(f.messages.some(text => text.includes('快照暂不可用')));
  assert.equal(f.calls.filter(args => args.includes('kill-server')).length, 1, 'old private ADB server is stopped before retry');
});
test('disabling Quick Boot forces cold boot and disables snapshot saving', async t => {
  const f = await fixture(t, {}, 'hardware', false); await f.start(); assert.ok(f.launches[0].args.includes('-no-snapshot'));
});
test('Linux lets the emulator finish its own cold fallback without an unnecessary restart', { skip: process.platform !== 'linux' }, async t => {
  const f = await fixture(t, { nativeColdFallback: true }); await f.start();
  assert.equal(f.launches.length, 1); assert.equal(f.session.executionMode, 'hardware');
  assert.ok(f.messages.some(text => text.includes('快照已失效')));
});

test('a restored device with a broken display cold boots and bypasses the bad snapshot on reopen', { skip: process.platform !== 'linux' }, async t => {
  const f = await fixture(t, { snapshotDisplayFailure: true });
  await f.start();
  assert.equal(f.session.canRecoverDisplay, true);
  await assert.rejects(f.session.frame(), /display capture interrupted/);
  await f.session.recoverDisplay(text => f.messages.push(text), f.signal);
  await f.start();
  assert.equal(f.session.canRecoverDisplay, false);
  assert.ok(await f.session.frame());
  assert.ok(f.launches[1].args.includes('-no-snapshot'));
  assert.ok(!f.launches[1].args.includes('-wipe-data'));
  await f.session.stop();
  const reopened = f.createSession();
  try {
    await reopened.prepareDevice('phone', () => undefined, f.signal);
    assert.ok(f.launches[2].args.includes('-no-snapshot'));
    assert.equal(reopened.canRecoverDisplay, false);
  } finally { await reopened.stop(); }
});

test('WSL low-memory refusal precedes all SDK processes and AVD work', async t => {
  const f = await fixture(t, { wsl: true, lowMemory: true });
  await assert.rejects(f.start(), /内存不足/);
  assert.deepEqual(f.calls, []);
  assert.equal(f.limited.mock.callCount(), 0);
});
test('WSL never retries a failed protected snapshot or acceleration launch outside its service', async t => {
  for (const scenario of [{ snapshotFailure: true }, { hardwareFailure: 'KVM: failed to initialize' }]) {
    await t.test(Object.keys(scenario)[0], async t => {
      const f = await fixture(t, { wsl: true, ...scenario }, 'auto', true);
      await assert.rejects(f.start(), /WSL/);
      assert.equal(f.launches.length, 1);
      assert.equal(f.limited.mock.callCount(), 1);
      assert.equal(f.session.canRecoverDisplay, false);
    });
  }
});
