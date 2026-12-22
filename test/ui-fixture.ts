import { zip } from './helpers';

// A deliberately small writer for reader fixtures. These independent samples
// are assembled in memory, with no SDK, private code, APK or JVM in the suite.
type Definition = { owner: string; name: string; args: string[]; result: string; body?: number[] };
class DexSample {
  private strings: string[] = [];
  private types: string[] = [];
  private methods: Definition[] = [];
  private fields: [number, number, number][] = [];
  private handles: [number, number][] = [];
  private sites: [number, number][][] = [];
  private classes = new Map<string, { base: string; interfaces: string[] }>();
  private str = (s: string) => {
    if (!this.strings.includes(s)) this.strings.push(s);
    return this.strings.indexOf(s);
  };
  private type = (s: string) => {
    this.str(s);
    if (!this.types.includes(s)) this.types.push(s);
    return this.types.indexOf(s);
  };
  private ref(owner: string, name: string, args: string[], result = 'V') {
    this.str(name); [owner, ...args, result].forEach(this.type);
    const i = this.methods.findIndex(m => m.owner === owner && name === m.name && m.result === result && m.args.join() === args.join());
    if (i >= 0) return i;
    return this.methods.push({ owner, name, args, result }) - 1;
  }
  define(owner: string, base: string, interfaces: string[] = []) {
    [owner, base, ...interfaces].forEach(this.type);
    this.classes.set(owner, { base, interfaces });
    this.body(owner, '<init>', [], this.call(base, '<init>', [], [8]));
  }
  body(owner: string, name: string, args: string[], words: number[]) {
    this.methods[this.ref(owner, name, args)].body = [...words, 0x0e];
  }
  returns(owner: string, name: string, args: string[], result: string, words: number[]) {
    this.methods[this.ref(owner, name, args, result)].body = [...words, result === 'I' ? 0x0f : 0x11];
  }
  get(reg: number, object: number, owner: string, name: string, type: string) {
    const field = this.fields.push([this.type(owner), this.type(type), this.str(name)]) - 1;
    return [0x54 | reg << 8 | object << 12, field];
  }
  call(owner: string, name: string, args: string[], regs: number[], result = 'V', op = name === '<init>' ? 0x70 : 0x6e) {
    if (regs.length > 5) throw new Error('too many registers');
    return [op | (regs.length << 12) | (regs[4] ?? 0) << 8, this.ref(owner, name, args, result),
      regs.slice(0, 4).reduce((n, reg, pos) => n | (reg << (pos * 4)), 0)];
  }
  instance(reg: number, type: string, context = 8) {
    return [0x22 | reg << 8, this.type(type), ...this.call(type, '<init>', [ctx], [reg, context])];
  }
  create(reg: number, type: string) { return [0x22 | reg << 8, this.type(type)]; }
  clazz(reg: number, type: string) { return [0x1c | reg << 8, this.type(type)]; }
  string(reg: number, value: string) { return [0x1a | reg << 8, this.str(value)]; }
  constant(reg: number, value: number) { return [0x14 | reg << 8, value & 65535, value >>> 16]; }
  private dynamic(factory: string, method: string, proto: number, name: string, reg: number, constants: [number, number][]) {
    const bootstrap = this.ref('Ljava/lang/invoke/' + factory + ';', method, [], 'Ljava/lang/invoke/CallSite;');
    const handle = this.handles.push([4, bootstrap]) - 1;
    const site = this.sites.push([[0x16, handle], [0x17, this.str(name)], [0x15, proto], ...constants]) - 1;
    return [0x10fc, site, reg];
  }
  lambda(owner: string) {
    const target = this.ref(owner, 'continueWith', [view]);
    const fn = this.ref(listener, 'onClick', [view]);
    const type = this.ref(owner, 'callback', [owner], listener);
    const handle = this.handles.push([5, target]) - 1;
    return this.dynamic('LambdaMetafactory', 'metafactory', type, 'onClick', 8,
      [[0x15, fn], [0x16, handle], [0x15, fn]]);
  }
  concat(owner: string) {
    const type = this.ref(owner, 'concatenate', [str], str);
    return this.dynamic('StringConcatFactory', 'makeConcatWithConstants', type, 'makeConcatWithConstants', 2,
      [[0x17, this.str('Hi, \x01!')]]);
  }
  encode() {
    const bytes = Buffer.alloc(32768);
    bytes.write('dex\n038\x00');
    const h = (at: number, n: number) => bytes.writeUInt16LE(n, at);
    const w = (at: number, n: number) => bytes.writeUInt32LE(n, at);
    w(36, 112); w(40, 0x12345678);
    let p = 112;
    const table = (header: number, count: number, stride: number) => {
      const offset = p; p += count * stride;
      w(header, count); w(header + 4, offset);
      return (i: number) => offset + i * stride;
    };
    const strings = table(56, this.strings.length, 4), types = table(64, this.types.length, 4);
    const proto = table(72, this.methods.length, 12), field = table(80, this.fields.length, 8);
    this.fields.forEach(([owner, type, name], i) => {
      h(field(i), owner); h(field(i) + 2, type); w(field(i) + 4, name);
    });
    const method = table(88, this.methods.length, 8);
    const cls = table(96, this.classes.size, 32);
    const align = () => { p = (p + 3) & ~3; };
    const leb = (n: number) => { while (n >= 128) { bytes[p++] = (n & 127) | 128; n >>>= 7; } bytes[p++] = n; };
    const list = (args: string[]) => {
      if (!args.length) return 0;
      align(); const start = p;
      w(p, args.length); p += 4;
      for (const arg of args) { h(p, this.type(arg)); p += 2; }
      return start;
    };
    this.strings.forEach((value, i) => { w(strings(i), p); leb(value.length); p += bytes.write(value, p) + 1; });
    this.types.forEach((name, i) => w(types(i), this.str(name)));
    const offsets = this.methods.map(({ owner, name, args, result, body }, i) => {
      w(proto(i) + 4, this.type(result)); w(proto(i) + 8, list(args));
      h(method(i), this.type(owner)); h(method(i) + 2, i); w(method(i) + 4, this.str(name));
      if (!body) return 0;
      align(); const start = p;
      h(p, args.length + 9); h(p + 2, args.length + 1); h(p + 4, 5); w(p + 12, body.length); p += 16;
      for (const word of body) { h(p, word); p += 2; }
      return start;
    });
    [...this.classes.entries()].forEach(([name, { base, interfaces }], i) => {
      w(cls(i), this.type(name)); w(cls(i) + 8, this.type(base)); w(cls(i) + 12, list(interfaces));
      w(cls(i) + 24, p);
      const calls = this.methods.map((m, k) => m.owner === name && m.body ? k : -1).filter(k => k >= 0);
      const ctors = calls.filter(k => this.methods[k].name === '<init>');
      leb(0); leb(0); leb(ctors.length); leb(calls.length - ctors.length);
      for (const group of [ctors, calls.filter(k => !ctors.includes(k))]) {
        let last = 0;
        for (const k of group) {
          leb(k - last); last = k; leb(1); leb(offsets[k]);
        }
      }
    });
    if (this.sites.length) {
      align(); w(52, p); w(p, 2);
      h(p + 4, 7); h(p + 16, 8);
      const map = p; p += 28;
      const sites = table(map + 8, this.sites.length, 4);
      const handles = table(map + 20, this.handles.length, 8);
      this.handles.forEach(([kind, target], i) => { h(handles(i), kind); h(handles(i) + 4, target); });
      this.sites.forEach((items, i) => {
        w(sites(i), p); leb(items.length);
        for (const [type, n] of items) { bytes[p++] = type | 32; h(p, n); p += 2; }
      });
    }
    w(32, p);
    return bytes.subarray(0, p);
  }
}

