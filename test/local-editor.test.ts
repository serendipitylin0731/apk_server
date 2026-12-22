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
import { draw } from './ui-fixture';

interface State { type: 'state'; engine: string; ready: boolean; mode: string; local?: LocalState; source?: {name: string}; error?: string }
interface Document { type: 'localDocument'; page: string; scripts: boolean; serviceId?: number }
interface Reply { type: 'serviceReply'; serviceId: number; id: number; status: number; body: string }
type Message = State | Document | Reply | { type: 'progress' };
const file = (fsPath: string) => ({ fsPath, path: fsPath, scheme: 'file', toString: () => pathToFileURL(fsPath).href });

test('custom editor starts scripts on load and APK changes, preserves orientation and scopes station responses to one page', async t => {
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
  await fs.writeFile(second.fsPath, zip({ 'AndroidManifest.xml': manifest('Second'),
    'assets/www/index.html': '<main>Second page</main><script>secondApp()</script>' }));
  await fs.writeFile(native.fsPath, zip({ 'AndroidManifest.xml': manifest('Native'), 'lib/arm64-v8a/libsample.so': 'fixture' }));
  const rail = file(path.join(root, 'rail.apk'));
  await fs.writeFile(rail.fsPath, zip({
    'AndroidManifest.xml': manifest('Rail').replace('example.local', 'org.demo.regional'),
    'assets/chaquopy/app.imy': zip({
      'demo/web/index.html': '<main>Station picker</main><script src="/app.js" defer></script>',
      'demo/web/app.js': 'fetch("/api/live/catalog"); const routes = ["/api/live/jobs","/api/live/estimate","X-Ticket-Plan"];',
      'demo/web/help.html': '<main>Rail help</main>'
    })
  }));

  const messages: Message[] = [];
  const output: string[] = [];
  const canvas = file(path.join(root, 'drawing.apk'));
  await fs.writeFile(canvas.fsPath, draw());
  const dialogFiles = [second, rail, native, canvas];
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
      createOutputChannel: () => ({ ...disposable, appendLine(line: string) { output.push(line); } }),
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
    assert.doesNotMatch(panel.webview.html, /local-scripts|type="checkbox"/);
    assert.match(panel.webview.html, /frame-src about:; connect-src https: http: wss: ws:;/);
    assert.match(panel.webview.html, /base-uri about:;/);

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
    assert.equal(home.scripts, true);
    assert.match(home.page, /packaged script/);
    assert.equal(home.serviceId, undefined);
    const loaded = await next('state', s => s.ready && s.local?.title === 'First');
    const { openLocalApk } = require('../src/local-apk') as typeof import('../src/local-apk');
    const parsed = t.mock.method(require('../src/local-apk') as typeof import('../src/local-apk'), 'openLocalApk', openLocalApk);
    const again = await next('localDocument', d => d.page.includes('Nested home'), { command: 'load' });
    assert.equal(again.page, home.page);
    assert.equal(parsed.mock.callCount(), 0, 'unchanged APK reuses the parsed bundle and home page');
    const help = loaded.local!.pages.find(p => p.label.endsWith('help.html'));
    assert.ok(help);
    const documentCount = messages.filter(m => m.type === 'localDocument').length;
    await next('state', s => s.mode === 'tablet', { command: 'mode', mode: 'tablet' });
    assert.equal(messages.filter(m => m.type === 'localDocument').length, documentCount);
    await next('localDocument', d => d.page.includes('Nested help'), { command: 'localPage', id: help.id });
    const active = await next('localDocument', d => d.page.includes('Nested home'), { command: 'localPage', id: loaded.local!.selected });
    assert.match(active.page, /packaged script/);
    const switched = await next('localDocument', d => d.page.includes('Second page'), { command: 'choose' });
    assert.equal(switched.scripts, true);
    assert.match(switched.page, /secondApp\(\)/);

    const catalogModule = require('../src/rail-catalog') as typeof import('../src/rail-catalog');
    const respond: typeof catalogModule.loadStationCatalog = async () => ({
      catalog: catalogModule.parseStationCatalog("var station_names='@bjn|北京南|VNP|beijingnan|bjn|1|0357|北京|||';"), source: '', notice: ''
    });
    const getCatalog = t.mock.method(catalogModule, 'loadStationCatalog', respond);
    const picker = await next('localDocument', d => d.page.includes('Station picker'), { command: 'choose' });
    assert.ok(picker.serviceId);
    assert.match(picker.page, /apkPreview\.service/);
    assert.ok(picker.page.indexOf('apkPreview.service') < picker.page.indexOf('fetch("/api/live/catalog")'));
    const request = { command: 'serviceRequest', serviceId: picker.serviceId, id: 1, method: 'GET',
      path: '/api/live/catalog', body: '', localUI: false };
    const catalog = await next('serviceReply', m => m.serviceId === picker.serviceId, request);
    assert.equal(catalog.status, 200);
    assert.equal(JSON.parse(catalog.body).station_count, 1);
    const railHelp = await next('localDocument', d => d.page.includes('Rail help'), { command: 'localPage', id: 'web:help.html' });
    assert.equal(railHelp.serviceId, undefined);
    assert.doesNotMatch(railHelp.page, /apkPreview.service/);
    assert.equal(getCatalog.mock.callCount(), 1);

    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    getCatalog.mock.mockImplementationOnce(async () => {
      await pending;
      throw new Error('late response');
    });
    const back = await next('localDocument', d => d.page.includes('Station picker'), { command: 'localPage', id: 'web:index.html' });
    assert.notEqual(back.serviceId, picker.serviceId);
    receive(request); // prior frame no longer owns the service
    assert.equal(getCatalog.mock.callCount(), 1);
    receive({ ...request, serviceId: back.serviceId });
    const info = await next('state', s => s.ready && s.local?.kind === 'info', { command: 'choose' });
    assert.equal(getCatalog.mock.calls[1].arguments[2].aborted, true);
    finish();
    await sleep(0);
    assert.equal(messages.filter(m => m.type === 'serviceReply').length, 1);
    assert.equal(info.local?.packageName, 'example.local');
    assert.equal(info.local?.title, 'Native');
    assert.match(info.local!.detail, /arm64-v8a/);
    const drawing = await next('localDocument', d => !!d.serviceId, { command: 'choose' });
    const report = { command: 'canvasFailure', serviceId: drawing.serviceId, ready: false,
      operation: 'Bitmap.createBitmap', exception: 'IllegalArgumentException', message: 'private payload' };
    receive({ ...report, serviceId: back.serviceId });
    receive(report); receive(report);
    assert.deepEqual(output, ['首屏加载失败 · Bitmap.createBitmap · IllegalArgumentException']);
    const fresh = await next('localDocument', d => !!d.serviceId && d.serviceId !== drawing.serviceId, { command: 'load' });
    receive({ ...report, serviceId: fresh.serviceId, ready: true, operation: 'url?secret=123', exception: 'Error\nprivate' });
    assert.deepEqual(output.slice(1), ['交互预览停止']);
    assert.deepEqual(dialogFiles, []);
    assert.equal(androidLoads, 0);
  } finally {
    await extension?.deactivate();
    hook.mock.restore();
    keys.forEach((key, i) => { if (saved[i]) { require.cache[key] = saved[i]; } else { delete require.cache[key]; } });
  }
});
