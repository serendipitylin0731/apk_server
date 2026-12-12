import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import Module from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type * as vscode from 'vscode';
import type { LocalState } from '../src/local-apk';
import { zip } from './helpers';

interface State { type: 'state'; engine: string; ready: boolean; mode: string; local?: LocalState; source?: {name: string}; error?: string }
interface Document { type: 'localDocument'; page: string; scripts: boolean }
type Message = State | Document | { type: 'progress' };
const file = (fsPath: string) => ({ fsPath, path: fsPath, scheme: 'file', toString: () => pathToFileURL(fsPath).href });

test('default custom editor loads packaged web pages locally, preserves orientation and resets script permissions for each APK', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-local-editor-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const manifest = (label: string) => `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="example.local" android:versionName="1.2"><application android:label="${label}"/></manifest>`;
  const nested = zip({
    'demo/web/index.html': '<main>Nested home</main><script src="/app.js"></script>',
    'demo/web/help.html': '<p>Nested help</p>',
    'demo/web/app.js': 'document.title="packaged script";'
  });
  const first = file(path.join(root, 'first.apk')), second = file(path.join(root, 'second.apk')), native = file(path.join(root, 'native.apk'));
  await fs.writeFile(first.fsPath, zip({ 'AndroidManifest.xml': manifest('First'), 'assets/chaquopy/app.imy': nested }));
  await fs.writeFile(second.fsPath, zip({ 'AndroidManifest.xml': manifest('Second'), 'assets/www/index.html': '<main>Second page</main>' }));
  await fs.writeFile(native.fsPath, zip({ 'AndroidManifest.xml': manifest('Native'), 'lib/arm64-v8a/libsample.so': 'fixture' }));

  const messages: Message[] = [];
  const dialogFiles = [second, native];
  const disposable = { dispose() {} };
  let provider!: vscode.CustomReadonlyEditorProvider;
  let receive!: (data: Record<string, unknown>) => void;
  const panel = {
    visible: true, dispose() {}, onDidDispose() {}, onDidChangeViewState() {},
    webview: {
      html: '', cspSource: 'https://test.invalid',
      asWebviewUri: (uri: ReturnType<typeof file>) => uri.toString(),
      postMessage: async (value: Message) => { messages.push(value); return true; },
      onDidReceiveMessage(handler: typeof receive) { receive = handler; }
    }
  };
  const api = {
    Uri: { file, joinPath: (base: ReturnType<typeof file>, ...parts: string[]) => file(path.join(base.fsPath, ...parts)) },
    ProgressLocation: { Notification: 15 },
    workspace: { isTrusted: true, onDidChangeConfiguration: () => disposable,
      getWorkspaceFolder: () => ({ uri: file(root) }), getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }) },
    commands: { registerCommand: () => disposable },
    window: {
      createOutputChannel: () => ({ ...disposable, appendLine() {} }),
      registerCustomEditorProvider: (_view: string, editor: typeof provider) => { provider = editor; return disposable; },
      showOpenDialog: async (options: {canSelectFolders?: boolean}) => { assert.ok(!options.canSelectFolders); return [dialogFiles.shift()!]; },
      withProgress: (_options: unknown, run: (progress: unknown, token: unknown) => Promise<void>) =>
        run({ report() {} }, { onCancellationRequested: () => disposable })
    }
  };

  // Restore any previous modules after the isolated VS Code host fixture.
  const keys = ['extension', 'webview'].map(name => require.resolve('../src/' + name));
  const saved = keys.map(key => require.cache[key]);
  keys.forEach(key => { delete require.cache[key]; });
  const loader = Module as unknown as { _load(id: string, ...args: unknown[]): unknown };
  const original = loader._load;
  let androidLoads = 0;
  const hook = t.mock.method(loader, '_load', function (this: unknown, id: string, ...args: unknown[]) {
    if (id === 'vscode') { return api; }
    if (['./android', './setup', './provision', 'node:child_process'].includes(id)) { androidLoads++; throw new Error('Local preview tried to load the Android runtime'); }
    return original.call(this, id, ...args);
  });
  let extension: typeof import('../src/extension') | undefined;
  try {
    extension = require('../src/extension') as typeof import('../src/extension');
    const subscriptions: vscode.Disposable[] = [];
    extension.activate({ extensionUri: file(root), subscriptions } as unknown as vscode.ExtensionContext);
    const token = { isCancellationRequested: false } as vscode.CancellationToken;
    const doc = await provider.openCustomDocument(first as unknown as vscode.Uri, { backupId: undefined, untitledDocumentData: undefined }, token);
    await provider.resolveCustomEditor(doc, panel as unknown as vscode.WebviewPanel, token);
    assert.match(panel.webview.html, /data-engine="local"/);

    const next = async <K extends Message['type']>(type: K, matches: (value: Extract<Message, {type: K}>) => boolean,
      command?: Record<string, unknown>): Promise<Extract<Message, {type: K}>> => {
      let pos = command ? messages.length : 0;
      if (command) { receive(command); }
      const deadline = Date.now() + 5000;
      do {
        for (; pos < messages.length; pos++) {
          const value = messages[pos];
          if (value.type === 'state' && value.error) { throw new Error(value.error); }
          if (value.type === type && matches(value as Extract<Message, {type: K}>)) { return value as Extract<Message, {type: K}>; }
        }
        await sleep(4);
      } while (Date.now() < deadline);
      throw new Error(`No matching ${type} after ${command?.command ?? 'bind'}`);
    };
    await next('state', s => s.source?.name === 'first.apk');
    const initial = await next('state', () => true, { command: 'ready' });
    assert.equal(initial.engine, 'local');
    assert.equal(initial.ready, false);

    const home = await next('localDocument', d => d.page.includes('Nested home'), { command: 'load' });
    assert.equal(home.scripts, false);
    assert.doesNotMatch(home.page, /packaged script/);
    const loaded = await next('state', s => s.ready && s.local?.title === 'First');
    const { openLocalApk } = require('../src/local-apk') as typeof import('../src/local-apk');
    const parsed = t.mock.method(require('../src/local-apk') as typeof import('../src/local-apk'), 'openLocalApk', openLocalApk);
    const again = await next('localDocument', d => d.page.includes('Nested home'), { command: 'load' });
    assert.equal(again.page, home.page);
    assert.equal(parsed.mock.callCount(), 0, 'unchanged APK reuses the parsed bundle and passive home page');
    const help = loaded.local!.pages.find(p => p.label.endsWith('help.html'));
    assert.ok(help);
    const documentCount = messages.filter(m => m.type === 'localDocument').length;
    await next('state', s => s.mode === 'tablet', { command: 'mode', mode: 'tablet' });
    assert.equal(messages.filter(m => m.type === 'localDocument').length, documentCount);
    await next('localDocument', d => d.page.includes('Nested help'), { command: 'localPage', id: help.id });
    await next('localDocument', d => d.page.includes('Nested home'), { command: 'localPage', id: loaded.local!.selected });
    const active = await next('localDocument', d => d.scripts, { command: 'localScripts', enabled: true });
    assert.match(active.page, /packaged script/);
    const switched = await next('localDocument', d => d.page.includes('Second page'), { command: 'choose' });
    assert.equal(switched.scripts, false);
    const info = await next('state', s => s.ready && s.local?.kind === 'info', { command: 'choose' });
    assert.equal(info.local?.packageName, 'example.local');
    assert.equal(info.local?.title, 'Native');
    assert.match(info.local!.detail, /arm64-v8a/);
    assert.deepEqual(dialogFiles, []);
    assert.equal(androidLoads, 0);
  } finally {
    await extension?.deactivate();
    hook.mock.restore();
    keys.forEach((key, i) => { if (saved[i]) { require.cache[key] = saved[i]; } else { delete require.cache[key]; } });
  }
});
