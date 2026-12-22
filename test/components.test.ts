import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import fragments = require('../src/canvas-fragments');
import recycler = require('../src/canvas-recycler');
import widgets = require('../src/canvas-widgets');

test('RadioGroup updates the chosen ID and reports one clear event when the selection is removed', async t => {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { getElementById() {} } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); });
  const selected: number[] = [], callbacks: Promise<void>[] = [];
  const env = {
    api() {}, extend() {}, invalidate() {},
    withView: (callback: () => unknown) => callback(),
    call(_listener: object, name: string, _owner: object, id: number) {
      assert.equal(name, 'onCheckedChanged');
      selected.push(id);
    },
    enqueue: (fn: () => Promise<void>) => callbacks.push(fn())
  };
  widgets(env);
  const w = (env as typeof env & { widgets: {
    checked(s: object, value: boolean): void;
    property(s: object, name: string, args: unknown[], method: object): void;
  } }).widgets;
  const children = [7, 9].map(id => ({ id, type: 'RadioButton', checked: false, check: { checked: false } }));
  const group = { type: 'RadioGroup', selection: -1, change: {}, o: {}, children, el: { style: {} } };
  for (const radio of children) Object.assign(radio, { parent: group });
  w.checked(children[0], true);
  w.property(group, 'check', [9], { args: ['I'] });
  assert.deepEqual(children.map(v => v.check.checked), [false, true]);
  w.property(group, 'clearCheck', [], { args: [] });
  w.property(group, 'clearCheck', [], { args: [] });
  await Promise.all(callbacks);
  assert.equal(group.selection, -1);
  assert.deepEqual(children.map(v => v.checked), [false, false]);
  assert.deepEqual(selected, [7, 9, -1]);
});

// Exercise lifecycle ordering independently of the UI, the APK's package
// name, a browser installation and a particular Android toolchain.
interface View {
  o: object; parent?: View; children: View[]; params: { width: number };
  el: { hidden: boolean; style: object };
}
function harness() {
  type Adapter = (o: object, name: string, args: unknown[], method: object, owner: string) => unknown;
  const apis = new Map<string, Adapter>(), states = new WeakMap<object, View>();
  const jobs: (() => Promise<void>)[] = [];
  const api = (names: string, fn: Adapter) => { for (const name of names.split(' ')) apis.set(name, fn); };
  const state = (o: object): View => {
    if (!states.has(o)) states.set(o, { o, children: [], params: { width: -2 }, el: { hidden: false, style: {} } });
    return states.get(o)!;
  };
  const host = {}, root = {};
  const events: string[] = [];
  const env = {
    host, view: root, api, extend: api, tick() {}, invalidate() {},
    bounded: (n: number, max: number) => { assert.ok(n >= 0 && n <= max); return n; },
    error: (type: string) => new Error(type), unsupported: assert.fail,
    widgets: {
      state, find: () => root, arrange() {},
      add(parent: View, item: View, _: unknown, index?: number) {
        parent.children.splice(index ?? parent.children.length, 0, item); item.parent = parent;
      },
      remove(parent: View, index: number) { parent.children.splice(index, 1)[0].parent = undefined; }
    },
    maybe: (o: { name: string; view: object }, name: string) => {
      if (o.name) events.push(o.name + '.' + name);
      if (name === 'onCreateView') return o.view;
    },
    call(o: Record<string, (...args: unknown[]) => unknown>, name: string, ...args: unknown[]) { return o[name](...args); },
    enqueue: (fn: () => Promise<void>) => jobs.push(fn)
  };
  const invoke = (owner: string, o: object, name: string, ...args: unknown[]) =>
    apis.get(owner)!(o, name, args, { args: [] }, owner);
  const drain = async () => { while (jobs.length) await jobs.shift()!(); };
  return { env, invoke, drain, events, root, host, state };
}

test('Fragment replacements retain the previous view and deliver pause, resume and destruction callbacks', async () => {
  const { env, invoke, host, events, drain, root, state } = harness();
  fragments(env);
  const runtime = env as typeof env & { lifecycle(o: object, event: string): Promise<void> };
  const first = { name: 'a', view: {} }, next = { name: 'b', view: {} };
  const manager = invoke('Activity', host, 'getSupportFragmentManager') as object;
  async function show(item: object, remember: boolean) {
    const tx = invoke('FragmentManager', manager, 'beginTransaction') as object;
    invoke('FragmentTransaction', tx, 'replace', 8, item);
    if (remember) invoke('FragmentTransaction', tx, 'addToBackStack', 'next');
    invoke('FragmentTransaction', tx, 'commit');
    await drain();
  }
  await show(first, false);
  await runtime.lifecycle(host, 'onStart');
  await runtime.lifecycle(host, 'onResume');
  assert.equal(invoke('FragmentManager', manager, 'findFragmentById', 8), first);
  const original = state(root).children[0];
  await show(next, true);
  assert.equal(invoke('FragmentManager', manager, 'getBackStackEntryCount'), 1);
  assert.equal(state(root).children[0].o, next.view);
  assert.deepEqual(events.filter(x => x.startsWith('a.')).slice(-2), ['a.onPause', 'a.onStop']);
  assert.equal(await invoke('FragmentManager', manager, 'popBackStackImmediate'), true);
  assert.equal(state(root).children[0], original);
  assert.deepEqual(events.slice(-5), ['b.onDestroyView', 'b.onDestroy', 'b.onDetach', 'a.onStart', 'a.onResume']);
  assert.equal(await invoke('FragmentManager', manager, 'popBackStackImmediate'), false);
  await runtime.lifecycle(host, 'onDestroy');
  assert.equal(state(root).children.length, 0);
});

test('RecyclerView creates, rebinds and recycles holders and detaches the previous adapter', async () => {
  const { env, invoke, drain, root, state } = harness();
  recycler(env);
  let count = 4;
  const bound: number[] = [];
  const adapter = {
    getItemCount: () => count,
    onCreateViewHolder: () => ({ itemView: {} }),
    onBindViewHolder: (holder: object, pos: number) => {
      assert.equal(invoke('RecyclerView$ViewHolder', holder, 'getBindingAdapterPosition'), pos);
      bound.push(pos);
    }
  };
  const notify = (name: string, ...args: unknown[]) => invoke('RecyclerView$Adapter', adapter, name, ...args);
  invoke('RecyclerView', root, 'setAdapter', adapter);
  await drain();
  assert.deepEqual(bound, [0, 1, 2, 3]);
  const holder = invoke('RecyclerView', root, 'findViewHolderForAdapterPosition', 3) as object;
  notify('notifyItemChanged', 3); await drain();
  assert.deepEqual(bound, [0, 1, 2, 3, 3]);
  count = 2;
  notify('notifyDataSetChanged'); await drain();
  assert.equal(state(root).children.length, 2);
  assert.equal(invoke('RecyclerView$ViewHolder', holder, 'getBindingAdapterPosition'), -1);
  invoke('RecyclerView', root, 'setAdapter', 0); await drain();
  notify('notifyDataSetChanged'); await drain();
  assert.equal(state(root).children.length, 0);
});
