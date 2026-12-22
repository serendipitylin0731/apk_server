import type { ApkArchive } from './apk-archive';
import type { AppInfo } from './app-inspection';
import type { ApkResourceTable } from './apk-resources';
import { interfaceResources } from './canvas-resources';
import { dimensions } from './apk-images';
import { dexLimits, ensure, readDex } from './canvas-dex';
import { compileCanvas } from './canvas-compiler';
import { requireMemory } from './memory';
import launch = require('./canvas-runtime');
import java = require('./canvas-java');
import streams = require('./canvas-io');
import network = require('./canvas-network');
import bitmap = require('./canvas-bitmap');
import graphics = require('./canvas-graphics');
import storage = require('./canvas-storage');
import database = require('./canvas-database');
import dialogs = require('./canvas-dialog');
import audio = require('./canvas-audio');
import android = require('./canvas-android');
import widgets = require('./canvas-widgets');
import compose = require('./canvas-compose');
import recycler = require('./canvas-recycler');
import layouts = require('./canvas-layout');
import drawable = require('./canvas-drawable');
import activity = require('./canvas-activity');
import fragments = require('./canvas-fragments');
import navigation = require('./canvas-navigation');
import screen = require('./canvas-screen');

const adapters = [java, streams, network, bitmap, graphics, storage, database, dialogs, audio, android,
  widgets, recycler, layouts, drawable, activity, fragments, navigation, compose, screen];
export interface CanvasEntry {
  name: string;
  type: number;
  kind: 'canvas' | 'activity';
}
export interface CanvasApp {
  compose: boolean;
  partial: boolean;
  assets: ReadonlyMap<string, number>;
  entries: CanvasEntry[];
  render(nonce: string, type?: number): string;
}
const descriptor = (name: string) => 'L' + name.replaceAll('.', '/') + ';';
const activities = new Set(['Landroid/app/Activity;', 'Landroid/app/ListActivity;', 'Landroid/app/ExpandableListActivity;',
  'Landroidx/activity/ComponentActivity;', 'Landroidx/fragment/app/FragmentActivity;',
  'Landroidx/appcompat/app/AppCompatActivity;', 'Landroid/support/v7/app/AppCompatActivity;']);

