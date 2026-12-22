import { test, type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { pathToFileURL } from 'node:url';
import { ApkArchive } from '../src/apk-archive';
import { ApkCache } from '../src/cache';
import { CanvasBridge } from '../src/canvas-bridge';
import { readDex, type CanvasDex } from '../src/canvas-dex';
import { compileCanvas } from '../src/canvas-compiler';
import { openLocalApk } from '../src/local-apk';
import java = require('../src/canvas-java');
import android = require('../src/canvas-android');
import graphics = require('../src/canvas-graphics');
import launch = require('../src/canvas-runtime');
import database = require('../src/canvas-database');
import storage = require('../src/canvas-storage');
import streams = require('../src/canvas-io');
import network = require('../src/canvas-network');
import { apk, zip } from './helpers';

// Construct a small DEX reader fixture with empty callbacks. There is no
// application bytecode, private APK, artwork or Android tooling in this test.
const descriptors = ['V', 'Z', 'I', 'Landroid/app/Activity;', 'Landroid/view/View;',
  'Lorg/example/story/MainActivity;', 'Lorg/example/story/Stage;',
  'Landroid/os/Bundle;', 'Landroid/graphics/Canvas;', 'Landroid/view/MotionEvent;',
  'Landroid/view/accessibility/AccessibilityNodeProvider;'];
const names = ['<init>', 'onCreate', 'onResume', 'onPause', 'onBackPressed',
  'onDraw', 'onTouchEvent', 'getAccessibilityNodeProvider'];
const fixtureText = '</script><script>unexpected()</script>&';
function fixtureDex(): Buffer {
  const strings = [...descriptors, ...names, 'field', fixtureText];
  const bytes = Buffer.alloc(4096);
  const h = (p: number, value: number) => bytes.writeUInt16LE(value, p);
  const w = (p: number, value: number) => bytes.writeUInt32LE(value, p);
  bytes.write('dex\n035\x00');
  w(36, 112); w(40, 0x12345678);
  let pos = 112;
  function table(header: number, count: number, size: number) {
    const base = pos; pos += count * size;
    w(header, count); w(header + 4, base);
    return (index: number) => base + index * size;
  }
  const str = table(56, strings.length, 4), types = table(64, descriptors.length, 4);
  const proto = table(72, 5, 12), field = table(80, 1, 8), method = table(88, names.length, 8);
  const cls = table(96, 2, 32);
  strings.forEach((value, i) => {
    w(str(i), pos); bytes[pos++] = value.length; pos += bytes.write(value, pos) + 1;
  });
  descriptors.forEach((_, i) => w(types(i), i));
  h(field(0), 5); h(field(0) + 2, 2); w(field(0) + 4, strings.indexOf('field'));
  const align = () => { pos = (pos + 3) & ~3; };
  for (const [i, [result, arg]] of [[0], [0, 7], [0, 8], [1, 9], [10]].entries()) {
    w(proto(i) + 4, result);
    if (arg) { align(); w(proto(i) + 8, pos); w(pos, 1); h(pos + 4, arg); pos += 6; }
  }
  const offsets: number[] = [];
  for (const [i, signature] of [0, 1, 0, 0, 0, 2, 3, 4].entries()) {
    h(method(i), i < 5 ? 5 : 6); h(method(i) + 2, signature);
    w(method(i) + 4, i + descriptors.length);
    align(); offsets.push(pos);
    const inputs = signature >= 1 && signature <= 3 ? 2 : 1;
    const code = i === 1 ? [0x1a, strings.indexOf(fixtureText), 0x1c, 6, 14] : [14];
    h(pos, inputs); h(pos + 2, inputs); w(pos + 12, code.length);
    code.forEach((word, j) => h(pos + 16 + 2 * j, word)); pos += 16 + 2 * code.length;
  }
  for (let i = 0; i < 2; i++) {
    w(cls(i), 5 + i); w(cls(i) + 8, 3 + i); w(cls(i) + 24, pos);
    const first = i ? 5 : 0, count = i ? 3 : 5;
    pos += 3; bytes[pos++] = count;
    for (let j = first; j < first + count; j++) {
      bytes[pos++] = j === first ? first : 1; bytes[pos++] = 1;
      bytes[pos++] = (offsets[j] & 127) | 128; bytes[pos++] = offsets[j] >>> 7;
    }
  }
  w(32, pos);
  return bytes.subarray(0, pos);
}

const assets = {
  'assets/sample.tsv': 's', 'assets/names.json': '{}', 'assets/test.txt': 'd',
  'assets/a.png': 'm', 'res/raw/effect.wav': 'b'
};
const manifest = `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="org.example.story">
<application android:label="Test"><activity android:name=".MainActivity"><intent-filter>
<action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/>
</intent-filter></activity></application></manifest>`;
async function setup(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-canvas-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = new ApkCache(root);
  async function source(name: string, body: Buffer) {
    const localPath = path.join(root, name);
    await fs.writeFile(localPath, body);
    return { uri: pathToFileURL(localPath).href, localPath, name };
  }
  const input = await source('canvas.apk', zip({ ...assets, 'AndroidManifest.xml': manifest, 'classes.dex': fixtureDex() }));
  const entry = await cache.get(input, () => {});
  const local = await openLocalApk(cache.file(entry), input.name, () => {});
  const document = local.render(local.initial, 'YWJjZA==');
  return { root, cache, entry, input, local, document, source };
}

test('Paged APK directory reads span boundaries, support cancellation and leave later resources readable', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-index-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const files: Record<string, string> = { 'AndroidManifest.xml': manifest };
  for (let i = 0; i < 420; i++) { files['assets/' + 'a'.repeat(510) + i + '.png'] = String(i); }
  files['assets/first.png'] = 'ab'.repeat(80000);
  files['assets/last.png'] = 'last';
  const sample = path.join(folder, 'many.apk');
  await fs.writeFile(sample, zip(files));
  const archive = await ApkArchive.open(sample);
  try {
    assert.equal(archive.names().length, Object.keys(files).length);
    assert.equal((await archive.read('assets/first.png', 160000)).length, 160000);
    assert.equal((await archive.read('assets/last.png', 4)).toString(), 'last');
    await assert.rejects(archive.read('assets/first.png', 40), /资源超过/);
  } finally { archive.close(); }
  const signal = new AbortController();
  const reading = ApkArchive.open(sample, signal.signal);
  setImmediate(() => signal.abort(new Error('cancel index')));
  await assert.rejects(reading, /cancel index/);
});