const ctx = 'Landroid/content/Context;', activity = 'Landroid/app/Activity;', bundle = 'Landroid/os/Bundle;';
const view = 'Landroid/view/View;', linear = 'Landroid/widget/LinearLayout;', text = 'Landroid/widget/TextView;';
const edit = 'Landroid/widget/EditText;', button = 'Landroid/widget/Button;', chars = 'Ljava/lang/CharSequence;';
const listener = 'Landroid/view/View$OnClickListener;', intent = 'Landroid/content/Intent;', str = 'Ljava/lang/String;';
const manifest = (pkg: string, extra = '') => `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${pkg}">
<uses-permission android:name="android.permission.CAMERA"/>
<application android:label="Sample">
<activity android:name=".Disabled" android:enabled="false"/>
${extra}<activity android:name="Home"/>
<activity-alias android:name=".Icon" android:targetActivity=".Home"><intent-filter>
<action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/>
</intent-filter></activity-alias></application></manifest>`;
export function forms(pkg = 'demo.survey', lambda = false, byName = false) {
  const home = 'L' + pkg.replaceAll('.', '/') + '/Home;', next = home.replace('Home;', 'Detail;');
  const first = new DexSample(), second = new DexSample();
  first.define(home, activity, lambda ? [] : [listener]);
  first.body(home, 'onCreate', [bundle], [
    ...first.call(activity, 'onCreate', [bundle], [8, 9], 'V', 0x6f),
    ...first.instance(0, linear), ...first.constant(1, 1), ...first.call(linear, 'setOrientation', ['I'], [0, 1]),
    ...first.instance(2, edit), ...first.call(view, 'setId', ['I'], [2, 1]),
    ...first.string(3, 'Your name'), ...first.call(text, 'setHint', [chars], [2, 3]),
    ...first.call(linear, 'addView', [view], [0, 2]),
    ...first.instance(2, button), ...first.string(3, 'Continue'), ...first.call(text, 'setText', [chars], [2, 3]),
    ...(lambda ? [...first.lambda(home), 0x070c] : []),
    ...first.call(view, 'setOnClickListener', [listener], [2, lambda ? 7 : 8]),
    ...first.call(linear, 'addView', [view], [0, 2]), ...first.call(activity, 'setContentView', [view], [8, 0])
  ]);
  first.body(home, lambda ? 'continueWith' : 'onClick', [view], [
    ...first.constant(1, 1), ...first.call(activity, 'findViewById', ['I'], [8, 1], view), 0x020c,
    ...first.call(edit, 'getText', [], [2], 'Landroid/text/Editable;'), 0x030c,
    ...first.call('Ljava/lang/Object;', 'toString', [], [3], str), 0x030c,
    ...first.create(4, intent),
    ...(byName ? [...first.call(intent, '<init>', [], [4]), ...first.string(5, pkg + '.Detail'),
      ...first.call(intent, 'setClassName', [ctx, str], [4, 8, 5], intent)]
      : [...first.clazz(5, next), ...first.call(intent, '<init>', [ctx, 'Ljava/lang/Class;'], [4, 8, 5])]),
    ...first.string(6, 'answer'), ...first.call(intent, 'putExtra', [str, str], [4, 6, 3], intent),
    ...first.call(activity, 'startActivity', [intent], [8, 4])
  ]);
  second.define(next, 'Landroidx/appcompat/app/AppCompatActivity;');
  second.body(next, 'onCreate', [bundle], [
    ...second.call(activity, 'getIntent', [], [8], intent), 0x000c, ...second.string(1, 'answer'),
    ...second.call(intent, 'getStringExtra', [str], [0, 1], str), 0x020c,
    ...(lambda ? [...second.concat(next), 0x020c] : []),
    ...second.instance(3, text), ...second.call(text, 'setText', [chars], [3, 2]),
    ...second.call(activity, 'setContentView', [view], [8, 3])
  ]);
  const more = byName ? Array.from({ length: 24 }, (_, i) => '<activity android:name=".Page' + i + '"/>').join('') : '';
  return zip({ 'AndroidManifest.xml': manifest(pkg, more + '<activity android:name=".Detail"/>'),
    'classes.dex': first.encode(), 'classes2.dex': second.encode() });
}

