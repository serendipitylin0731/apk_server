import { test, mock } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import Module from 'node:module';
import https from 'node:https';
import type * as vscode from 'vscode';
import { componentFile, componentPath, components } from '../src/sdk';
import * as sdk from '../src/sdk';
import { host } from '../src/repository';
import { acquireLock } from '../src/io';
import { mockHttp, packageXml, repositoryXml, zip } from './helpers';
import type { RuntimeSetup } from '../src/setup';

test('system SDK candidates include environment and SDK-shaped PATH locations', () => {
  const home = os.homedir(), primary = path.join(home, 'explicit SDK'), secondary = path.join(home, 'alternate SDK');
  const fromPath = path.join(home, 'path SDK');
  const roots = sdk.systemSdkRoots({ ANDROID_HOME: primary, ANDROID_SDK_ROOT: secondary,
    PATH: [path.join(fromPath, 'platform-tools'), path.join(fromPath, 'emulator'), path.join(fromPath, 'build-tools', '35.0.1'), 'relative'].join(path.delimiter) }, home);
  assert.deepEqual(roots.slice(0, 2), [primary, secondary]);
  assert.equal(roots.filter(root => root === fromPath).length, 1);
  assert.ok(roots.every(root => path.isAbsolute(root)));
});

test('startup activation prepares Android before opening an APK, including in an empty window', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk activation '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const external = path.join(root, 'Android SDK'), global = path.join(root, 'global'), selected = path.join(root, 'chosen');
  const abi = host().abi;
  const sdkRoots = mock.method(sdk, 'systemSdkRoots', () => [external]); t.after(() => sdkRoots.mock.restore());
  const manifest = require('../../package.json');
  assert.ok(manifest.activationEvents.includes('onStartupFinished'));
  assert.ok(manifest.contributes.commands.some((c: { command: string }) => c.command === 'apkPreview.prepareRuntime'));

  type Uri = { scheme: string; fsPath: string };
  const file = (fsPath: string): Uri => ({ scheme: 'file', fsPath });
  const commands = new Map<string, () => Promise<void>>();
  const settings = new Map<string, string | number>(), state = new Map<string, unknown>();
  const folders: string[] = [], messages: string[] = [], errors: string[] = [], reports: unknown[] = [];
  let pick: (value?: Uri[]) => void = () => {};
  let picking: Promise<void>, opened: () => void;
  const nextPicker = () => { picking = new Promise<void>(resolve => { opened = resolve; }); };
  const disposable = { dispose() {} };
  const focusListeners = new Set<(state: { focused: boolean }) => void>();
  let waitingForFocus: (() => void) | undefined;
  const stateOfWindow = { focused: true };
  const api = {
    Uri: { file }, ProgressLocation: { Notification: 15 },
    window: {
      state: stateOfWindow,
      onDidChangeWindowState: (listener: (state: { focused: boolean }) => void) => {
        focusListeners.add(listener); waitingForFocus?.();
        return { dispose: () => focusListeners.delete(listener) };
      },
      createOutputChannel: () => ({ ...disposable, appendLine() {} }),
      registerCustomEditorProvider: () => disposable,
      showOpenDialog: (options: { title: string; canSelectFolders: boolean }) => {
        assert.equal(options.canSelectFolders, true);
        folders.push(options.title); opened();
        return new Promise<Uri[] | undefined>(resolve => { pick = resolve; });
      },
      showInformationMessage: async (title: string, ..._args: unknown[]) => { messages.push(title); return title === '下载 Android 运行环境' ? '同意许可并下载' : undefined; },
      showErrorMessage: async (msg: string) => { errors.push(msg); },
      withProgress: (_options: unknown, run: (r: unknown, t: unknown) => Promise<unknown>) => run({ report: (value: unknown) => reports.push(value) }, { onCancellationRequested: () => disposable })
    },
    workspace: { isTrusted: true, getConfiguration: () => ({ get: (k: string, fallback: unknown) => settings.get(k) ?? fallback }),
      onDidChangeConfiguration: () => disposable },
    commands: { registerCommand: (key: string, run: () => Promise<void>) => { commands.set(key, run); return disposable; } }
  };
  const loader = Module as unknown as { _load: (id: string, ...args: unknown[]) => unknown };
  const original = loader._load;
  const hook = mock.method(loader, '_load', function (this: unknown, id: string, ...args: unknown[]) {
    return id === 'vscode' ? api : original.call(this, id, ...args);
  });
  let extension: typeof import('../src/extension');
  try { extension = require('../src/extension'); } finally { hook.mock.restore(); }

  const activate = (): RuntimeSetup => {
    const subscriptions: { dispose(): void }[] = [];
    extension.activate({ globalStorageUri: file(global), globalState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => state.set(k, v) },
      subscriptions } as unknown as vscode.ExtensionContext);
    return subscriptions.find(s => 'forPreview' in s) as RuntimeSetup;
  };
  const archive = zip({ [abi + '/system.img']: 'system' });
  const imageRepo = 'https://dl.google.com/android/repository/sys-img/google_apis/';
  const urls: string[] = [];
  const network = mockHttp(https, {
    [imageRepo + 'sys-img2-3.xml']: { body: repositoryXml([packageXml('system-images;android-35;google_apis;' + abi, 'only-image.zip', archive)]) },
    [imageRepo + 'only-image.zip']: { body: archive }
  }, urls); t.after(() => network.mock.restore());

  nextPicker();
  let setup = activate();
  await picking!;
  assert.match(folders[0], /ADB.*Emulator.*Build Tools.*镜像/);
  pick(); await setup.start();
  await assert.rejects(setup.forPreview(new AbortController().signal), /准备已取消.*命令面板/);
  assert.deepEqual(urls, []); assert.equal(state.has('runtime-directory'), false);
  await assert.rejects(fs.stat(global), { code: 'ENOENT' });
  assert.equal(folders.length, 1);

  for (const kind of components.filter(k => k !== 'system-images')) {
    const dir = path.join(external, componentPath(kind, 35, abi, '35.0.0'));
    await fs.mkdir(dir, { recursive: true }); await fs.writeFile(path.join(dir, componentFile(kind)), kind, { mode: 0o755 });
  }
  nextPicker();
  const task = commands.get('apkPreview.prepareRuntime')!();
  await picking!;
  assert.match(folders[1], /缺少 Google APIs 系统镜像/); assert.deepEqual(urls, []);
  const abort = new AbortController();
  const cancelledPreview = setup.forPreview(abort.signal); abort.abort();
  await assert.rejects(cancelledPreview, { name: 'AbortError' });
  const preview = setup.forPreview(new AbortController().signal);
  assert.equal(commands.get('apkPreview.prepareRuntime')!(), task);
  pick([file(selected)]); await task;
  const ready = await preview;
  assert.ok(ready.sdk.startsWith(selected + path.sep));
  assert.equal(await fs.readFile(ready.adb, 'utf8'), 'platform-tools');
  assert.equal(await fs.readFile(path.join(ready.image, 'system.img'), 'utf8'), 'system');
  await assert.rejects(fs.stat(ready.avdHome), { code: 'ENOENT' });
  assert.equal(state.get('runtime-directory'), selected);
  assert.deepEqual(urls, [imageRepo + 'sys-img2-3.xml', imageRepo + 'only-image.zip']);
  assert.ok(reports.length); assert.equal(messages.filter(v => v === '下载 Android 运行环境').length, 1);

  setup.dispose(); setup = activate();
  assert.deepEqual(await setup.forPreview(new AbortController().signal), ready);
  assert.equal(folders.length, 2); assert.equal(urls.length, 2);

  await t.test('an inactive window rechecks after focus and waits for an ongoing shared SDK migration', async () => {
    setup.dispose(); state.clear(); stateOfWindow.focused = false;
    const waiting = new Promise<void>(resolve => { waitingForFocus = resolve; });
    setup = activate(); await waiting; waitingForFocus = undefined;
    assert.equal(folders.length, 2);
    const target = path.join(global, 'runtime', `${process.platform}-${process.arch}-api35`);
    const release = await acquireLock(target + '.lock');
    try {
      stateOfWindow.focused = true;
      for (const listener of focusListeners) { listener(stateOfWindow); }
      // The folder picker must stay closed throughout the other writer's copy.
      await new Promise(resolve => setTimeout(resolve, 700));
      assert.equal(folders.length, 2);
      await fs.cp(ready.sdk, path.join(target, 'sdk'), { recursive: true });
    } finally { await release(); }
    const shared = await setup.forPreview(new AbortController().signal);
    assert.equal(shared.sdk, path.join(target, 'sdk'));
    assert.equal(urls.length, 2); assert.equal(folders.length, 2); assert.equal(focusListeners.size, 0);
    await fs.rm(target, { recursive: true });
  });
  await t.test('closing an old download prompt picks up the SDK another window finished', async () => {
    setup.dispose(); state.clear(); nextPicker();
    setup = activate(); await picking!;
    // Simulate the other window persisting its selected directory.
    state.set('runtime-directory', selected); pick();
    assert.deepEqual(await setup.forPreview(new AbortController().signal), ready);
    assert.equal(urls.length, 2); assert.equal(folders.length, 3);
  });

  const systemImage = path.join(external, componentPath('system-images', 35, abi));
  await fs.mkdir(systemImage, { recursive: true }); await fs.writeFile(path.join(systemImage, 'system.img'), 'existing');
  state.clear(); setup.dispose(); setup = activate();
  const existing = await setup.forPreview(new AbortController().signal);
  assert.equal(existing.sdk, external); assert.ok(existing.androidHome.startsWith(global + path.sep));
  assert.equal(folders.length, 3); assert.equal(urls.length, 2); assert.deepEqual(errors, []);
  setup.dispose(); await extension.deactivate();
});