test('Canvas entry uses a bounded class profile and keeps all DEX strings out of script syntax', async t => {
  const { document, local, source } = await setup(t);
  assert.equal(document.state.kind, 'canvas');
  assert.equal(document.state.selected, 'canvas:main');
  assert.equal(document.canvas?.assets.size, 5);
  assert.equal(document.rail, undefined);
  assert.match(document.page, /<canvas /);
  assert.match(document.page, /connect-src 'none'/);
  assert.match(document.page, /script-src 'nonce-YWJjZA=='/);
  assert.doesNotMatch(document.page, /unsafe-eval|unsafe-inline|<script>unexpected/);
  assert.equal(document.page.match(/<\/script>/g)?.length, 1);
  assert.ok(document.page.includes('\\u003c/script\\u003e'));
  assert.equal(local.render(local.initial, '"><script>').state.kind, 'info');
  for (const [name, text, dex] of [['missing', manifest, Buffer.from('dex')],
    ['other', manifest.replace('org.example.story', 'other.app'), fixtureDex()]] as const) {
    const file = await source(name + '.apk', zip({ ...assets, 'AndroidManifest.xml': text, 'classes.dex': dex }));
    const app = await openLocalApk(file.localPath, name, () => {});
    const unavailable = app.render(app.initial, 'nonce');
    assert.equal(unavailable.state.kind, 'info');
    assert.equal(unavailable.page, '');
    assert.equal(unavailable.canvas, undefined);
  }
});

test('DEX rejects oversized tables, broken offsets, invalid code and branches before rendering', () => {
  const bytes = fixtureDex();
  assert.throws(() => readDex(bytes.subarray(0, 111)), /DEX/);
  for (const [offset, value] of [[32, 2], [40, 1234], [56, 300001], [60, 0xffffffff], [96, 36001]]) {
    const copy = Buffer.from(bytes);
    copy.writeUInt32LE(value, offset);
    assert.throws(() => readDex(copy), /DEX/);
  }
  for (const word of [0xff, 0x0528, 0x0112, 0x032b]) {
    const dex = readDex(bytes);
    dex.bodies[0].code = Buffer.from([word & 255, word >> 8]);
    assert.throws(() => compileCanvas(dex), /DEX/);
  }
});

test('Compiled numeric code uses DEX register arithmetic, branches, wide values and bounded loops', () => {
  function run(words: number[]) {
    const code = Buffer.alloc(words.length * 2);
    words.forEach((v, i) => code.writeUInt16LE(v, i * 2));
    const dex: CanvasDex = {
      info: { types: ['LF;'], parents: [-1], strings: [fixtureText], initial: [], fields: [],
        methods: [{ name: 'fixture', owner: 0, args: [], result: 'I', static: true }] },
      bodies: [{ code, id: 0, inputs: 0, registers: 4, handlers: [] }]
    };
    const { script } = compileCanvas(dex);
    assert.doesNotMatch(script, /unexpected|fixture/);
    // Only the literal arithmetic fixtures below are evaluated by this test.
    const link = Function('"use strict";return (' + script + ')')();
    let ticks = 0;
    return link({ tick() { if (++ticks > 30) throw Error('loop'); } })[0]();
  }
  assert.equal(run([0x3012, 0x5112, 0x0290, 0x0100, 0x020f]), 8);
  assert.equal(run([0x3012, 0x00d8, 0xff00, 0x0039, 0xfffe, 0x000f]), 0);
  assert.equal(run([0x0016, 0xfff9, 0x0010]), -7n);
  assert.throws(() => run([0x0028]), /loop/);
});