// The Activity, content, event and label callbacks are DEX methods. No
// activity_main.xml, vendor APK or real framework library is needed.
export function composeCounter(pkg: string) {
  const home = 'L' + pkg.replaceAll('.', '/') + '/Home;', label = home.replace('Home;', 'Caption;');
  const component = 'Landroidx/activity/ComponentActivity;', composer = 'Landroidx/compose/runtime/Composer;';
  const state = 'Landroidx/compose/runtime/MutableIntState;', function0 = 'Lkotlin/jvm/functions/Function0;';
  const function2 = 'Lkotlin/jvm/functions/Function2;', function3 = 'Lkotlin/jvm/functions/Function3;';
  const dex = new DexSample();
  dex.define(home, component, [function0, function2]);
  dex.define(label, 'Ljava/lang/Object;', [function3]);
  const field = dex.get(0, 8, home, 'count', state);
  dex.body(home, 'onCreate', [bundle], [
    ...dex.call(component, 'onCreate', [bundle], [8, 9], 'V', 0x6f),
    ...dex.constant(0, 0), ...dex.call('Landroidx/compose/runtime/SnapshotIntStateKt;', 'mutableIntStateOf', ['I'], [0], state, 0x71),
    0x010c, 0x815b, field[1],
    ...dex.call('Landroidx/activity/compose/ComponentActivityKt;', 'setContent',
      [component, 'Landroidx/compose/runtime/CompositionContext;', function2], [8, 0, 8], 'V', 0x71)
  ]);
  dex.body(home, 'invoke', [composer, 'I'], [
    ...field, ...dex.call(state, 'getIntValue', [], [0], 'I', 0x72), 0x010a,
    ...dex.call('Ljava/lang/Integer;', 'toString', ['I'], [1], str, 0x71), 0x020c,
    ...dex.call('Landroidx/compose/material3/TextKt;', 'Text', [str, composer, 'I'], [2, 9, 10], 'V', 0x71),
    ...dex.create(3, label), ...dex.call(label, '<init>', [], [3]),
    ...dex.call('Landroidx/compose/material3/ButtonKt;', 'Button', [function0, function3, composer, 'I'], [8, 3, 9, 10], 'V', 0x71)
  ]);
  dex.body(label, 'invoke', ['Landroidx/compose/foundation/layout/RowScope;', composer, 'I'], [
    ...dex.string(0, 'Next'), ...dex.call('Landroidx/compose/material3/TextKt;', 'Text', [str, composer, 'I'], [0, 10, 11], 'V', 0x71)
  ]);
  dex.body(home, 'invoke', [], [
    ...field, ...dex.call(state, 'getIntValue', [], [0], 'I', 0x72), 0x010a, 0x01d8, 0x0101,
    ...dex.call(state, 'setIntValue', ['I'], [0, 1], 'V', 0x72)
  ]);
  return zip({ 'AndroidManifest.xml': manifest(pkg), 'classes.dex': dex.encode() });
}

