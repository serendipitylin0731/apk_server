import type { ApkArchive } from './apk-archive';
import type { ApkResourceTable } from './apk-resources';
import { ensure, readDex } from './canvas-dex';
import { compileCanvas } from './canvas-compiler';
import launch = require('./canvas-runtime');
import java = require('./canvas-java');
import streams = require('./canvas-io');
import bitmap = require('./canvas-bitmap');
import graphics = require('./canvas-graphics');
import storage = require('./canvas-storage');
import dialogs = require('./canvas-dialog');
import audio = require('./canvas-audio');
import android = require('./canvas-android');
import screen = require('./canvas-screen');

const adapters = [java, streams, bitmap, graphics, storage, dialogs, audio, android, screen];
export interface CanvasApp {
  assets: ReadonlyMap<string, number>;
  render(nonce: string): string;
}

export async function prepareCanvas(apk: ApkArchive, table: ApkResourceTable, packageName: string,
  activity: string, signal?: AbortSignal): Promise<CanvasApp> {
  const prefix = 'L' + packageName.replaceAll('.', '/') + '/';
  const dex = readDex(await apk.read('classes.dex', 512 * 1024, signal));
  const { types, parents, methods, fields, initial } = dex.info;
  const full = activity.startsWith('.') ? packageName + activity : activity;
  const activityType = types.indexOf('L' + full.replaceAll('.', '/') + ';');
  const view = types.indexOf(prefix + 'MeadowView;');
  const implementsMethod = (owner: number, signature: string) => dex.bodies.some(({ id }) => {
    const m = methods[id];
    return m.owner === owner && !m.static && m.name + '(' + m.args.join('') + ')' + m.result === signature;
  });
  // This compatibility profile needs an Activity, a Canvas View and the
  // application's accessibility provider. Never guess the UI from filenames.
  ensure(packageName === 'com.cloudmeadow.game' && activityType >= 0 && view >= 0 &&
    types[parents[activityType]] === 'Landroid/app/Activity;' && types[parents[view]] === 'Landroid/view/View;' &&
    parents.every((p, i) => p < 0 || types[i].startsWith(prefix)) &&
    ['<init>()V', 'onCreate(Landroid/os/Bundle;)V', 'onResume()V', 'onPause()V', 'onBackPressed()V']
      .every(signature => implementsMethod(activityType, signature)) &&
    ['onDraw(Landroid/graphics/Canvas;)V', 'onTouchEvent(Landroid/view/MotionEvent;)Z',
      'getAccessibilityNodeProvider()Landroid/view/accessibility/AccessibilityNodeProvider;']
      .every(signature => implementsMethod(view, signature)),
    '未识别此版本的 Meadow 画布入口');
  const assets = new Map<string, number>();
  let assetBudget = 96 * 1024 * 1024;
  for (const file of apk.names()) {
    if (!/^assets\/[\w./-]{1,160}\.(?:webp|png|ttf|tsv|txt)$/.test(file)) { continue; }
    const size = apk.size(file)!;
    ensure(size <= 3 * 1024 * 1024 && assets.size < 4096 && (assetBudget -= size) >= 0, '图片或字体超过预览上限');
    assets.set(file, size);
  }
  ensure(['assets/art/themes.tsv', 'assets/art/skins.tsv', 'assets/art/tile-digests.txt',
    'assets/art/blackMask.png', 'assets/art/block_bg.png'].every(f => assets.has(f)), '缺少 Meadow 的素材索引或图片');
  const resources: Record<number, string> = {};
  for (const [i, id] of initial) {
    if (typeof id !== 'number' || !/^R\$(?:raw|string);$/.test(types[fields[i].owner].slice(prefix.length))) { continue; }
    const value = table.resolve('@0x' + id.toString(16));
    if (/^res\/[\w./-]{1,160}\.(?:wav|mp3)$/.test(value)) {
      const size = apk.size(value);
      if (size && size <= 3 * 1024 * 1024) { assets.set(value, size); }
    }
    resources[id] = value;
  }
  const { data, script } = compileCanvas(dex);
  // Only fixed code templates and numeric operands form JavaScript. No DEX
  // string, identifier, path or label is interpolated into executable syntax.
  const serialized = JSON.stringify({ ...data, packageName, activityType, assets: [...assets], resources })
    .replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
  ensure(serialized.length < 2 * 1024 * 1024, '界面数据过大');
  const entry = '(' + launch.toString() + ')(' + serialized + ',' + script + ',[' + adapters.map(fn => fn.toString()).join(',') + ']);';
  return { assets, render(nonce) {
    if (!/^[a-zA-Z0-9+/_=-]+$/.test(nonce)) { throw new Error('无效的页面随机数。'); }
    return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; media-src data:; font-src data:; img-src data:; base-uri 'none'; form-action 'none';">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;overflow:hidden;background:#172023;color:#f0f6f6;font:14px/1.6 system-ui,sans-serif}
canvas{display:block;width:100vw;height:100vh;touch-action:none;outline:none;user-select:none}
#status{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);text-align:center;background:#172023ed;padding:12px 18px;border-radius:12px;width:max-content;max-width:90vw;overflow-wrap:anywhere;pointer-events:none}
#status.toast{top:auto;bottom:8%}#status.error{color:#ffd9bf}
#controls,#live{position:fixed;left:-9999px;width:1px;height:1px;overflow:hidden}
dialog{color:#263338;border:none;background:#fff;border-radius:20px;width:min(90vw,400px);padding:22px}
dialog::backdrop{background:#0a1d2566}h2{font-size:18px;margin:0 0 12px}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;max-height:55vh;overflow:auto}
input{width:100%;font:inherit;padding:9px;border-radius:8px;border:1px solid #69847c}
footer{display:flex;justify-content:flex-end;gap:10px;margin-top:20px}button{color:#236353;background:#e6f3ee;border:0;border-radius:20px;padding:8px 18px;cursor:pointer;font:inherit}button:last-child{color:white;background:#236353}
</style></head><body>
<canvas tabindex="0" aria-label="应用画布" aria-busy="true"></canvas>
<div id="status" role="status">正在加载画布和素材…</div>
<div id="controls"></div><div id="live" aria-live="polite"></div><dialog id="prompt"></dialog>
<input id="files" type="file" multiple hidden accept="image/*,.zip">
<script nonce="${nonce}">${entry}</script></body></html>`;
  } };
}