test('Canvas bridge only reads referenced assets, flushes saves on close, and evicts by APK digest', async t => {
  const { root, document, cache, entry, input, source } = await setup(t);
  assert.ok(document.canvas);
  const bridge = () => new CanvasBridge(document.canvas!, root, entry.id, entry.sha256);
  const port = bridge();
  const sample = await port.request({ action: 'memory' });
  assert.equal(sample.status, 200);
  const budget = JSON.parse(sample.body);
  assert.ok(Number.isSafeInteger(budget) && budget >= 0);
  assert.equal((await port.request({ action: 'memory', value: 1024 })).status, 400);
  const read = (value: unknown[]) => port.request({ action: 'read', value });
  assert.equal((await read(['classes.dex'])).status, 403);
  assert.equal((await read(['../index.json'])).status, 403);
  assert.equal((await read(new Array(25).fill('assets/sample.tsv'))).status, 400);
  assert.deepEqual(JSON.parse((await read(['assets/sample.tsv'])).body), ['cw==']);
  assert.equal((await port.request({ action: 'save', value: [['../elsewhere', 'aw==']] })).status, 400);
  assert.equal((await port.request({ action: 'images', value: [{}] })).status, 400);
  const prefs = [['current', 'YWJj'], ['previous', 'ZA==']];
  const images = [{ id: 1, name: 'test', skin: 1, digest: '0'.repeat(64), image: 'iVBORw0KGgo=' }];
  const a = port.request({ action: 'save', value: prefs });
  const b = port.request({ action: 'images', value: images });
  await port.close();
  assert.equal((await a).status, 200);
  assert.equal((await b).status, 200);
  assert.equal((await read(['assets/sample.tsv'])).status, 429);
  assert.equal((await port.request({ action: 'memory' })).status, 429);
  await cache.get(input, () => {}, undefined, true);
  const reopened = bridge();
  assert.deepEqual(JSON.parse((await reopened.request({ action: 'restore' })).body), { prefs, images });
  await reopened.close();
  const later = new Date(Date.now() + 5000);
  await fs.utimes(input.localPath, later, later);
  const updated = await cache.get(input, () => {});
  assert.equal(entry.sha256, updated.sha256);
  const sameContent = new CanvasBridge(document.canvas, root, updated.id, updated.sha256);
  assert.deepEqual(JSON.parse((await sameContent.request({ action: 'restore' })).body), { prefs, images });
  await sameContent.close();
  for (let i = 0; i < 5; i++) { await cache.get(await source(i + '.apk', apk(String(i))), () => {}); }
  assert.equal((await cache.list()).length, 5);
  assert.equal((await fs.readdir(cache.directory)).filter(name => name.includes('.canvas')).length, 0);
});

type Adapter = (self: object | null, name: string, args: unknown[], method: object, cls: string) => unknown;
test('only explicit file selections grant readable content handles, and lookalike URI strings grant no access', async t => {
  const api = new Map<string, Adapter>();
  const picker = { files: [new File(['hello'], 'name.txt')], click() {}, onchange() {}, oncancel() {} };
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { getElementById: () => picker } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); });
  let result: { files: { text: string }[] } | undefined;
  let status: number | undefined;
  const env = {
    api(names: string, fn: Adapter) { for (const name of names.split(' ')) api.set(name, fn); },
    error: (type: string) => new Error(type), allocate() {}, input: (bytes: Uint8Array) => Buffer.from(bytes).toString(),
    enqueue: (work: () => void) => work(),
    call(_owner: unknown, name: string, code: number, accepted: number, data: typeof result) {
      assert.equal(name, 'onActivityResult'); assert.equal(code, 7);
      result = data; status = accepted;
    }
  };
  storage(env);
  (env as typeof env & { pick(owner: unknown, code: number): void }).pick({}, 7);
  picker.onchange();
  assert.equal(status, -1);
  const handle = result!.files[0];
  assert.match(handle.text, /^content:\/\//);
  assert.ok(!('arrayBuffer' in handle));
  const read = (input: object) => api.get('ContentResolver')!({}, 'openInputStream', [input], {}, 'ContentResolver');
  assert.deepEqual(await read(handle), { stream: 'hello' });
  assert.throws(() => read({ text: handle.text }), /IOException/);
  picker.oncancel();
  assert.equal(status, 0);
});