function layoutTable() {
  const block = (type: number, header: number, length: number) => {
    const b = Buffer.alloc(length);
    b.writeUInt16LE(type); b.writeUInt16LE(header, 2); b.writeUInt32LE(length, 4); return b;
  };
  const pool = (s: string) => {
    const b = block(1, 28, (38 + s.length) & ~3);
    b.writeUInt32LE(1, 8); b.writeUInt32LE(256, 16); b.writeUInt32LE(32, 20);
    b[32] = s.length; b[33] = s.length; b.write(s, 34); return b;
  };
  const paths = pool('res/layout/main.xml'), types = pool('layout'), keys = pool('main');
  const chunk = block(0x201, 24, 36);
  chunk[8] = 1; chunk[9] = 1;
  chunk.writeUInt32LE(1, 12); chunk.writeUInt32LE(28, 16); chunk.writeUInt32LE(4, 20);
  chunk.writeUInt16LE(1, 24); chunk.writeUInt16LE(0x308, 30);
  const pkg = block(0x200, 288, 288 + types.length + keys.length + chunk.length);
  pkg.writeUInt32LE(0x7f, 8); pkg.writeUInt32LE(288, 268); pkg.writeUInt32LE(288 + types.length, 276);
  Buffer.concat([types, keys, chunk]).copy(pkg, 288);
  const table = block(2, 12, 12 + paths.length + pkg.length);
  table.writeUInt32LE(1, 8); Buffer.concat([paths, pkg]).copy(table, 12);
  return table;
}

