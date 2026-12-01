import { test, mock } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import https from 'node:https';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import net from 'node:net';
import { parseRepository, host, selectPackages } from '../src/repository';
import { Provisioner, createAvd } from '../src/provision';
import { extractZip, safeZipPath } from '../src/zip';
import { AndroidSession, parseBadging, profiles, shellQuote } from '../src/android';
import { run } from '../src/process';
import * as softwareBoot from '../src/software-boot';
import * as linuxGuard from '../src/linux-guard';
import { mockHttp, packageXml, repositoryXml, zip } from './helpers';

test('repository selects stable packages and the right CPU / OS archive', () => {
  const body = Buffer.from('x');
  const xml = repositoryXml([
    packageXml('emulator', 'emulator-linux_x64.zip', body).replace('<archive>', '<archive><host-os>linux</host-os>'),
    packageXml('emulator', 'emulator-windows_x64.zip', body).replace('<archive>', '<archive><host-os>windows</host-os>'),
    packageXml('emulator', 'emulator-darwin_aarch64.zip', body).replace('<archive>', '<archive><host-os>macosx</host-os>'),
    packageXml('emulator', 'preview.zip', body, '<revision><preview>1</preview></revision>')
  ]);
  const linux = parseRepository(xml, 'https://dl.google.com/android/repository/repository2-3.xml', 'linux', 'x64');
  assert.equal(linux.length, 1); assert.ok(linux[0].url.endsWith('linux_x64.zip'));
  const mac = parseRepository(xml, 'https://dl.google.com/android/repository/repository2-3.xml', 'darwin', 'arm64'); assert.equal(mac.length, 1); assert.ok(mac[0].url.includes('aarch64'));
  const windows = parseRepository(xml, 'https://dl.google.com/android/repository/repository2-3.xml', 'win32', 'x64');
  assert.equal(windows.length, 1); assert.ok(windows[0].url.endsWith('emulator-windows_x64.zip'));
  assert.deepEqual(host('win32', 'x64'), { os: 'windows', abi: 'x86_64', arm: false });
  assert.throws(() => host('linux', 'arm64'), /暂不支持/);
  assert.throws(() => parseRepository('<!DOCTYPE x><sdk/>', 'https://dl.google.com/'), /外部实体/);
  assert.throws(() => selectPackages([], [], 35, 'x86_64'), /没有完整/);
});
test('automatic provisioning downloads, verifies, extracts and creates AVD without Java or SDK', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-provision-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const abi = host().abi; const base = 'https://dl.google.com/android/repository/'; const images = base + 'sys-img/google_apis/';
  const archives = [zip({ [`platform-tools/adb${suffix}`]: 'adb' }), zip({ [`emulator/emulator${suffix}`]: 'emulator' }), zip({ [`android-15/aapt2${suffix}`]: 'aapt2' }), zip({ [`${abi}/system.img`]: 'system-image', [`${abi}/kernel-ranchu`]: 'kernel' })];
  const repository = repositoryXml([packageXml('platform-tools', 'platform.zip', archives[0]), packageXml('emulator', host().arm ? 'emu-aarch64.zip' : 'emu-x64.zip', archives[1]), packageXml('build-tools;35.0.0', 'build.zip', archives[2])]);
  const imageRepo = repositoryXml([packageXml(`system-images;android-35;google_apis;${abi}`, 'image.zip', archives[3])]);
  const calls: string[] = [];
  const mocked = mockHttp(https, {
    [base + 'repository2-3.xml']: { body: repository }, [images + 'sys-img2-3.xml']: { body: imageRepo },
    [base + 'platform.zip']: { body: archives[0] }, [base + (host().arm ? 'emu-aarch64.zip' : 'emu-x64.zip')]: { body: archives[1] },
    [base + 'build.zip']: { body: archives[2] }, [images + 'image.zip']: { body: archives[3] }
  }, calls); t.after(() => mocked.mock.restore());
  let consents = 0;
  const provision = new Provisioner(root, async (packages, total) => { consents++;
    if (consents === 1) { assert.equal(packages.length, 4); assert.equal(total, archives.reduce((n, b) => n + b.length, 0)); }
    else { assert.deepEqual(packages.map(p => p.packagePath), ['emulator']); assert.equal(total, archives[1].length); }
    return true; });
  const runtime = await provision.ensure(35, () => undefined);
  assert.equal(await fs.readFile(runtime.adb, 'utf8'), 'adb'); assert.equal(await fs.readFile(runtime.aapt2, 'utf8'), 'aapt2');
  assert.ok((await fs.stat(runtime.emulator)).isFile(), 'emulator/emulator must resolve to the executable, not the containing directory');
  assert.equal(await fs.readFile(runtime.emulator, 'utf8'), 'emulator');
  assert.match(await fs.readFile(path.join(runtime.avdHome, runtime.avd + '.avd/config.ini'), 'utf8'), /image.sysdir.1=/);
  const cached = await provision.ensure(35, () => undefined); assert.deepEqual(cached, runtime); assert.equal(consents, 1); assert.equal(calls.length, 6);
  await t.test('missing or invalid installation records recover the complete SDK without network access', async () => {
    const marker = path.join(path.dirname(runtime.sdk), 'ready.json');
    await fs.rm(marker);
    assert.deepEqual(await provision.ensure(35, () => undefined), runtime);
    await fs.writeFile(marker, '{interrupted');
    assert.deepEqual(await provision.ensure(35, () => undefined), runtime);
    assert.equal(calls.length, 6); assert.equal(consents, 1);
    assert.equal(JSON.parse(await fs.readFile(marker, 'utf8')).sdk, runtime.sdk);
  });
  await t.test('device initialization errors preserve the SDK and never trigger another download', async () => {
    const config = path.join(runtime.avdHome, runtime.avd + '.avd/config.ini');
    await fs.rm(config); await fs.mkdir(config);
    await assert.rejects(provision.ensure(35, () => undefined), error => ['EISDIR', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? ''));
    assert.equal(calls.length, 6); assert.equal(consents, 1);
    assert.equal(await fs.readFile(runtime.adb, 'utf8'), 'adb');
    await fs.rm(config, { recursive: true }); await provision.ensure(35, () => undefined);
    assert.equal(calls.length, 6);
  });
  await t.test('shared storage adopts the installed SDK and works offline across projects and new plugin instances', async () => {
    const shared = path.join(root, 'plugin persistent storage', 'runtime');
    const offlineConsent = async () => { throw new Error('A cached runtime must not request a download'); };
    const messages: string[] = [];
    const migrated = await new Provisioner(root, offlineConsent, shared).ensure(35, text => messages.push(text));
    assert.ok(migrated.sdk.startsWith(shared + path.sep));
    assert.notEqual(migrated.sdk, runtime.sdk);
    assert.equal(await fs.readFile(migrated.adb, 'utf8'), 'adb');
    assert.equal(await fs.readFile(runtime.adb, 'utf8'), 'adb', 'the previous SDK remains intact');
    assert.ok(messages.some(text => text.includes('无需联网')));
    const other = path.join(root, 'other workspace'); await fs.mkdir(other);
    const loaded = await Promise.all([
      new Provisioner(other, offlineConsent, shared).ensure(35, () => undefined),
      new Provisioner(other, offlineConsent, shared).ensure(35, () => undefined)
    ]);
    for (const item of loaded) { assert.deepEqual(item, migrated); }
    assert.equal(calls.length, 6); assert.equal(consents, 1);
    await assert.rejects(fs.stat(path.join(other, '.apk_server')), { code: 'ENOENT' });
    const ready = JSON.parse(await fs.readFile(path.join(shared, `${process.platform}-${process.arch}-api35/ready.json`), 'utf8'));
    assert.equal(ready.sdk, migrated.sdk);
    if (process.platform !== 'win32') {
      await fs.symlink(path.basename(runtime.adb), path.join(path.dirname(runtime.adb), 'adb-link'));
      const destination = path.join(root, 'second shared directory');
      const copied = await new Provisioner(root, offlineConsent, destination).ensure(35, () => undefined);
      assert.equal(await fs.readlink(path.join(path.dirname(copied.adb), 'adb-link')), path.basename(runtime.adb));
    }
    const controller = new AbortController(); const cancelledRoot = path.join(root, 'cancelled migration');
    await assert.rejects(new Provisioner(root, offlineConsent, cancelledRoot).ensure(35, text => { if (text.includes('无需联网')) { controller.abort(); } }, controller.signal), { name: 'AbortError' });
    await assert.rejects(fs.stat(path.join(cancelledRoot, `${process.platform}-${process.arch}-api35.installing`)), { code: 'ENOENT' });
    assert.equal(await fs.readFile(runtime.adb, 'utf8'), 'adb');
    assert.equal(calls.length, 6);
  });
  await t.test('switching Android API reuses managed host tools and requests only the new image', async () => {
    const inventory = await provision.inspect(34);
    assert.deepEqual(inventory.missing, ['system-images']);
    assert.equal(inventory.installed.emulator, path.dirname(runtime.emulator));
    assert.equal(calls.length, 6); assert.equal(consents, 1);
  });
  await t.test('repair downloads only the damaged component and preserves the virtual device', async () => {
    const userdata = path.join(runtime.avdHome, runtime.avd + '.avd', 'userdata-marker'); await fs.writeFile(userdata, 'existing');
    await fs.rm(runtime.emulator); await fs.mkdir(runtime.emulator);
    const rebuilt = await provision.ensure(35, () => undefined);
    assert.ok((await fs.stat(rebuilt.emulator)).isFile());
    assert.equal(consents, 2); assert.equal(calls.length, 8);
    assert.equal(await fs.readFile(userdata, 'utf8'), 'existing');
  });
});
test('ZIP extraction preserves supported file metadata and rejects unsafe paths', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-zip-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files: Record<string, string> = { 'bin/tool': 'executable' };
  if (process.platform !== 'win32') { files['bin/alias'] = 'tool'; }
  const archive = path.join(root, 'runtime.zip'); await fs.writeFile(archive, zip(files, { 'bin/tool': 0o100755, 'bin/alias': 0o120777 }));
  const out = path.join(root, 'out'); await extractZip(archive, out);
  assert.equal(await fs.readFile(path.join(out, 'bin/tool'), 'utf8'), 'executable');
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(path.join(out, 'bin/tool'))).mode & 0o777, 0o755);
    assert.equal(await fs.readlink(path.join(out, 'bin/alias')), 'tool');
  }
  for (const name of ['../escape', '/absolute', 'a/../../escape', 'C:/Windows', 'a\\..\\escape']) { assert.throws(() => safeZipPath(out, name)); }
  const bad = path.join(root, 'bad.zip'); await fs.writeFile(bad, zip({ 'bin/alias': '../../escape' }, { 'bin/alias': 0o120777 }));
  await assert.rejects(extractZip(bad, path.join(root, 'bad')), /超出解压目录/);
});
test('recreating an AVD preserves an expanded partition required by its snapshot', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-partition-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtime = { sdk: root, adb: '', emulator: '', aapt2: '', image: root, avd: 'preview', avdHome: root, androidHome: path.join(root, 'home'), api: 35, abi: 'x86_64' };
  const avd = path.join(root, 'preview.avd'), snapshot = path.join(avd, 'snapshots/default_boot'); await fs.mkdir(snapshot, { recursive: true });
  await fs.writeFile(path.join(avd, 'config.ini'), 'disk.dataPartition.size=4G\n');
  await fs.writeFile(path.join(snapshot, 'hardware.ini'), 'disk.dataPartition.size = 6g\n');
  await createAvd(runtime); assert.match(await fs.readFile(path.join(avd, 'config.ini'), 'utf8'), /disk.dataPartition.size=6g/);
  await fs.writeFile(path.join(avd, 'hardware-qemu.ini'), 'disk.dataPartition.size = 8589934592\n');
  await createAvd(runtime); assert.match(await fs.readFile(path.join(avd, 'config.ini'), 'utf8'), /disk.dataPartition.size=8589934592/);
});
test('APK metadata and display modes use real Android package and tablet density', () => {
  assert.deepEqual(parseBadging("package: name='com.example.app' versionCode='2' versionName='1.2'\napplication-label:'Example'\nlaunchable-activity: name='com.example.app.Main'"), { packageName: 'com.example.app', activity: 'com.example.app.Main', version: '1.2', label: 'Example' });
  assert.throws(() => parseBadging("package: name='com.example.app'"), /Activity/);
  assert.equal(profiles.phone.rotation, '0'); assert.equal(profiles.tablet.rotation, '1');
  assert.ok(1200 * 160 / Number(profiles.tablet.density) >= 600);
  assert.equal(shellQuote("a'$(id)"), "'a'\\''$(id)'");
});
test('child command execution supports cancellation, timeout, and nonzero exits', async () => {
  const mocked = mock.method(childProcess, 'spawn', ((_file: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: () => void };
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => { queueMicrotask(() => child.emit('close', null)); };
    queueMicrotask(() => {
      if (args[0] === 'ok') { child.stdout.write('ok'); child.emit('close', 0); }
      if (args[0] === 'fail') { child.stderr.write('failure'); child.emit('close', 1); }
    });
    return child;
  }) as unknown as typeof childProcess.spawn);
  try {
    assert.equal((await run('fake-adb', ['ok'])).toString(), 'ok');
    await assert.rejects(run('fake-adb', ['fail']), /failure/);
    await assert.rejects(run('fake-adb', ['wait'], { timeout: 20 }), /超时/);
    const controller = new AbortController(); const pending = run('fake-adb', ['wait'], { signal: controller.signal }); controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
  } finally { mocked.mock.restore(); }
});
test('Android session boots in software mode, installs, switches versions and handles input without rebooting', async t => {
  const guard = mock.method(linuxGuard, 'prepareLinuxGuard', async (_file: string, env: NodeJS.ProcessEnv) => env);
  t.after(() => guard.mock.restore());
  const bootProfile = mock.method(softwareBoot, 'prepareSoftwareBoot', async () => 'software-ramdisk.img');
  t.after(() => { bootProfile.mock.restore(); });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-session-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const avdHome = path.join(root, 'avd'); await fs.mkdir(path.join(avdHome, 'preview.avd'), { recursive: true });
  const runtime = { sdk: root, adb: 'fixture-adb', emulator: 'fixture-emulator', aapt2: 'fixture-aapt2', image: root, avd: 'preview', avdHome, androidHome: root, api: 35, abi: 'x86_64' };
  class Child extends EventEmitter {
    stdout = new PassThrough(); stderr = new PassThrough(); exitCode: number | null = null; signalCode: NodeJS.Signals | null = null;
    finish(code = 0) { this.exitCode = code; this.emit('close', code); }
    kill() { this.finish(); return true; }
  }
  let offlineMessage = '';
  let emulator: Child | undefined; let launches = 0; let installs = 0; let forcedDowngrade = false; let activityStarts = 0;
  const commands: string[][] = [];
  const png = Buffer.alloc(24); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png); png.writeUInt32BE(720, 16); png.writeUInt32BE(1280, 20);
  const spawned = mock.method(childProcess, 'spawn', ((file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    const child = new Child(); commands.push([file, ...args]);
    queueMicrotask(() => {
      if (file === 'fixture-aapt2') { child.stdout.write("package: name='com.example.app' versionName='1'\nlaunchable-activity: name='com.example.app.Main'\n"); }
      else if (file === 'fixture-emulator') {
        if (args.includes('-accel-check')) { child.stderr.write('No KVM available'); child.finish(1); return; }
        launches++; emulator = child; assert.equal(options.env.ANDROID_I_WANT_MY_TCG, 'yes'); assert.ok(args.includes('off')); return;
      } else if (file === 'fixture-adb') {
        if (offlineMessage && args.includes('screencap')) { child.stderr.write(offlineMessage); offlineMessage = ''; child.finish(1); return; }
        if (args.some(arg => arg.includes('setprop pm.dexopt.'))) child.stdout.write('skip\n');
        else if (args.includes('getprop')) child.stdout.write('1\n');
        else if (args.includes('pm') && args.includes('path')) child.stdout.write('package:/data/app/example/base.apk\n');
        else if (args.includes('sha256sum')) child.stdout.write('f'.repeat(64) + '  /data/app/example/base.apk\n');
        else if (args.includes('install')) {
          installs++;
          if (installs === 2 && !forcedDowngrade) { forcedDowngrade = true; child.stderr.write('INSTALL_FAILED_VERSION_DOWNGRADE'); child.finish(1); return; }
          child.stdout.write('Success\n');
        } else if (args.includes('uninstall')) child.stdout.write('Success\n');
        else if (args.includes('screencap')) child.stdout.write(png);
        else if (args.includes('am')) child.stdout.write(++activityStarts === 1 ? 'Status: timeout\n' : 'Status: ok\n');
        else if (args.includes('dumpsys')) {
          if (!args.includes('displays')) { child.stderr.write('Foreground focus is exposed by the display dump'); child.finish(1); return; }
          child.stdout.write('mCurrentFocus=Window{456 u0 com.android.permissioncontroller/.GrantPermissionsActivity}\nmFocusedApp=ActivityRecord{123 u0 com.example.app/com.example.app.Main}\n');
        }
        else if (args.includes('emu')) emulator?.finish();
      }
      child.finish();
    });
    return child;
  }) as unknown as typeof childProcess.spawn);
  const ports = mock.method(net, 'createServer', (() => {
    const server = new EventEmitter() as EventEmitter & { listen: (port: number, host: string, callback: () => void) => void; address: () => { port: number }; close: (callback: () => void) => void };
    let port = 0; server.listen = (value, _host, callback) => { port = value || 45000; callback(); }; server.address = () => ({ port }); server.close = callback => callback(); return server;
  }) as unknown as typeof net.createServer);
  t.after(() => { spawned.mock.restore(); ports.mock.restore(); });
  const session = new AndroidSession(runtime, { acceleration: 'auto', bootTimeoutSeconds: 60 }, () => undefined);
  t.after(() => session.stop());
  const messages: string[] = [];
  const signal = new AbortController().signal;
  await session.start('v1.apk', 'phone', text => messages.push(text), signal);
  for (const message of ['error: device offline', 'adb: device offline']) {
    offlineMessage = message;
    assert.deepEqual(await session.frame(), png);
  }
  assert.ok(commands.some(args => args.includes('wait-for-device')));
  assert.equal(launches, 1);
  await session.input({ type: 'tap', x: 10, y: 20 }, { width: 720, height: 1280 });
  const screen = { width: 720, height: 1280 };
  const wheel = { type: 'wheel', x: 100, y: 200, deltaX: 0, deltaY: 40 };
  await Promise.all([session.input(wheel, screen), session.input({ ...wheel, deltaX: 48, deltaY: 56 }, screen)]);
  const wheelCommands = () => commands.filter(args => args.includes('scroll')).map(args => args.slice(args.indexOf('mouse')));
  assert.deepEqual(wheelCommands(), [['mouse', 'scroll', '100', '200', '--axis', 'HSCROLL,0.5', '--axis', 'VSCROLL,-1']]);
  await assert.rejects(session.input({ ...wheel, deltaY: NaN }, screen), /滚动距离/);
  const startTyping = commands.length;
  await Promise.all([
    session.input({ type: 'text', text: 'tick' }, screen),
    session.input({ type: 'text', text: 'et' }, screen),
    session.input({ type: 'key', key: 'ArrowLeft' }, screen),
    session.input({ type: 'text', text: '1' }, screen)
  ]);
  assert.deepEqual(commands.slice(startTyping).map(args => args.slice(-2)), [['text', "'ticket'"], ['keyevent', '21'], ['text', "'1'"]]);
  await Promise.all([
    session.input({ type: 'pointer', phase: 'down', x: 20, y: 500 }, screen),
    session.input({ type: 'pointer', phase: 'move', x: 20, y: 464 }, screen),
    session.input({ type: 'pointer', phase: 'move', x: 20, y: 279.7 }, screen),
    session.input({ type: 'pointer', phase: 'up', x: 20, y: 272 }, screen)
  ]);
  const motions = () => commands.filter(args => args.includes('motionevent')).map(args => args.slice(args.indexOf('motionevent') + 1));
  assert.deepEqual(motions(), [['DOWN', '20', '500'], ['MOVE', '20', '280'], ['UP', '20', '272']]);
  await session.input({ type: 'pointer', phase: 'down', x: 22, y: 23 }, screen);
  await session.input(wheel, screen);
  assert.equal(wheelCommands().length, 1, 'wheel input must not interrupt a touch gesture');
  await session.cancelTouch();
  await session.input({ type: 'pointer', phase: 'up', x: 22, y: 23 }, screen);
  assert.deepEqual(motions().at(-1), ['CANCEL']);
  await session.input({ type: 'swipe', x: 10, y: 20, x2: 300, y2: 600, duration: 304.72 }, screen);
  assert.ok(commands.some(args => args.includes('swipe') && args.at(-1) === '305'));
  await session.input({ type: 'text', text: "$(id)'" }, { width: 720, height: 1280 });
  await session.start('v2.apk', 'tablet', text => messages.push(text), signal);
  assert.equal(launches, 1); assert.equal(installs, 3); assert.ok(messages.some(text => text.includes('重置')));
  const displayCommands = commands.filter(args => args.includes('wm')).length;
  await session.start('v2.apk', 'tablet', text => messages.push(text), signal, 'f'.repeat(64));
  assert.equal(installs, 3, 'identical installed APK must skip package installation');
  assert.equal(commands.filter(args => args.includes('wm')).length, displayCommands, 'unchanged screen profile must not restart display configuration');
  assert.ok(!commands.some(args => args.includes('force-stop')), 'reopening identical content must preserve the running app');
  await session.start('changed.apk', 'tablet', text => messages.push(text), signal, 'e'.repeat(64));
  assert.equal(installs, 4, 'same package with changed content must still install');
  if (process.platform === 'linux') {
    assert.ok(commands.some(args => args.includes('-ramdisk') && args.includes('software-ramdisk.img')));
    assert.ok(commands.some(args => args.includes('root')), 'software boot configures only its private guest');
    assert.ok(commands.some(args => args.some(arg => arg.includes('setprop pm.dexopt.first-boot skip'))));
  }
  assert.ok(messages.some(text => text.includes('等待应用窗口')), 'a slow launch must wait for the app window instead of failing immediately');
  assert.ok(commands.some(args => args.includes('dumpsys') && args.includes('window')));
  assert.ok(commands.some(args => args.includes('density') && args.includes('240')));
  assert.ok(commands.some(args => args.includes('user-rotation') && args.includes('lock') && args.at(-1) === '1'));
  runtime.api = 30;
  await session.setMode('phone');
  await session.input({ type: 'wheel', x: 0, y: 0, deltaX: 0, deltaY: 144 }, screen);
  assert.ok(commands.some(args => args.slice(-7).join(' ') === 'touchscreen swipe 0 144 0 0 200'));
  assert.ok(commands.some(args => args.includes('set-user-rotation') && args.includes('lock') && args.at(-1) === '0'));
  assert.ok(commands.some(args => args.includes(shellQuote("$(id)'"))));
  assert.ok(commands.filter(args => args.includes('fixture-adb')).every(args => args[1] === '-P'));
  await session.stop(); assert.equal(emulator?.exitCode, 0);
});