export async function prepareCanvas(apk: ApkArchive, table: ApkResourceTable, app: AppInfo,
  layouts: ReadonlyMap<string, Buffer>, signal?: AbortSignal, preferred?: string): Promise<CanvasApp> {
  ensure(app.dex.length <= dexLimits.files, '代码文件过多');
  const inputs: Buffer[] = [];
  const memory = await requireMemory();
  // Keep room for the linked code, resource tables and serialized page.
  let budget = Math.min(dexLimits.bytes, Math.floor(memory / 4));
  // Debug builds often split application classes and large platform
  // libraries into different DEX files. Retain small shards first when
  // they cannot all fit. The same aggregate and per-method limits apply.
  const partial = app.dex.reduce((sum, name) => sum + apk.size(name)!, 0) > budget;
  const files = partial ? app.dex.slice().sort((a, b) => apk.size(a)! - apk.size(b)!) : app.dex;
  for (const file of files) {
    const size = apk.size(file)!;
    if (size > budget) continue;
    budget -= size;
    inputs.push(await apk.read(file, size, signal));
  }
  ensure(inputs.length, '代码文件超过当前解析预算，保留可单独打开的资源');
  const packageName = app.pkg;
  const selected = preferred ? [preferred] : app.activities.slice(0, 24);
  const roots = selected.map(descriptor);
  function link(targets: string[]) {
    const dex = readDex(inputs, targets);
    return { targets, dex, ...compileCanvas(dex) };
  }
  // A large or unsupported optional screen must not block the launcher.
  let linked;
  try { linked = link(roots); }
  catch (e) { if (roots.length < 2) throw e; linked = link(roots.slice(0, 1)); }
  const resources = await interfaceResources(apk, table, layouts, linked.data, linked.references, packageName, signal);
  if (resources.custom.size) {
    // The inflater may be the only reference to a custom View. Such classes
    // need not appear in the launcher DEX or in any invoke instruction.
    try { linked = link([...linked.targets, ...resources.custom]); }
    catch { /* An unsupported View can still be shown as a container. */ }
  }
  const { dex, data, script } = linked;
  const { types, parents, methods } = dex.info;
  const own = new Set(dex.bodies.map(b => b.id));
  const implementsMethod = (owner: number, signature: string) => methods.some((m, id) =>
    own.has(id) && m.owner === owner && !m.static && m.name + '(' + m.args.join('') + ')' + m.result === signature);
  const entries: CanvasEntry[] = [];
  const drawing = methods.some((m, i) => own.has(i) && m.name === 'onDraw' && m.args[0] === 'Landroid/graphics/Canvas;');
  const widgets = methods.some(m => m.name === 'setContentView' && m.args[0] === 'I');
  const composition = methods.some(m => types[m.owner] === 'Landroidx/activity/compose/ComponentActivityKt;' &&
    (m.name === 'setContent' || m.name === 'setContent$default'));
  const setsContent = composition || methods.some(m => ['setContentView', 'addContentView', 'setListAdapter', 'beginTransaction'].includes(m.name)
    || m.name === '<init>' && activities.has(types[m.owner]) && m.args[0] === 'I');
  for (const name of new Set([...selected, ...app.activities.slice(0, 512)])) {
    const type = types.indexOf(descriptor(name));
    if (type < 0 || !implementsMethod(type, '<init>()V')) continue;
    let parent = type, create = false;
    while (parents[parent] >= 0) {
      create ||= implementsMethod(parent, 'onCreate(Landroid/os/Bundle;)V');
      parent = parents[parent];
    }
    if (!activities.has(types[parent]) || !create || (!setsContent && !drawing)) continue;
    entries.push({ name, type, kind: drawing && !widgets ? 'canvas' : 'activity' });
  }
  if (!entries.length || (preferred && entries[0].name !== preferred)) {
    const type = types.indexOf(roots[0]), parent = types[parents[type]];
    if (parent && !activities.has(parent)) throw new Error('入口依赖 ' + parent.slice(1, -1).replaceAll('/', '.') + '，缺少对应的页面接口。');
    throw new Error('未找到可执行的 Activity 界面入口。');
  }
  const assets = new Map<string, number>();
  let assetBudget = 96 * 1024 * 1024;
  for (const file of apk.names()) {
    if (layouts.has(file)) continue;
    if (!/^(?:assets|res)\/.{1,340}\.(?:png|jpe?g|gif|webp|bmp|ttf|otf|tsv|txt|json|xml|csv|properties|dat|bin|wav|mp3|ogg|m4a|aac)$/i.test(file)) continue;
    const size = apk.size(file)!;
    if (size > 3 * 1024 * 1024 || assets.size >= 5200 || size > assetBudget) continue;
    assetBudget -= size; assets.set(file, size);
  }
  const manifest = app.manifestEntries.map(entry => ({ ...entry, label: table.resolve(entry.label).slice(0, 240) }));
  const payload = { ...data, memory, packageName, internet: app.internet, manifest, activities: entries, assets: [...assets], ...resources.payload };
  // Identifiers and resource text are data. Only the compiler's fixed
  // instruction templates and validated numbers form executable source.
  const serialized = JSON.stringify(payload).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
  ensure(serialized.length < 3200000, '界面数据过大');
  const entry = '(' + launch.toString() + ')(' + serialized + ',' + script + ',[' + adapters.map(fn => fn.toString()).join(',') + '],';
  return { assets, entries, partial, compose: composition, render(nonce, type = entries[0].type) {
    ensure(entries.some(e => e.type === type), '未知的页面入口');
    if (!/^[a-zA-Z0-9+/_=-]+$/.test(nonce)) { throw new Error('无效的页面随机数。'); }
    return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src about:; connect-src ${app.internet ? 'https: http:' : "'none'"}; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; media-src data:; font-src data:; img-src data:; base-uri 'none'; form-action 'none';">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;overflow:hidden;background:#172023;color:#f0f6f6;font:14px/1.6 system-ui,sans-serif}
[hidden]{display:none!important}
#close-activity{position:fixed;z-index:201;right:8px;top:8px;color:#fff;background:#1b292eb8;border:0;border-radius:14px;padding:6px 10px;cursor:pointer}
#activity{position:fixed;inset:0;border:0;width:100vw;height:100vh;z-index:200;background:#fafafa}
#widgets{width:100vw;height:100vh;background:#fafafa;color:#212121;overflow:auto}
#widgets>.view{min-width:0;min-height:0}
.view{box-sizing:border-box;position:relative;min-width:0;min-height:0;max-width:100%;flex:none;white-space:pre-wrap;overflow-wrap:anywhere;align-self:flex-start;font:inherit;color:inherit}
.group{display:flex;align-items:flex-start}
.layer{display:grid;grid-template: minmax(0,1fr) / minmax(0,1fr)}
.layer>.view{grid-area:1 / 1}
button.view{border:0;cursor:pointer;padding:8px 16px;min-width:64px;min-height:40px;border-radius:5px;background:#e2e2e2;box-shadow:0 1px 2px #0002}
button.view:active{filter:brightness(.88)}
input.view,textarea.view,select.view{border:0;border-bottom:1px solid #777;padding:8px 4px;background:transparent;min-height:40px}
label.view{display:flex;align-items:center;min-height:40px;gap:8px}
.view[aria-disabled=true]{opacity:.5;pointer-events:none}
progress.view{appearance:none;height:6px;accent-color:#187566}
progress.view::-webkit-progress-bar{background:linear-gradient(to right,#8dc5bd var(--secondary,0%),#d5e1df var(--secondary,0%));border-radius:4px}
progress.view::-webkit-progress-value{background:#187566;border-radius:4px}
#app-progress{position:fixed;inset:0 0 auto;width:100%;height:3px;z-index:90;pointer-events:none}
.view img{display:block;width:100%;height:100%;object-fit:contain}
canvas.view{display:block;touch-action:none}
#surface{display:block;width:100vw;height:100vh;touch-action:none;outline:none;user-select:none}
#status{z-index:100;position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);text-align:center;background:#172023ed;padding:12px 18px;border-radius:12px;width:max-content;max-width:90vw;overflow-wrap:anywhere;pointer-events:none}
#status.toast{top:auto;bottom:8%}#status.error{color:#ffd9bf}
#controls,#live{position:fixed;left:-9999px;width:1px;height:1px;overflow:hidden}
dialog{color:#263338;border:none;background:#fff;border-radius:20px;width:min(90vw,400px);padding:22px}
dialog::backdrop{background:#0a1d2566}h2{font-size:18px;margin:0 0 12px}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;max-height:55vh;overflow:auto}
dialog>input{width:100%;font:inherit;padding:9px;border-radius:8px;border:1px solid #69847c}
footer{display:flex;justify-content:flex-end;gap:10px;margin-top:20px}footer button{color:#236353;background:#e6f3ee;border:0;border-radius:20px;padding:8px 18px;cursor:pointer;font:inherit}footer button:last-child{color:white;background:#236353}
</style></head><body>
<main id="widgets" hidden></main><canvas id="surface" tabindex="0" aria-label="应用画布" aria-busy="true"></canvas>
<div id="status" role="status">正在加载界面和资源…</div>
<div id="controls"></div><div id="live" aria-live="polite"></div><dialog id="prompt"></dialog>
<input id="files" type="file" multiple hidden accept="image/*,.zip">
<script nonce="${nonce}">${entry}${type},${dimensions.toString()});</script></body></html>`;
  } };
}