test('JSON keeps null, strings, false and zero separate and URL connections reject non-network addresses', async t => {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  const api = new Map<string, Adapter>();
  const env = {
    data: { internet: false }, jsonNull: undefined,
    api(names: string, fn: Adapter) { for (const name of names.split(' ')) api.set(name, fn); },
    error: (type: string) => new Error(type), bounded() {}, allocate() {}, unsupported: assert.fail
  };
  network(env);
  const obj = {}, addr = {};
  const invoke = (name: string, args: unknown[], kind = 'Ljava/lang/Object;') =>
    api.get('JSONObject')!(obj, name, args, { args: [kind] }, 'JSONObject');
  invoke('<init>', []);
  invoke('put', ['label', 'NULL']); invoke('put', ['empty', env.jsonNull]);
  invoke('put', ['active', 0], 'Z'); invoke('put', ['count', 0], 'I');
  assert.equal(invoke('get', ['empty']), env.jsonNull);
  assert.deepEqual(JSON.parse(invoke('toString', []) as string), { label: 'NULL', empty: null, active: false, count: 0 });
  const url = (name: string, ...args: unknown[]) => api.get('URL')!(addr, name, args, {}, 'URL');
  for (const text of ['file:///tmp/demo', 'data:text/html,hello', 'https://name@example.invalid']) {
    assert.throws(() => url('<init>', text), /MalformedURLException/);
  }
  url('<init>', 'https://example.invalid');
  await assert.rejects(url('openStream') as Promise<unknown>, /SecurityException/);
});

function adapters() {
  const map = new Map<string, Adapter>();
  const env = {
    api(names: string, fn: Adapter) { for (const name of names.split(' ')) map.set(name, fn); },
    error: (type: string) => new Error(type), bounded: (n: number) => n, allocate() {}, tick() {},
    unsupported: assert.fail
  };
  java(env); streams(env); android(env); graphics(env);
  return (cls: string, self: object | null, name: string, ...args: unknown[]) =>
    map.get(cls)!(self, name, args, { args: args.map(() => '') }, cls);
}
test('sparse arrays maintain key order, nulls and defaults independently of insertion order', () => {
  const call = adapters();
  for (const type of ['SparseArray', 'SparseArrayCompat', 'SparseIntArray', 'SparseBooleanArray', 'SparseLongArray', 'LongSparseArray']) {
    const array = {}, op = (method: string, ...args: unknown[]) => call(type, array, method, ...args);
    const key = type === 'LongSparseArray' ? 9007199254740999n : 12;
    op('<init>', 2); op('append', key, 8); op('put', -1, 4); op('put', key, 0);
    assert.equal(op('size'), 2); assert.equal(op('keyAt', 0), -1);
    assert.equal(op('get', key, 7), 0); assert.equal(op('get', 3, 7), 7);
    assert.equal(op('indexOfKey', 3), -2); assert.equal(op('indexOfValue', 4), 0);
    op('removeAt', 0); assert.equal(op('keyAt', 0), key);
    assert.throws(() => op('valueAt', 1), /ArrayIndexOutOfBoundsException/);
    op('clear'); assert.equal(op('size'), 0);
  }
});

test('Java deque order, collection comparisons and integer masks retain Android semantics', () => {
  const call = adapters(), q = {};
  const deque = (name: string, ...args: unknown[]) => call('ArrayDeque', q, name, ...args);
  deque('<init>'); deque('push', 'b'); deque('addFirst', 'a'); deque('addLast', 'c');
  assert.equal(deque('getFirst'), 'a');
  const iterator = deque('descendingIterator') as object;
  const back: unknown[] = [];
  while (call('Iterator', iterator, 'hasNext')) back.push(call('Iterator', iterator, 'next'));
  assert.deepEqual(back, ['c', 'b', 'a']);
  assert.equal(deque('pop'), 'a'); assert.equal(deque('removeLast'), 'c'); assert.equal(deque('remove'), 'b');
  assert.equal(deque('poll'), 0); assert.throws(() => deque('pop'), /NoSuchElementException/);
  const items = { items: [{ integer: 9 }, 'a'] };
  assert.equal(call('List', items, 'equals', structuredClone(items)), true);
  assert.equal(call('List', items, 'equals', { items: ['a', { integer: 9 }] }), false);
  for (const [value, bits, low, high] of [[0n, 0, 64, 64], [-1n, 64, 0, 0], [-(1n << 63n), 1, 63, 0],
    [(1n << 60n) | 1n, 2, 0, 3], [1n << 44n, 1, 44, 19]] as const) {
    assert.equal(call('Long', null, 'bitCount', value), bits);
    assert.equal(call('Long', null, 'numberOfTrailingZeros', value), low);
    assert.equal(call('Long', null, 'numberOfLeadingZeros', value), high);
  }
  assert.equal(call('Integer', null, 'bitCount', -1), 32);
  assert.equal(call('Integer', null, 'numberOfTrailingZeros', 0), 32);
});

