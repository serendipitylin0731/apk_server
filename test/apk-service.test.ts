import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as os from 'node:os';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { openLocalApk } from '../src/local-apk';
import { ApiBridge, apiRequest } from '../src/apk-service';
import { zip } from './helpers';

test('separate web roots keep their own links and bindings when a service lives outside the front end', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-hybrid-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'catalog.apk');
  await fs.writeFile(file, zip({
    'AndroidManifest.xml': '<manifest package="catalog" xmlns:android="http://schemas.android.com/apk/res/android">' +
      '<application><activity android:name=".Account"/></application></manifest>',
    'assets/www/index.html': '<script>fetch("/api/live/catalog")</script><p>Store</p>',
    'assets/chaquopy/build.json': '{"python_version":"3.13"}',
    'assets/chaquopy/app.imy': zip({
      'catalog/products.py': 'def application(environ, start_response): pass',
      'web/index.html': '<a href="detail.html">Manual</a>', 'web/detail.html': 'Instructions'
    }),
    'classes.dex': 'unsupported'
  }));
  const app = await openLocalApk(file, 'hybrid', () => {});
  const store = app.render(app.initial, 'nonce');
  assert.ok(store.api && store.page.includes('Store'));
  assert.equal(store.rail, undefined);
  if ('module' in store.api) assert.equal(store.api.module, 'catalog.products');
  const manual = app.render('web1:index.html', 'nonce');
  assert.match(manual.page, /data-apk-target="detail.html">Manual/);
  assert.equal(manual.state.pages.find(p => p.id === manual.state.selected)?.webRoot, 'web1:');
  assert.equal(manual.api, undefined);
  assert.match(app.render('web1:detail.html', 'nonce').page, /Instructions/);
  assert.ok(store.state.pages.some(p => p.deferred === 'catalog.Account'));
});

test('discover an isolated API by protocol and a unique Python entry without using any package or product ID', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-api-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'service.apk');
  const sample = async (modules: Record<string, string>, version = '3.13') => {
    await fs.writeFile(file, zip({
      'AndroidManifest.xml': '<manifest package="dev.library"><application/></manifest>',
      'assets/chaquopy/build.json': JSON.stringify({ python_version: version }),
      'assets/chaquopy/app.imy': zip({
        'static/index.html': '<script>fetch("/api/books")</script>',
        'static/details.html': '<script>fetch("/api/info")</script>', ...modules
      })
    }));
    const app = await openLocalApk(file, 'service', () => {});
    const page = app.render(app.initial, 'abc');
    assert.equal(page.state.kind, 'web');
    assert.equal(page.rail, undefined);
    assert.doesNotMatch(page.page, /private service code|TicketPlanAndroid/);
    assert.equal(app.render('web:details.html', 'abc').api, page.api);
    return page.api;
  };
  const module = { 'catalog/wsgi.py': 'def application(environ, start_response): pass # private service code' };
  const app = await sample(module);
  assert.ok(app);
  if (process.arch === 'x64' && ['linux', 'win32'].includes(process.platform)) {
    assert.ok('module' in app);
    assert.equal(app.module, 'catalog.wsgi');
    assert.equal(app.mode, 'wsgi');
    const server = await sample({ 'product/server.py': 'def start(files): pass' });
    assert.ok(server && 'module' in server && server.module === 'product.server' && server.mode === 'http');
  }
  const missing = await sample({ 'unrelated/module.py': 'def run(): pass' });
  assert.equal(missing, undefined);
  for (const candidate of [await sample(module, '3.10'), await sample({ ...module, 'service/server.py': 'def start(): pass' })]) {
    assert.ok(candidate && 'unavailable' in candidate);
  }
});

test('the application pipe only accepts bounded local API calls and cannot select a network destination', async () => {
  const bridge = new ApiBridge({ unavailable: 'test' }, 'unused', 'unused');
  const valid = { method: 'GET', path: '/api/list?q=%E4%B9%A6', body: '' };
  assert.deepEqual(apiRequest({ ...valid, localUI: true }), { ...valid, localUI: false });
  for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    assert.equal(apiRequest({ ...valid, method })?.method, method);
  }
  assert.equal((await bridge.request(valid)).status, 503);
  for (const request of [{ method: 'TRACE' }, { path: 'https://example.com/api/list' }, { path: '/api/../other' },
    { path: '/api/%2e%2e/config' }, { path: '/api/list?q=%00' }, { path: '/api//ignore' },
    { path: '/api/a\r\nX: wrong' }, { body: 'data' }, { method: 'POST', body: '字'.repeat(23000) }]) {
    assert.equal((await bridge.request({ ...valid, ...request })).status, 400);
  }
  await bridge.close();
});
