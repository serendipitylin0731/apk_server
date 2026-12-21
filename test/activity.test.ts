import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { openLocalApk } from '../src/local-apk';
import { draw, forms, inflated, network, panels, recycled } from './ui-fixture';
import { zip } from './helpers';

test('an intent targeting a later manifest entry can open an unlinked secondary DEX on demand', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-more-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'more.apk');
  await fs.writeFile(file, forms('new.app', false, true));
  const app = await openLocalApk(file, 'more', () => {});
  const initial = app.render(app.initial, 'nonce');
  assert.equal(initial.canvas?.entries.length, 1);
  assert.equal(initial.state.activity, 'new.app.Home');
  const page = initial.state.pages.find(p => p.deferred === 'new.app.Detail');
  assert.ok(page);
  const target = await app.activity(page.deferred!, 'another');
  assert.equal(target.state.selected, page.id);
  assert.equal(target.state.kind, 'activity');
  assert.equal(target.state.activity, 'new.app.Detail');
  assert.ok(target.page.includes('nonce="another"'));
  assert.equal((await app.activity('new.app.Page4', 'nonce')).state.kind, 'info');
  await assert.rejects(app.activity('new.app.Disabled', 'nonce'), /清单/);
  await assert.rejects(app.activity('outside.App', 'nonce'), /清单/);
});

test('reports frameworks, ABIs and system components without running native libraries or a disabled application', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-report-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'mixed.apk');
  for (const enabled of [true, false]) {
    await fs.writeFile(file, zip({
      'AndroidManifest.xml': '<manifest package="app.mixed" xmlns:android="http://schemas.android.com/apk/res/android">' +
        '<application android:enabled="' + enabled + '"><activity android:name=".Entry"/><receiver android:name=".Alarm"/>' +
        '<service android:name=".Fetch"/><provider android:name=".Share"/></application></manifest>',
      'assets/flutter_assets/Manifest.bin': 'sample', 'META-INF/androidx.compose.ui_ui.version': '1',
      'assets/index.android.bundle': 'sample', 'lib/arm64-v8a/libunity.so': 'sample', 'lib/x86_64/libsample.so': 'sample'
    }));
    const app = await openLocalApk(file, 'mixed', () => {});
    const { state, page } = app.render(app.initial, 'nonce');
    assert.equal(state.kind, 'info');
    assert.equal(state.activity, enabled ? 'app.mixed.Entry' : '');
    assert.equal(page, '');
    assert.deepEqual(state.inspection?.engines.sort(), ['Flutter', 'Jetpack Compose', 'React Native', 'Unity']);
    assert.match(state.detail, /arm64-v8a、x86_64/);
    assert.equal(state.inspection?.components.includes('1 个广播接收器'), enabled);
  }
});

test('manifest aliases, two DEX files, independent packages, XML and programmatic views use a common loader', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-interactive-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [pkg, body, kind, pages] of [
    ['demo.survey', forms(), 'activity', 2], ['other.screen', forms('other.screen'), 'activity', 2],
    ['functional.example', forms('functional.example', true), 'activity', 2],
    ['ui.list', recycled(), 'activity', 1],
    ['ui.panels', panels(), 'activity', 1],
    ['org.example', inflated(), 'activity', 1], ['io.panel', draw(), 'canvas', 1]
  ] as const) {
    const file = path.join(root, pkg + '.apk');
    await fs.writeFile(file, body);
    const app = await openLocalApk(file, pkg, () => {});
    const doc = app.render(app.initial, 'nonce');
    assert.equal(doc.state.kind, kind, doc.state.detail);
    assert.equal(doc.state.activity, pkg + '.Home');
    assert.deepEqual(doc.state.inspection?.permissions, ['CAMERA']);
    assert.equal(doc.canvas?.entries.length, pages);
    assert.equal(doc.canvas?.assets.size, pkg === 'org.example' ? 1 : 0);
    assert.ok(doc.page.includes('id="widgets"'));
    assert.ok(!doc.page.includes('Disabled'));
    if (pages === 2) {
      assert.equal(app.render(doc.state.pages[1].id, 'nonce').state.activity, pkg + '.Detail');
      assert.ok(doc.state.inspection?.components.includes('2 个 DEX'));
    }
    if (pkg === 'functional.example') {
      assert.match(doc.page, /"op":"lambda"/);
      assert.match(doc.page, /"op":"concat"/);
    }
    if (pkg === 'org.example') {
      assert.equal(doc.state.pages.filter(p => p.id.startsWith('layout:')).length, 2);
      assert.match(doc.page, /2130771969":"res\/layout\/main.xml/);
      assert.match(doc.page, /Lorg\/components\/Badge;/);
      assert.match(doc.page, /M0,0 H6 V6 H0 Z/);
    }
    if (pkg === 'io.panel') assert.match(doc.page, /Lio\/panel\/Badge;/);
    if (pkg === 'ui.panels') assert.match(doc.page, /Lui\/panels\/Editor;/);
  }
});

test('the browser HTTP bridge requires a declared INTERNET permission and async methods only receive data in the frame', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-web-api-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const allow of [true, false]) {
    const file = path.join(root, String(allow) + '.apk');
    await fs.writeFile(file, network('https://example.invalid/echo', allow));
    const app = await openLocalApk(file, 'fixture', () => {});
    const doc = app.render(app.initial, 'nonce');
    assert.equal(doc.state.kind, 'activity');
    assert.ok(doc.page.includes(allow ? 'connect-src https: http:;' : "connect-src 'none';"));
    assert.match(doc.page, /await invoke\(/);
    assert.match(doc.page, /credentials: 'omit'/);
  }
});