test('rectangle hit tests distinguish touching edges from overlap and leave queries immutable', () => {
  const call = adapters(), box = { left: 2, top: 3, right: 8, bottom: 7 };
  assert.equal(call('RectF', box, 'intersects', 8, 0, 12, 10), false);
  assert.equal(call('RectF', box, 'intersects', 7.5, 0, 12, 10), true);
  assert.equal(call('Rect', box, 'contains', 8, 4), false);
  assert.equal(call('Rect', null, 'intersects', box, { left: 1, top: 2, right: 5, bottom: 5 }), true);
  assert.equal(box.right, 8);
  assert.equal(call('Rect', box, 'intersect', 1, 2, 5, 5), true);
  assert.deepEqual(box, { left: 2, top: 3, right: 5, bottom: 5 });
});

test('a live change in memory allowance applies on the next callback without restarting the APK', () => {
  type Runtime = { start(): void; reset(): void; allocate(n: number): void };
  let runtime!: Runtime;
  const data = { types: [], methods: [], initial: [], memory: 600 };
  launch(data, () => ({}), [(env: Runtime) => { runtime = env; env.start = () => {}; }], 0, () => []);
  runtime.allocate(100);
  assert.throws(() => runtime.allocate(1), /内存预算/);
  runtime.reset(); data.memory = 300;
  assert.throws(() => runtime.allocate(51), /内存预算/);
  runtime.reset(); data.memory = 1200;
  assert.doesNotThrow(() => runtime.allocate(200));
});

test('primitive arrays use their storage width, including resized copies', () => {
  const types = ['[B', '[C', '[I', '[J', '[Ljava/lang/String;'];
  type Ops = { arr(t: number, n: number): object };
  let ops!: Ops;
  launch({ types, parents: types.map(() => -1), methods: [], initial: [], memory: 6 * 23 },
    (link: Ops) => { ops = link; return {}; },
    [(env: { start(): void }) => { env.start = () => {}; }], 0, () => []);
  const values = types.map((_, i) => ops.arr(i, 1));
  assert.throws(() => ops.arr(0, 1), /内存预算/);
  const call = adapters();
  assert.deepEqual(call('Arrays', null, 'copyOf', Uint8Array.of(12), 3), Uint8Array.of(12, 0, 0));
  assert.deepEqual(call('Arrays', null, 'copyOf', BigInt64Array.of(6n, 8n), 1), BigInt64Array.of(6n));
  assert.ok(values[2] instanceof Int32Array);
});

test('only synchronous DEX methods that read pixels into local int arrays qualify for reuse', () => {
  const dex: CanvasDex = {
    info: { types: ['LF;', '[I', 'Landroid/graphics/Bitmap;', 'Landroid/graphics/BitmapFactory;'],
      parents: [-1, -1, -1, -1], strings: [], initial: [], fields: [], methods: [
        { owner: 0, name: 'transform', args: [], result: 'V', static: true },
        { owner: 2, name: 'getPixels', args: ['[I', 'I', 'I', 'I', 'I', 'I', 'I'], result: 'V' },
        { owner: 3, name: 'decodeStream', args: ['Ljava/io/InputStream;'], result: 'Landroid/graphics/Bitmap;', static: true }
      ] },
    bodies: [{ id: 0, inputs: 0, registers: 8, handlers: [], code: Buffer.alloc(0) }]
  };
  const method = (...words: number[]) => {
    const code = Buffer.alloc(words.length * 2);
    words.forEach((v, i) => code.writeUInt16LE(v, i * 2));
    dex.bodies[0].code = code;
    return compileCanvas(dex).data.pixelMethods;
  };
  const make = [0x2123, 1], read = [0x0874, 1, 0], asyncCall = [0x1071, 2, 0];
  assert.deepEqual(method(...make, ...read, 14), [0]);
  assert.deepEqual(method(...make, 14), []);
  assert.deepEqual(method(...read, 14), []);
  assert.deepEqual(method(...make, ...read, ...asyncCall, 14), []);
});