export function inflated() {
  const home = 'Lorg/example/Home;', dex = new DexSample(), custom = new DexSample();
  dex.define(home, activity);
  dex.body(home, 'onCreate', [bundle], [
    ...dex.constant(1, 0x7f010001), ...dex.call(activity, 'setContentView', ['I'], [8, 1])
  ]);
  dex.body(home, 'submit', [view], [
    ...dex.constant(1, 0x7f020002), ...dex.call(activity, 'findViewById', ['I'], [8, 1], view), 0x020c,
    ...dex.string(3, 'Saved'), ...dex.call(text, 'setText', [chars], [2, 3])
  ]);
  const badge = 'Lorg/components/Badge;';
  custom.define(badge, view);
  custom.body(badge, '<init>', [ctx], custom.call(view, '<init>', [ctx], [8, 9]));
  custom.body(badge, 'onDraw', ['Landroid/graphics/Canvas;'], [
    ...custom.constant(1, 0xff984529), ...custom.call('Landroid/graphics/Canvas;', 'drawColor', ['I'], [9, 1])
  ]);
  const ns = 'xmlns:android="http://schemas.android.com/apk/res/android"';
  return zip({ 'AndroidManifest.xml': manifest('org.example'), 'classes.dex': dex.encode(), 'resources.arsc': layoutTable(),
    'classes2.dex': custom.encode(),
    'res/drawable/star.xml': '<vector ' + ns + ' android:width="12dp" android:height="12dp" android:viewportWidth="6" android:viewportHeight="6">' +
      '<group><path android:fillColor="#4c8291" android:pathData="M0,0 H6 V6 H0 Z"/></group></vector>',
    'res/layout/main.xml': `<LinearLayout ${ns} android:orientation="vertical" android:padding="12dp">
      <TextView android:id="@0x7f020002" android:text="Ready"/>
      <include layout="@layout/controls"/></LinearLayout>`,
    'res/layout/controls.xml': `<merge ${ns}><CheckBox android:text="Confirm"/><SeekBar android:max="10"/>
      <ImageView android:src="@drawable/star" android:layout_width="32dp" android:layout_height="32dp"/>
      <view class="org.components.Badge" android:layout_width="48dp" android:layout_height="12dp"/>
      <Button android:text="Submit" android:onClick="submit"/></merge>` });
}

export function draw() {
  const home = 'Lio/panel/Home;', custom = 'Lio/panel/Badge;', canvas = 'Landroid/graphics/Canvas;';
  const first = new DexSample(), second = new DexSample();
  first.define(home, activity);
  first.body(home, 'onCreate', [bundle], [
    ...first.instance(0, custom), ...first.call(activity, 'setContentView', [view], [8, 0])
  ]);
  second.define(custom, view);
  second.body(custom, '<init>', [ctx], second.call(view, '<init>', [ctx], [8, 9]));
  second.body(custom, 'onDraw', [canvas], [
    ...second.constant(1, 0xff31786e), ...second.call(canvas, 'drawColor', ['I'], [9, 1])
  ]);
  return zip({ 'AndroidManifest.xml': manifest('io.panel'), 'classes.dex': first.encode(), 'classes2.dex': second.encode() });
}

export function panels() {
  const owner = 'Lui/panels/Home;', editor = 'Lui/panels/Editor;', detail = 'Lui/panels/Detail;';
  const prefix = 'Landroidx/fragment/app/', host = prefix + 'FragmentActivity;', fragment = prefix + 'Fragment;';
  const manager = prefix + 'FragmentManager;', tx = prefix + 'FragmentTransaction;';
  const args = ['Landroid/view/LayoutInflater;', 'Landroid/view/ViewGroup;', bundle];
  const dex = new DexSample();
  dex.define(owner, host);
  dex.body(owner, 'onCreate', [bundle], [
    ...dex.constant(1, 0x7f010001), ...dex.call(activity, 'setContentView', ['I'], [8, 1])
  ]);
  dex.body(owner, 'next', [view], [
    ...dex.call(host, 'getSupportFragmentManager', [], [8], manager), 0x000c,
    ...dex.call(manager, 'beginTransaction', [], [0], tx), 0x010c,
    ...dex.create(2, detail), ...dex.call(detail, '<init>', [], [2]),
    ...dex.constant(3, 0x7f020005), ...dex.call(tx, 'replace', ['I', fragment], [1, 3, 2], tx),
    ...dex.string(3, 'detail'), ...dex.call(tx, 'addToBackStack', [str], [1, 3], tx),
    ...dex.call(tx, 'commit', [], [1], 'I')
  ]);
  for (const [name, widget] of [[editor, edit], [detail, text]]) {
    dex.define(name, fragment);
    dex.returns(name, 'onCreateView', args, view, [
      ...dex.call(fragment, 'requireContext', [], [8], ctx), 0x010c, ...dex.instance(0, widget, 1),
      ...dex.string(2, name === editor ? 'Draft' : 'Details'), ...dex.call(text, 'setText', [chars], [0, 2])
    ]);
  }
  return zip({ 'AndroidManifest.xml': manifest('ui.panels'), 'classes.dex': dex.encode(), 'resources.arsc': layoutTable(),
    'res/layout/main.xml': '<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android" android:orientation="vertical">' +
      '<Button android:text="Next" android:onClick="next"/>' +
      '<androidx.fragment.app.FragmentContainerView android:id="@0x7f020005" android:name=".Editor" android:layout_width="match_parent"/>' +
      '</LinearLayout>' });
}

