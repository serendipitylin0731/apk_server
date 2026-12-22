import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { zip } from './helpers';
import { composeCounter } from './ui-fixture';
import { openLocalApk } from '../src/local-apk';
import { reactTrees } from '../src/apk-react';
import compose = require('../src/canvas-compose');

const manifest = '<manifest package="io.fresh" xmlns:android="http://schemas.android.com/apk/res/android">' +
  '<application android:icon="@drawable/icon"><activity android:name=".Entry"/></application></manifest>';
async function sample(buffer: Buffer) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portable-'));
  try {
    const filename = path.join(dir, 'sample.apk');
    await fs.writeFile(filename, buffer);
    const app = await openLocalApk(filename, 'demo', () => {});
    return await app.display(app.initial, 'testnonce');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

test('Compose setContent is discovered from DEX without layouts or framework markers', async () => {
  for (const pkg of ['sample.left', 'app.second']) {
    const doc = await sample(composeCounter(pkg));
    assert.equal(doc.state.kind, 'activity');
    assert.equal(doc.state.activity, pkg + '.Home');
    assert.equal(doc.canvas?.compose, true);
    assert.ok(doc.state.inspection?.engines.includes('Jetpack Compose'));
    assert.ok(doc.page.includes('mutableIntStateOf'));
    assert.ok(doc.page.includes('data') && !doc.page.includes('unsafe-eval'));
  }
});

test('Compose button callbacks recompose a remembered counter and hide old screens from events', async t => {
  class Element {
    children: Element[] = [];
    textContent = '';
    dataset: Record<string, string> = {};
    style = {};
    onclick?: () => void;
    get childElementCount() { return this.children.length; }
    append(el: Element) { this.children.push(el); }
    replaceChildren(next: Element) { this.children = next.children; }
  }
  const create = () => new Element();
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: create, createDocumentFragment: create } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); });
  const root = { o: {}, el: create() };
  type Fn = (o: unknown, name: string, values: unknown[], m: { args: string[] }, type: string) => unknown;
  const jobs: (() => Promise<void>)[] = [];
  let mount!: Fn;
  const env = {
    data: { types: [] }, widgets: { handle: () => root }, extend() {}, invalidate() {}, view: {},
    api(key: string, handler: Fn) { if (key.includes('ComponentActivityKt')) mount = handler; },
    has: (v: unknown, _: string, n: number) => typeof v === 'function' && v.length === n,
    callFunction: (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => fn(...args),
    withView: (fn: () => void) => fn(), enqueue: (fn: () => Promise<void>) => jobs.push(fn),
    mount(o: object) { this.view = o; },
    bounded(n: number, limit: number) { assert.ok(n <= limit); }, unsupported: assert.fail
  };
  compose(env);
  const run = (env as typeof env & { compose: Fn }).compose;
  const invoke = (o: unknown, name: string, type: string, args: unknown[] = [], sig: string[] = []) =>
    run(o, name, args, { args: sig }, type);
  const render = (c: object, _: number) => {
    let state = invoke(c, 'rememberedValue', 'Composer');
    if (state === invoke({}, 'getEmpty', 'Composer$Companion')) {
      state = invoke(null, 'mutableIntStateOf', 'SnapshotIntStateKt', [3]);
      invoke(c, 'updateRememberedValue', 'Composer', [state]);
    }
    const v = invoke(state, 'getIntValue', 'MutableIntState') as number;
    invoke(null, 'Text', 'TextKt', [String(v)]);
    const click = () => invoke(state, 'setIntValue', 'MutableIntState', [v + 1]);
    invoke(null, 'Button', 'ButtonKt', [click, () => invoke(null, 'Text', 'TextKt', ['Add'])],
      ['Lkotlin/jvm/functions/Function0;', 'Lkotlin/jvm/functions/Function3;']);
  };
  mount(null, 'setContent', [render], { args: ['Lkotlin/jvm/functions/Function2;'] }, 'ComponentActivityKt');
  assert.equal(root.el.children[0].textContent, '3');
  for (const n of [4, 5]) {
    root.el.children[1].onclick!();
    while (jobs.length) await jobs.shift()!();
    assert.equal(root.el.children[0].textContent, String(n));
  }
  env.view = {}; root.el.children[1].onclick!(); assert.equal(jobs.length, 0);
});

