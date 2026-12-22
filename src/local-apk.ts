import * as path from 'node:path';
import { ApkArchive } from './apk-archive';
import { inspectApk, qualifiedName, type Inspection } from './app-inspection';
import { parseApkResources, parseApkXml } from './apk-resources';
import { buildApkLayout, buildImagePage } from './apk-layout';
import { imageCandidates, readGallery, readImages } from './apk-images';
import { portableLayouts } from './apk-portable';
import { launchWindow } from './apk-launch';
import type { CanvasApp } from './canvas-page';
import type { PythonApp } from './apk-service';
import { aborted, Progress } from './types';

const mib = 1024 ** 2;
interface Page { id: string; label: string; deferred?: string; webRoot?: string }
export interface LocalState {
  kind: 'web' | 'layout' | 'canvas' | 'activity' | 'images' | 'info'; title: string; packageName: string; version: string; activity: string;
  inspection?: Inspection; detail: string; pages: Page[]; selected: string;
}
export interface PageDocument { state: LocalState; page: string; rail?: PythonApp; api?: PythonApp; canvas?: CanvasApp }
export interface LocalApk {
  initial: string;
  activity(name: string, nonce: string, signal?: AbortSignal): Promise<PageDocument>;
  render(id: string, nonce: string): PageDocument;
  display(id: string, nonce: string, signal?: AbortSignal): Promise<PageDocument>;
}

function webPriority(file: string): number {
  if (/^(assets\/)?(?:public|www)\/index\.html?$/i.test(file)) { return 0; }
  return /(?:^|\/)index\.html?$/i.test(file) ? 1 : 2;
}

interface WebSource {
  files: Map<string, Buffer>;
  pages: Page[];
  incomplete: boolean;
  api?: PythonApp;
  rail?: PythonApp;
}
async function readWeb(archive: ApkArchive, nested: boolean, signal: AbortSignal | undefined,
  exclude: Set<string>, budget: { files: number; bytes: number }): Promise<WebSource> {
  const names = archive.names().filter(name => (nested || name.startsWith('assets/')) && !exclude.has(name));
  const html = names.filter(name => /\.html?$/i.test(name) && archive.size(name)! <= 256 * 1024)
    .sort((a, b) => webPriority(a) - webPriority(b) || a.length - b.length || a.localeCompare(b));
  const files = new Map<string, Buffer>();
  if (!html.length) { return { files, pages: [], incomplete: false }; }
  // The hosting root can be above a pages/ or views/ directory. Keep shared
  // siblings available for ../ references without including native payloads.
  const root = /^(assets\/(?:www|public))(?:\/|$)/i.exec(html[0])?.[1];
  const folder = root ?? (nested ? path.posix.dirname(html[0]) : 'assets');
  const prefix = folder === '.' ? '' : folder + '/';
  const assets = names.filter(name => name.startsWith(prefix) && /\.(?:html?|m?js|css|json|txt|csv|tsv|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf)$/i.test(name));
  const rank = (file: string) => /\.html?$/i.test(file) ? 0 : /\.(?:css|m?js)$/i.test(file) ? 1 : 2;
  assets.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  let incomplete = false;
  // Read the selected entry first even if the APK has many auxiliary pages.
  for (const name of [html[0], ...assets.filter(n => n !== html[0])]) {
    exclude.add(name);
    const size = archive.size(name)!;
    if (!budget.files || size > 2 * mib || size > budget.bytes) { incomplete = true; continue; }
    files.set(name.slice(prefix.length), await archive.read(name, size, signal));
    budget.files--; budget.bytes -= size;
  }
  const pages = html.filter(name => name.startsWith(prefix) && files.has(name.slice(prefix.length)))
    .slice(0, 80).map(label => ({ id: 'web:' + label.slice(prefix.length), label }));
  return { files, pages, incomplete };
}