export function recycled() {
  const dex = new DexSample();
  const owner = 'Lui/list/Home;', rv = 'Landroidx/recyclerview/widget/RecyclerView;';
  const layout = 'Landroidx/recyclerview/widget/LinearLayoutManager;', manager = rv.replace(';', '$LayoutManager;');
  const baseAdapter = rv.replace(';', '$Adapter;'), adapter = 'Lui/list/Contacts;';
  const baseHolder = rv.replace(';', '$ViewHolder;'), holder = 'Lui/list/Row;';
  const group = 'Landroid/view/ViewGroup;';
  dex.define(owner, activity);
  dex.body(owner, 'onCreate', [bundle], [
    ...dex.instance(0, rv), ...dex.instance(1, layout), ...dex.call(rv, 'setLayoutManager', [manager], [0, 1]),
    ...dex.create(2, adapter), ...dex.call(adapter, '<init>', [], [2]),
    ...dex.call(rv, 'setAdapter', [baseAdapter], [0, 2]), ...dex.call(activity, 'setContentView', [view], [8, 0])
  ]);
  dex.define(holder, baseHolder);
  dex.body(holder, '<init>', [view], dex.call(baseHolder, '<init>', [view], [8, 9]));
  dex.define(adapter, baseAdapter, [listener]);
  dex.returns(adapter, 'getItemCount', [], 'I', dex.constant(0, 4));
  dex.returns(adapter, 'onCreateViewHolder', [group, 'I'], holder, [
    ...dex.call(view, 'getContext', [], [9], ctx), 0x010c, ...dex.instance(2, button, 1),
    ...dex.call(view, 'setOnClickListener', [listener], [2, 8]),
    ...dex.create(0, holder), ...dex.call(holder, '<init>', [view], [0, 2])
  ]);
  dex.body(adapter, 'onBindViewHolder', [holder, 'I'], [
    ...dex.get(0, 9, baseHolder, 'itemView', view), ...dex.call(baseHolder, 'getBindingAdapterPosition', [], [9], 'I'), 0x010a,
    ...dex.call(str, 'valueOf', ['I'], [1], str, 0x71), 0x020c, ...dex.call(text, 'setText', [chars], [0, 2])
  ]);
  dex.body(adapter, 'onClick', [view], [
    ...dex.string(1, 'Selected'), ...dex.call(text, 'setText', [chars], [9, 1]),
    ...dex.constant(1, 0), ...dex.call(baseAdapter, 'notifyItemChanged', ['I'], [8, 1])
  ]);
  return zip({ 'AndroidManifest.xml': manifest('ui.list'), 'classes.dex': dex.encode() });
}

export function network(url: string, internet = true) {
  const home = 'Lsample/client/Home;', dex = new DexSample();
  const address = 'Ljava/net/URL;', connection = 'Ljava/net/HttpURLConnection;', raw = 'Ljava/net/URLConnection;';
  const input = 'Ljava/io/InputStream;', json = 'Lorg/json/JSONObject;';
  dex.define(home, activity);
  dex.body(home, 'onCreate', [bundle], [
    ...dex.create(0, address), ...dex.string(1, url), ...dex.call(address, '<init>', [str], [0, 1]),
    ...dex.call(address, 'openConnection', [], [0], raw), 0x020c,
    ...dex.call(connection, 'getResponseCode', [], [2], 'I'), 0x030a,
    ...dex.call(connection, 'getInputStream', [], [2], input), 0x040c,
    ...dex.call(input, 'readAllBytes', [], [4], '[B'), 0x050c,
    ...dex.create(1, str), ...dex.call(str, '<init>', ['[B'], [1, 5]),
    ...dex.call(str, 'toString', [], [1], str), 0x010c,
    ...dex.create(0, json), ...dex.call(json, '<init>', [str], [0, 1]),
    ...dex.string(1, 'label'), ...dex.call(json, 'getString', [str], [0, 1], str), 0x020c,
    ...dex.instance(3, text), ...dex.call(text, 'setText', [chars], [3, 2]),
    ...dex.call(activity, 'setContentView', [view], [8, 3])
  ]);
  const xml = manifest('sample.client');
  return zip({ 'AndroidManifest.xml': internet ? xml.replace('permission.CAMERA', 'permission.INTERNET') : xml,
    'classes.dex': dex.encode() });
}