test('declarative Flutter widgets take priority over dependency XML without running handlers', async () => {
  const tree = { type: 'scaffold', args: { body: { type: 'column', args: { children: [
    { type: 'text', args: { text: 'Column title', style: { fontSize: 19 } } },
    { type: 'elevated_button', args: { onPressed: 'unexpected()', child: { type: 'text', args: { text: 'Choose' } } } }
  ] } } } };
  const doc = await sample(zip({ 'AndroidManifest.xml': manifest, 'res/layout/menu.xml': '<TextView text="library"/>',
    'assets/flutter_assets/assets/screen.json': JSON.stringify(tree), 'assets/flutter_assets/assets/bad.json': 'invalid' }));
  assert.equal(doc.state.kind, 'layout'); assert.match(doc.state.detail, /Flutter 静态布局/);
  assert.match(doc.page, /Column title/); assert.match(doc.page, /font-size:19px/);
  assert.match(doc.page, />Choose<\/button>/); assert.doesNotMatch(doc.page, /<script|unexpected|library/);
});

test('Unity UI Toolkit controls preserve text, values and safe flex styles without external assets', async () => {
  const xml = '<ui:UXML xmlns:ui="UnityEngine.UIElements"><ui:VisualElement style="flex-direction: row; background-image: url(https://invalid)">' +
    '<ui:ProgressBar title="HP" value="36"/><ui:Button text="Run &amp; jump"/></ui:VisualElement></ui:UXML>';
  const doc = await sample(zip({ 'AndroidManifest.xml': manifest, 'assets/bin/Data/UI.uxml': xml }));
  assert.match(doc.state.detail, /Unity 静态布局/);
  assert.match(doc.page, /flex-direction:row/); assert.match(doc.page, /value="36"/);
  assert.match(doc.page, /Run &amp; jump/); assert.doesNotMatch(doc.page, /https:|<script/);
});

test('React Native Metro modules expose JSX and createElement trees as data only', async () => {
  const js = '__d(function(){const styles=StyleSheet.create({heading:{fontSize:22}});function App(){return ' +
    '(0,r.jsxs)(RN.SafeAreaView,{children:[(0,r.jsx)(RN.Text,{style:styles.heading,children:"Title <script>"}),' +
    'React.createElement(RN.Button,{title:"Save",onPress:()=>touchHost()})]})}},5,[]);';
  assert.equal(reactTrees(js).length, 1);
  const doc = await sample(zip({ 'AndroidManifest.xml': manifest, 'assets/index.android.bundle': js }));
  assert.match(doc.state.detail, /React Native 静态布局/);
  assert.match(doc.page, /Title &lt;script&gt;/); assert.match(doc.page, /font-size:22px/);
  assert.match(doc.page, />Save<\/button>/); assert.doesNotMatch(doc.page, /<script|touchHost|__d\(/);
  const hbc = await sample(zip({ 'AndroidManifest.xml': manifest, 'assets/index.android.bundle': Buffer.from('c61fbc03c103191f', 'hex') }));
  assert.equal(hbc.state.kind, 'info'); assert.match(hbc.state.detail, /Hermes/);
});

test('static native launch view uses actual adaptive icon layers and rejects executable vector data', async () => {
  const doc = await sample(zip({ 'AndroidManifest.xml': manifest, 'lib/x86_64/libnative.so': 'not loaded',
    'res/drawable/icon.xml': '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">' +
      '<background android:drawable="#ff0088aa"/><foreground android:drawable="@drawable/shape"/></adaptive-icon>',
    'res/drawable/shape.xml': '<vector xmlns:android="http://schemas.android.com/apk/res/android" android:viewportWidth="24" android:viewportHeight="24">' +
      '<path android:fillColor="#fff" android:pathData="M1 1L4 1L4 5Z"/><path android:fillColor="#fff" android:pathData="M0 0&quot; onclick=&quot;bad()"/></vector>' }));
  assert.equal(doc.state.selected, 'launch');
  assert.match(doc.page, /#0088aaff/); assert.match(doc.page, /M1 1L4 1L4 5Z/);
  assert.doesNotMatch(doc.page, /<script|onclick|bad\(\)/); assert.match(doc.state.detail, /未进入应用/);
});