export async function openLocalApk(file: string, fallbackName: string, progress: Progress, signal?: AbortSignal): Promise<LocalApk> {
  progress('正在读取 APK 清单和界面资源');
  const apk = await ApkArchive.open(file, signal);
  let nested: ApkArchive | undefined;
  try {
    const notes: string[] = [];
    const tableSize = apk.size('resources.arsc');
    let table = parseApkResources();
    if (tableSize && tableSize <= 4 * mib) {
      try { table = parseApkResources(await apk.read('resources.arsc', 4 * mib, signal)); }
      catch { aborted(signal); notes.push('部分资源名称无法解析。'); }
    } else if (tableSize) { notes.push('资源表超过轻量读取上限。'); }
    const manifest = parseApkXml(await apk.read('AndroidManifest.xml', 512 * 1024, signal));
    if (manifest.name !== 'manifest') { throw new Error('APK 的 AndroidManifest.xml 缺少 manifest 根节点。'); }
    const analysis = inspectApk(apk, manifest);
    const { pkg, app, report } = analysis;
    const label = table.resolve(app?.attributes['android:label'] ?? '');
    const meta = { title: label && !label.startsWith('@') ? label : pkg || fallbackName, packageName: pkg,
      version: table.resolve(manifest.attributes['android:versionName'] ?? ''), activity: analysis.launcher || analysis.activities[0] || '', inspection: report };
    // A single package may have several web roots plus an Activity. Keep
    // their scripts, link targets and service bindings separate, with one
    // combined allocation budget. A Python entry can serve external assets.
    const sources: WebSource[] = [];
    const budget = { files: 256, bytes: 8 * mib };
    async function collect(archive: ApkArchive, embedded: boolean) {
      const exclude = new Set<string>();
      for (let i = 0; i < 3 && budget.files && budget.bytes; i++) {
        const source = await readWeb(archive, embedded, signal, exclude, budget);
        if (source.incomplete) notes.push('部分网页资源超过轻量预览预算，页面可能不完整。');
        if (!source.pages.length) break;
        if (embedded) for (const p of source.pages) p.label = 'app.imy/' + p.label;
        sources.push(source);
      }
    }
    await collect(apk, false);
    const bundled = 'assets/chaquopy/app.imy';
    const bundleSize = apk.size(bundled);
    if (bundleSize) {
      if (bundleSize <= 8 * mib) {
        try {
          const bytes = await apk.read(bundled, 8 * mib, signal);
          nested = await ApkArchive.open(bytes, signal);
          await collect(nested, true);
          const { readPythonApp } = await import('./apk-service');
          for (const source of sources) {
            const detected = await readPythonApp(apk, nested, bytes, source.files, signal);
            if (!detected) continue;
            if (detected.rail) source.rail = detected.service; else source.api = detected.service;
            if ('unavailable' in detected.service) report.limits.push(detected.service.unavailable);
            else report.engines.push('Python 3.13 · ' + detected.service.mode.toUpperCase());
          }
          if (!sources.some(s => s.rail || s.api) && nested.names().some(key => /\.pyc?$/.test(key))) {
            report.limits.push('已找到 Python 代码，未识别出受支持的包内 API 服务。');
          }
        } catch { aborted(signal); notes.push('内嵌应用资源包无法读取。'); }
      } else { notes.push('内嵌应用资源包超过 8 MiB 的轻量读取上限。'); }
    }
    const rank = (source: WebSource) => source.api || source.rail ? -1 : webPriority(source.pages[0].label);
    sources.sort((a, b) => rank(a) - rank(b));
    const webPages = new Map<string, { source: WebSource; file: string }>();
    for (const [i, source] of sources.entries()) {
      const webRoot = i ? 'web' + i + ':' : 'web:';
      for (const p of source.pages) {
        const file = p.id.slice(4);
        p.id = webRoot + file;
        if (i) p.webRoot = webRoot;
        webPages.set(p.id, { source, file });
      }
    }
    const preferWeb = sources.length && rank(sources[0]) <= 0;
    const layouts = new Map<string, Buffer>();
    const layoutNames = new Map(table.layouts().map(item => [item.path, item.name]));
    for (const name of apk.names()) {
      if (/^res\/layout(?:-[\w-]+)?\/[^/]+\.xml$/.test(name)) {
        layoutNames.set(name, path.posix.basename(name, '.xml'));
      }
    }
    const priority = (key: string) => /^(activity_main|main|fragment_main)$/.test(layoutNames.get(key)!) ? 0 : 1;
    let layoutBytes = 0;
    const pages: Page[] = [];
    for (const name of [...layoutNames.keys()].sort((a, b) => priority(a) - priority(b) || Number(!a.startsWith('res/layout/')) - Number(!b.startsWith('res/layout/')) || a.localeCompare(b))) {
      const size = apk.size(name);
      if (!size || size > 512 * 1024 || layoutBytes + size > 3 * mib || layouts.size >= 384) { continue; }
      layouts.set(name, await apk.read(name, size, signal)); layoutBytes += size;
      pages.push({ id: 'layout:' + name, label: layoutNames.get(name) + ' · ' + name });
    }
    const abi = [...apk.abis].sort().join('、');
    if (pages.length) report.engines.push('XML 布局');
    if (sources.length) report.engines.push('网页');
    const portable = new Map<string, Awaited<ReturnType<typeof portableLayouts>>[number]>();
    for (const layout of await portableLayouts(apk, report.limits, signal)) {
      const id = 'portable:' + portable.size;
      portable.set(id, layout);
      if (!report.engines.includes(layout.engine)) report.engines.push(layout.engine);
      pages.splice(portable.size - 1, 0, { id, label: layout.engine + ' 静态布局 · ' + layout.file + ' · ' + portable.size });
    }
    const labels = new Map(analysis.manifestEntries.map(entry => [entry.name, table.resolve(entry.label).slice(0, 110)]));
    const caption = (name: string) => {
      const label = labels.get(name);
      return label && !label.startsWith('@') && label !== name ? label + ' · ' + name : name;
    };
    let canvas: CanvasApp | undefined;
    const interactive = new Map<string, CanvasApp['entries'][number]>();
    if (analysis.dex.length && analysis.activities.length && !preferWeb) {
      progress('正在识别应用入口、控件和绘图接口');
      try {
        const { prepareCanvas } = await import('./canvas-page');
        canvas = await prepareCanvas(apk, table, analysis, layouts, signal);
        if (canvas.partial) report.limits.push('DEX 总量超过当前解析预算，仅载入部分分卷，部分代码可能缺失。');
        const items = canvas.entries.map((entry, i) => {
          const id = entry.kind + ':' + (i === 0 ? 'main' : entry.type);
          interactive.set(id, entry);
          return { id, label: (entry.kind === 'canvas' ? '交互画布' : canvas?.compose ? 'Compose / Android' : '交互界面') + ' · ' + caption(entry.name) };
        });
        if (analysis.launcher && canvas.entries[0].name !== analysis.launcher) {
          report.limits.push('启动页未能加载，已列出其他兼容页面。');
        }
        if (analysis.internet) report.components.push('声明联网权限，可通过浏览器发出 HTTP 请求');
        if (canvas.compose && !report.engines.includes('Jetpack Compose')) report.engines.push('Jetpack Compose');
        report.engines.push(...new Set(canvas.entries.map(e => e.kind === 'canvas' ? 'Canvas' : 'Android 控件')));
        pages.unshift(...items);
      } catch (error) {
        aborted(signal);
        report.limits.push(error instanceof Error ? error.message : '无法识别应用的界面入口。');
      }
    } else if (analysis.dex.length && !analysis.activities.length) {
      report.limits.push('清单中没有可用的 Activity 入口。');
    }
    const available = new Set(canvas?.entries.map(entry => entry.name));
    const deferred = new Map<string, string>();
    if (analysis.dex.length && (canvas || preferWeb || analysis.activities.length > 1)) {
      for (const [i, name] of analysis.activities.slice(0, 512).entries()) {
        if (available.has(name)) continue;
        const id = 'entry:' + i;
        deferred.set(id, name);
        pages.push({ id, label: '按需分析 · ' + caption(name), deferred: name });
      }
      // Do not present an unverified secondary activity as a successful start.
      if (deferred.size) report.components.push(`${deferred.size} 个入口可按需分析`);
    }
    if (analysis.activities.length > 512) report.limits.push('最多列出 512 个 Activity 入口。');
    if (report.engines.includes('Flutter')) report.limits.push('可读取包内声明式 JSON 界面，不执行 Dart 原生代码。');
    if (report.engines.includes('Unity')) report.limits.push('可读取独立 UXML 布局，不运行游戏场景和脚本。');
    if (report.engines.includes('React Native')) report.limits.push('可提取 JavaScript 中的静态控件，不执行原生模块或 Hermes。');
    const info = (report.limits.length ? report.limits.join(' ') : '安装包内未找到可预览的网页、布局或可执行的 Activity。') +
      (abi ? ' 包含原生库：' + abi + '。' : '');
    const web = sources.flatMap(s => s.pages);
    if (preferWeb || !canvas && sources.length && rank(sources[0]) === 1) pages.unshift(...web);
    else pages.push(...web);
    const launcher = app?.children.find(n => n.name === 'activity' && qualifiedName(pkg, n.attributes['android:name']) === meta.activity);
    const launch = !canvas && !web.length && app && meta.activity
      ? await launchWindow(apk, table, app, launcher, signal) : undefined;
    if (launch) {
      const item = { id: 'launch', label: 'Android 启动画面 · 静态预览' };
      const engine = report.engines.some(e => ['Flutter', 'Unity', 'React Native', 'Jetpack Compose'].includes(e));
      if (!portable.size && (engine || !layouts.size)) pages.unshift(item);
      else pages.push(item);
    }
    // Do not decode package artwork while an interactive entry is starting.
    const candidates = imageCandidates(apk);
    const icon = table.resolve(app?.attributes['android:icon'] ?? '');
    let drawableNames: Map<string, string> | undefined;
    function bitmapPath(ref: string) {
      if (!drawableNames) {
        drawableNames = new Map<string, string>();
        for (const key of candidates) {
          if (!key.startsWith('res/')) continue;
          drawableNames.set(key, key);
          const parts = /^res\/(drawable|mipmap)(-[\w-]+)?\/([\w.-]+)\.\w+$/.exec(key);
          if (!parts) continue;
          const alias = '@' + parts[1] + '/' + parts[3];
          if (!parts[2] || !drawableNames.has(alias)) drawableNames.set(alias, key);
        }
      }
      return drawableNames.get(ref);
    }
    const primary = pages.find(page => !deferred.has(page.id));
    const gallery = !primary && candidates.length ? await readGallery(apk, candidates, icon, signal) : undefined;
    if (candidates.length && (!gallery || gallery.size)) pages.push({ id: 'images', label: '包内图片 · 静态预览' });
    const initial = primary?.id ?? (gallery?.size ? 'images' : '');
    const webBuilder = web.length ? (await import('./apk-web')).buildApkWebPage : undefined;
    const railSetup = sources.some(s => s.rail) ? (await import('./rail-bridge')).installRailBridge : undefined;
    const apiSetup = sources.some(s => s.api) ? (await import('./apk-service')).installApiBridge : undefined;
    const activity = async (name: string, nonce: string, abort?: AbortSignal): Promise<PageDocument> => {
      const index = analysis.activities.indexOf(name);
      if (index < 0 || index >= 512) throw new Error('清单中没有可打开的目标。');
      const id = 'entry:' + index;
      const known = [...interactive].find(([, entry]) => entry.name === name);
      if (known) return render(known[0], nonce);
      if (!deferred.has(id)) throw new Error('当前页面无法单独打开。');
      const archive = await ApkArchive.open(file, abort);
      try {
        const { prepareCanvas } = await import('./canvas-page');
        const target = await prepareCanvas(archive, table, analysis, layouts, abort, name);
        aborted(abort);
        return render(id, nonce, target);
      } catch (e) {
        aborted(abort);
        return { state: { ...meta, activity: name, kind: 'info', pages, selected: id,
          detail: e instanceof Error ? e.message : '无法识别页面入口。' }, page: '' };
      } finally { archive.close(); }
    };
    function render(id: string, nonce: string, target?: CanvasApp, images = gallery, needed?: Set<string>): PageDocument {
      if (id && !pages.some(page => page.id === id)) { throw new Error('选中的 APK 资源不存在。'); }
      const selected = target?.entries[0] ?? interactive.get(id);
      const runtime = target ?? canvas;
      const record = webPages.get(id);
      const external = portable.get(id);
      const kind = selected?.kind ?? (record ? 'web' : external || id === 'launch' || id.startsWith('layout:') ? 'layout' : id === 'images' ? 'images' : 'info');
      const service = record && id === record.source.pages[0].id ? record.source.rail : undefined;
      const backend = record?.source.api;
      let detail = info, page = '';
      try {
        if (selected) {
          detail = selected.kind === 'canvas'
            ? '按应用代码绘制画面。可点击、拖动和滚动，按 Esc 返回。'
            : runtime?.compose ? '按 DEX 重建兼容的 Compose 界面和控件事件。按 Esc 返回上一页。'
            : '运行应用界面和已支持的控件事件。按 Esc 返回上一页。';
          page = runtime!.render(nonce, selected.type);
        } else if (record) {
          const { files } = record.source;
          detail = service ? ('unavailable' in service ? service.unavailable : '使用 APK 内的 Python 服务，通过宿主机查询 12306。')
            : backend ? ('unavailable' in backend ? backend.unavailable : '网页脚本自动运行，包内 API 在隔离的 Python 环境处理。')
              : '包内网页脚本自动运行，可通过宿主机联网。';
          const parameters: string[] = [];
          if (service) {
            parameters.push('unavailable' in service ? '' : meta.version || 'preview');
            const guide = 'train-prefix-guide.html';
            if (files.has(guide)) {
              try { parameters.push(webBuilder!(guide, files, nonce)); }
              catch { /* Keep the planner available if its optional guide is malformed. */ }
            }
          }
          page = webBuilder!(record.file, files, nonce, service ? railSetup : backend ? apiSetup : undefined, parameters);
        } else if (id === 'launch' && launch) {
          detail = '根据应用主题和图标还原的 Android 启动画面，未进入应用。' + report.limits.join(' ');
          page = launch(nonce);
        } else if (kind === 'layout') {
          detail = external ? external.engine + ' 静态布局，仅呈现包内可读取的界面结构和文字，未运行业务逻辑。'
            : '单独查看 XML 时仅呈现布局。可从页面列表选择交互界面测试控件事件。';
          page = buildApkLayout(external?.tree ?? layouts.get(id.slice(7))!, external ? { resolve: v => v } : table, nonce, layouts, ref => {
            if (!ref) return;
            const name = external ? candidates.includes(ref) ? ref : undefined : bitmapPath(ref);
            if (!name) return;
            needed?.add(name);
            return images?.get(name);
          });
        } else if (kind === 'images') {
          if (!images?.size) throw new Error('未找到符合预览大小和格式限制的图片。');
          detail = (primary ? '' : info + ' ') + '显示包内的 ' + images.size + ' 张图片，未运行应用界面。';
          page = buildImagePage(images, nonce);
        }
      } catch (error) {
        return { state: { ...meta, kind: 'info', detail: '此资源无法呈现。' + (error instanceof Error ? error.message : String(error)),
          pages, selected: id }, page: '' };
      }
      return { state: { ...meta, activity: selected?.name ?? meta.activity, kind, detail: [detail, ...new Set(notes)].join(' '), pages, selected: id }, page, rail: service, api: backend, canvas: selected ? runtime : undefined };
    }
    async function display(id: string, nonce: string, abort?: AbortSignal) {
      const needed = new Set<string>();
      if (id !== 'images' || gallery) {
        const doc = render(id, nonce, undefined, gallery, needed);
        if (doc.state.kind !== 'layout' || !needed.size) return doc;
      }
      const archive = await ApkArchive.open(file, abort);
      try {
        const images = await (id === 'images' ? readGallery(archive, candidates, icon, abort) : readImages(archive, needed, abort));
        return render(id, nonce, undefined, images);
      } finally { archive.close(); }
    }
    return { initial, render: (id, nonce) => render(id, nonce), display, activity };
  } finally { nested?.close(); apk.close(); }
}