test('private pixel buffers are cleared and reused within a draw, escaped arrays keep their contents', () => {
  type Link = {
    invoke(i: number, mode: number, ...items: unknown[]): unknown;
    arr(t: number, n: number, items?: unknown[]): Int32Array;
    store(i: number, v: unknown): void; set(target: object, i: number, v: unknown): void;
    setAt(target: unknown[], i: number, v: unknown): void;
  };
  type Runtime = { start(): void; reset(): void; api(name: string, fn: () => void): void };
  let ops!: Link, runtime!: Runtime, current!: Int32Array;
  let size = 8;
  let use: (array: Int32Array) => unknown = () => 0;
  launch({ types: ['LT;', '[I', '[Ljava/lang/Object;', 'Ltest/Holder;', 'Ljava/lang/Object;'],
    parents: [4, -1, -1, -1, -1], fields: [{ owner: 0, name: 'data', type: '[I' }], methods: [
      { owner: 0, name: 'process', args: [], result: 'V' },
      { owner: 3, name: 'save', args: ['[I'], result: 'V' }
    ], initial: [], pixelMethods: [0], memory: 6 * 1024 }, (link: Link) => {
    ops = link;
    return { 0: () => {
      current = ops.arr(1, size);
      assert.equal(current.length, size);
      assert.ok(current.every(n => n === 0));
      current.fill(73);
      return use(current);
    } };
  }, [(env: Runtime) => { runtime = env; env.start = () => {}; env.api('Holder', () => {}); }], 0, () => []);
  const run = () => { ops.invoke(0, 3); return current; };
  const first = run();
  size = 4;
  assert.equal(first.buffer, run().buffer);
  runtime.reset();
  assert.notEqual(first.buffer, run().buffer);
  for (const escape of [
    (v: Int32Array) => v, (v: Int32Array) => ops.store(0, v),
    (v: Int32Array) => ops.set({ fields: {} }, 0, v),
    (v: Int32Array) => ops.setAt([0], 0, v),
    (v: Int32Array) => ops.arr(2, 1, [v]),
    (v: Int32Array) => ops.invoke(1, 3, v)
  ]) {
    use = escape;
    const held = run();
    use = () => 0;
    const next = run();
    assert.notEqual(held.buffer, next.buffer);
    next.fill(12);
    assert.ok(held.every(n => n === 73));
  }
});

test('temporary pixel buffers share a peak, live samples cover only future allocations', () => {
  type Runtime = { start(): void; reset(): void; allocate(n: number, temporary?: boolean): void };
  let runtime!: Runtime;
  const data = { types: [], methods: [], initial: [], memory: 600 };
  launch(data, () => ({}), [(env: Runtime) => { runtime = env; env.start = () => {}; }], 0, () => []);
  runtime.allocate(40);
  runtime.allocate(20, true); runtime.allocate(30, true);
  runtime.allocate(30);
  assert.throws(() => runtime.allocate(1), /内存预算/);
  runtime.reset();
  for (let i = 0; i < 6; i++) runtime.allocate(100, true);
  assert.throws(() => runtime.allocate(1, true), { name: 'MemoryBudgetError' });
  runtime.reset();
  runtime.allocate(60);
  data.memory = 180;
  runtime.allocate(20);
  data.memory = 6000;
  runtime.allocate(10);
  assert.throws(() => runtime.allocate(1), /内存预算/);
});

test('image batches require fresh memory and stay within the original callback budget', async () => {
  type Runtime = { start(): void; reset(): void; request(action: string): Promise<number>;
    allocate(n: number): void; allocateImage(n: number): Promise<void> };
  let runtime!: Runtime, checks = 0, fresh = 600;
  const data = { types: [], methods: [], initial: [], memory: 600 };
  launch(data, () => ({}), [(env: Runtime) => {
    runtime = env; env.start = () => {};
    env.request = async action => { assert.equal(action, 'memory'); checks++; return fresh; };
  }], 0, () => []);
  await runtime.allocateImage(10);
  assert.equal(checks, 0);
  runtime.allocate(90);
  for (let i = 0; i < 5; i++) await runtime.allocateImage(100);
  assert.equal(checks, 5);
  await assert.rejects(runtime.allocateImage(1), /内存预算/);
  runtime.reset(); runtime.allocate(100); fresh = 60;
  await assert.rejects(runtime.allocateImage(11), /内存预算/);
  for (const invalid of [0, NaN, -1]) {
    runtime.reset(); data.memory = 600; runtime.allocate(100); fresh = invalid;
    await assert.rejects(runtime.allocateImage(1), /内存预算/);
  }
  runtime.reset(); data.memory = 600; runtime.allocate(100);
  runtime.request = async () => { data.memory = 60; return 6000; };
  await assert.rejects(runtime.allocateImage(11), /内存预算/);
  runtime.reset(); data.memory = 600; runtime.allocate(100);
  runtime.request = async () => { throw Error('closed'); };
  await assert.rejects(runtime.allocateImage(1), /内存预算/);
});

test('a missing UI API only interrupts its callback when a view exists, limits still stop execution', async () => {
  type Runtime = { start(): void; view?: object; warn(s: string): void; unsupported(t: string, n: string): never;
    bounded(n: number): void; withView(cb: () => unknown, context: string): Promise<unknown> };
  let runtime!: Runtime;
  const messages: string[] = [];
  launch({ types: [], methods: [], initial: [] }, () => ({}), [(env: Runtime) => {
    runtime = env; env.start = () => {}; env.warn = s => messages.push(s);
  }], 0, () => []);
  const missing = () => runtime.unsupported('DecorView', 'test');
  await assert.rejects(runtime.withView(missing, 'setup'), /DecorView/);
  runtime.view = {};
  await runtime.withView(missing, 'event');
  assert.equal(messages.length, 1); assert.match(messages[0], /DecorView/);
  assert.equal(await runtime.withView(() => 42, 'next'), 42);
  await assert.rejects(runtime.withView(() => runtime.bounded(9999999), 'event'), /超限/);
  await assert.rejects(runtime.withView(() => { throw new Error('app failure'); }, 'event'), /app failure/);
});
test('Clearing a Java sublist updates the original hand for matches and transfers', () => {
  const call = adapters();
  const hand = { items: [3, 1, 1, 1, 2] }, reserve = { items: [] };
  call('List', call('List', hand, 'subList', 1, 4) as object, 'clear');
  assert.deepEqual(hand.items, [3, 2]);
  const first = call('List', hand, 'subList', 0, 1) as object;
  call('List', reserve, 'addAll', first);
  call('List', first, 'clear');
  assert.deepEqual(hand.items, [2]);
  assert.deepEqual(reserve.items, [3]);
});

test('Java data streams preserve signed values, big endian order, Base64 and CRC32 across reload', () => {
  const call = adapters();
  const bytes = {}, out = {}, input = {}, reader = {}, checksum = {};
  call('ByteArrayOutputStream', bytes, '<init>');
  call('DataOutputStream', out, '<init>', bytes);
  for (let i = 0; i < 129; i++) call('DataOutput', out, 'writeShort', i);
  call('DataOutput', out, 'writeInt', -810);
  call('DataOutput', out, 'writeLong', -9423423324841825n);
  const encoded = call('Base64', null, 'encodeToString', call('ByteArrayOutputStream', bytes, 'toByteArray'));
  call('ByteArrayInputStream', input, '<init>', call('Base64', null, 'decode', encoded));
  call('DataInputStream', reader, '<init>', input);
  for (let i = 0; i < 129; i++) assert.equal(call('DataInput', reader, 'readShort'), i);
  assert.equal(call('DataInput', reader, 'readInt'), -810);
  assert.equal(call('DataInput', reader, 'readLong'), -9423423324841825n);
  assert.throws(() => call('DataInput', reader, 'readByte'), /IOException/);
  call('CRC32', checksum, '<init>');
  call('CRC32', checksum, 'update', Buffer.from('123456789'));
  assert.equal(call('CRC32', checksum, 'getValue'), 0xcbf43926n);
});

function localData(seed: { prefs: unknown[]; images: unknown[] } = { prefs: [], images: [] }) {
  const map = new Map<string, Adapter>();
  const env = {
    api(names: string, fn: Adapter) { for (const name of names.split(' ')) map.set(name, fn); },
    request: async (action: string, value: unknown[]) => {
      if (action === 'restore') return seed;
      seed[action === 'save' ? 'prefs' : 'images'] = structuredClone(value);
      return true;
    },
    error: (type: string) => new Error(type), bounded: (n: number, max: number) => { assert.ok(n >= 0 && n <= max); return n; },
    allocate() {}, tick() {}, maybe() {}, unsupported: assert.fail
  };
  streams(env); storage(env); database(env);
  const invoke = (cls: string) => (self: object | null, name: string, ...args: unknown[]) =>
    map.get(cls)!(self, name, args, { args: [] }, cls);
  return { seed, runtime: env as typeof env & { restore(): Promise<void>; saveTables(): Promise<void> },
    db: invoke('SQLiteDatabase'), prefs: invoke('SharedPreferences'), cursor: invoke('Cursor'), utils: invoke('DatabaseUtils') };
}

test('computed cursor columns, bound scalar queries and autoincrement survive deletion and reload', async () => {
  const first = localData(), { db, utils, cursor } = first;
  const handle = db(null, 'openOrCreateDatabase', 'notes') as object;
  db(handle, 'execSQL', 'CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT, edited INTEGER)');
  const last = 'SELECT COALESCE(MAX(seq),0) FROM sqlite_sequence WHERE name=?';
  assert.equal(utils(null, 'longForQuery', handle, last, ['notes']), 0n);
  db(handle, 'execSQL', 'INSERT INTO notes (message) VALUES (?)', ['hello']);
  db(handle, 'execSQL', 'INSERT INTO notes (message, edited) VALUES (?,?)', ['next', 3]);
  const rows = db(handle, 'rawQuery', 'SELECT 1, edited IS NULL AS draft, edited IS NOT NULL FROM notes ORDER BY id') as object;
  assert.equal(cursor(rows, 'getColumnIndex', 'draft'), 1);
  assert.equal(cursor(rows, 'moveToFirst'), true); assert.equal(cursor(rows, 'getInt', 1), 1);
  assert.equal(cursor(rows, 'moveToNext'), true); assert.equal(cursor(rows, 'getInt', 2), 1);
  assert.equal(utils(null, 'longForQuery', handle, 'SELECT COUNT(edited) FROM notes'), 1n);
  assert.equal(utils(null, 'queryNumEntries', handle, 'notes', 'edited IS NULL'), 1n);
  assert.equal(utils(null, 'stringForQuery', handle, 'SELECT message FROM notes WHERE edited=?', ['3']), 'next');
  db(handle, 'delete', 'notes', 'id=?', ['2']);
  await first.runtime.saveTables();
  const next = localData(first.seed); await next.runtime.restore();
  const restored = next.db(null, 'openOrCreateDatabase', 'notes') as object;
  assert.equal(next.utils(null, 'longForQuery', restored, last, ['notes']), 2n);
  assert.equal(next.db(restored, 'insert', 'notes', 0, { values: new Map() }), 3n);
  assert.throws(() => next.db(restored, 'rawQuery', 'SELECT randomblob(1000) FROM notes'), /SQLiteException/);
});

test('preferences preserve namespaces, primitive types, removals and the full signed long range across reload', async () => {
  const first = localData();
  const a = { namespace: 'settings' }, b = { namespace: 'search' };
  for (const [obj, n] of [[a, 11], [b, 42]] as const) {
    const edit = first.prefs(obj, 'edit') as object;
    first.prefs(edit, 'putInt', 'value', n);
    first.prefs(edit, 'putString', 'nickname', '草莓');
    first.prefs(edit, 'putLong', 'timestamp', -9223372036854775808n);
    first.prefs(edit, 'putBoolean', 'enabled', 0);
    first.prefs(edit, 'putStringSet', 'order', { set: new Set(['green', 'blue']) });
    first.prefs(edit, 'apply');
  }
  await new Promise(resolve => setImmediate(resolve));
  const second = localData(first.seed);
  await second.runtime.restore();
  const read = second.prefs;
  assert.equal(read(a, 'getInt', 'value', 0), 11);
  assert.equal(read(b, 'getInt', 'value', 0), 42);
  assert.equal(read(b, 'getLong', 'timestamp', 0n), -9223372036854775808n);
  assert.equal(read(a, 'getBoolean', 'enabled', 1), false);
  assert.deepEqual(read(a, 'getStringSet', 'order', 0), { set: new Set(['green', 'blue']) });
  const edit = read(b, 'edit') as object;
  read(edit, 'remove', 'nickname'); read(edit, 'commit');
  assert.equal(read(b, 'contains', 'nickname'), false);
  assert.equal(read(a, 'getString', 'nickname'), '草莓');
  assert.throws(() => read(a, 'getInt', 'nickname'), /ClassCastException/);
});

test('SQL subset uses declared schema, bind arguments and rollback and restores blobs without a native database', async () => {
  const first = localData(), { db } = first;
  const handle = db(null, 'openOrCreateDatabase', 'library') as object;
  db(handle, 'execSQL', 'CREATE TABLE IF NOT EXISTS books (_id INTEGER PRIMARY KEY, title TEXT NOT NULL UNIQUE, cover BLOB)');
  const values = (title: string) => ({ values: new Map<string, unknown>([['title', title], ['cover', new Uint8Array([1, 255, 0])]]) });
  assert.equal(db(handle, 'insert', 'books', 0, values('North')), 1n);
  assert.equal(db(handle, 'insertWithOnConflict', 'books', 0, values('North'), 4), -1n);
  assert.equal(db(handle, 'insert', 'books', 0, values('West')), 2n);
  db(handle, 'beginTransaction');
  assert.equal(db(handle, 'delete', 'books', '_id=?', ['1']), 1);
  db(handle, 'endTransaction');
  db(handle, 'update', 'books', values('East'), 'title = ?', ['West']);
  await first.runtime.saveTables();
  const next = localData(first.seed);
  await next.runtime.restore();
  const restored = next.db(null, 'openOrCreateDatabase', 'library') as object;
  const rows = next.db(restored, 'rawQuery', 'select title, cover FROM books WHERE _id >= ? ORDER BY _id DESC LIMIT 3', ['1']) as object;
  assert.equal(next.cursor(rows, 'getCount'), 2);
  assert.equal(next.cursor(rows, 'moveToFirst'), true);
  assert.equal(next.cursor(rows, 'getString', 0), 'East');
  assert.deepEqual(next.cursor(rows, 'getBlob', 1), new Uint8Array([1, 255, 0]));
  assert.equal(next.cursor(rows, 'moveToNext'), true);
  assert.equal(next.cursor(rows, 'getString', 0), 'North');
  assert.throws(() => next.db(restored, 'execSQL', 'ATTACH DATABASE ? AS other', ['outside']), /SQLiteException/);
});
