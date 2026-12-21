import * as path from 'node:path';
import { ApkArchive } from './apk-archive';
import { parseApkResources, parseApkXml, ApkXmlNode } from './apk-resources';
import { buildApkLayout } from './apk-layout';
import type { CanvasApp } from './canvas-page';
import type { RailApplication } from './rail-bridge';
import { aborted, Progress } from './types';

const mib = 1024 ** 2;
interface Page { id: string; label: string }
export interface LocalState {
  kind: 'web' | 'layout' | 'canvas' | 'info'; title: string; packageName: string; version: string; activity: string;
  detail: string; pages: Page[]; selected: string;
}
export interface PageDocument { state: LocalState; page: string; rail?: RailApplication; canvas?: CanvasApp }
export interface LocalApk {
  initial: string;
  render(id: string, nonce: string): PageDocument;
}

function launcher(application?: ApkXmlNode): string {
  const entries = application?.children.filter(node => ['activity', 'activity-alias'].includes(node.name)) ?? [];
  const entry = entries.find(node => node.children.some(filter => filter.name === 'intent-filter'
    && filter.children.some(child => child.name === 'action' && child.attributes['android:name'] === 'android.intent.action.MAIN')
    && filter.children.some(child => child.name === 'category' && child.attributes['android:name'] === 'android.intent.category.LAUNCHER')));
  return entry?.attributes['android:name'] ?? '';
}

function webPriority(file: string): number {
  if (/^(assets\/)?(?:public|www)\/index\.html?$/i.test(file)) { return 0; }
  return /(?:^|\/)index\.html?$/i.test(file) ? 1 : 2;
}

async function readRailService(apk: ApkArchive, nested: ApkArchive, app: Buffer, signal?: AbortSignal): Promise<RailApplication> {
  if (!['linux', 'win32'].includes(process.platform) || process.arch !== 'x64') {
    return { unavailable: '行程服务需要 Windows x64 或 Linux x64 扩展宿主。' };
  }
  if (!nested.size('ticket_plan_mobile/runtime.pyc')) { return { unavailable: '此版本没有可识别的行程服务入口。' }; }
  try {
    const build = JSON.parse((await apk.read('assets/chaquopy/build.json', 256 * 1024, signal)).toString('utf8'));
    if (build?.python_version !== '3.13') { return { unavailable: '此版本的行程服务与内置 Python 3.13 不兼容。' }; }
    const requirements = await apk.read('assets/chaquopy/requirements-common.imy', 3 * mib, signal);
    return { app, requirements, timetable: !!nested.size('ticket_plan_mobile/bootstrap/output_gtfs.zip') };
  } catch {
    aborted(signal);
    return { unavailable: '无法读取 APK 中的 Python 依赖或构建信息。' };
  }
}

async function readWeb(archive: ApkArchive, nested: boolean, signal?: AbortSignal) {
  const names = archive.names().filter(name => nested || name.startsWith('assets/'));
  const html = names.filter(name => /\.html?$/i.test(name) && archive.size(name)! <= 256 * 1024)
    .sort((a, b) => webPriority(a) - webPriority(b) || a.length - b.length || a.localeCompare(b));
  const files = new Map<string, Buffer>();
  if (!html.length) { return { files, pages: [], incomplete: false }; }
  // The hosting root can be above a pages/ or views/ directory. Keep shared
  // siblings available for ../ references without including native payloads.
  const root = /^(assets\/(?:www|public))(?:\/|$)/i.exec(html[0])?.[1];
  const folder = root ?? (nested ? path.posix.dirname(html[0]) : 'assets');
  const prefix = folder === '.' ? '' : folder + '/';
  const assets = names.filter(name => name.startsWith(prefix) && /\.(?:html?|m?js|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf)$/i.test(name));
  const rank = (file: string) => /\.html?$/i.test(file) ? 0 : /\.(?:css|m?js)$/i.test(file) ? 1 : 2;
  assets.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  let bytes = 0, incomplete = false;
  // Read the selected entry first even if the APK has many auxiliary pages.
  for (const name of [html[0], ...assets.filter(n => n !== html[0])]) {
    const size = archive.size(name)!;
    if (files.size >= 256 || size > 2 * mib || bytes + size > 8 * mib) { incomplete = true; continue; }
    files.set(name.slice(prefix.length), await archive.read(name, size, signal));
    bytes += size;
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
    const app = manifest.children.find(n => n.name === 'application');
    const pkg = manifest.attributes.package ?? '';
    const label = table.resolve(app?.attributes['android:label'] ?? '');
    const meta = { title: label && !label.startsWith('@') ? label : pkg || fallbackName, packageName: pkg,
      version: table.resolve(manifest.attributes['android:versionName'] ?? ''), activity: launcher(app) };
    let web = await readWeb(apk, false, signal);
    const bundled = 'assets/chaquopy/app.imy';
    const bundleSize = apk.size(bundled);
    let rail: RailApplication | undefined;
    if ((!web.pages.length || webPriority(web.pages[0].label) > 1) && bundleSize) {
      if (bundleSize <= 8 * mib) {
        try {
          const bytes = await apk.read(bundled, 8 * mib, signal);
          nested = await ApkArchive.open(bytes, signal);
          const candidate = await readWeb(nested, true, signal);
          if (candidate.pages.length) {
            web = candidate;
            if (pkg === 'com.ticketplan.rail' && web.files.get('app.js')?.includes('/api/live/catalog')) {
              rail = await readRailService(apk, nested, bytes, signal);
            }
          }
        } catch { aborted(signal); notes.push('内嵌应用资源包无法读取。'); }
      } else { notes.push('内嵌应用资源包超过 8 MiB 的轻量读取上限。'); }
    }
    if (web.incomplete) { notes.push('部分网页资源超过轻量预览预算，页面可能不完整。'); }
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
      if (!size || size > 512 * 1024 || layoutBytes + size > 3 * mib || layouts.size >= 80) { continue; }
      layouts.set(name, await apk.read(name, size, signal)); layoutBytes += size;
      pages.push({ id: 'layout:' + name, label: layoutNames.get(name) + ' · ' + name });
    }
    const abi = [...apk.abis].sort().join('、');
    let canvas: CanvasApp | undefined;
    if (pkg === 'com.cloudmeadow.game' && apk.size('classes.dex')) {
      progress('正在准备应用画布和交互逻辑');
      try {
        const { prepareCanvas } = await import('./canvas-page');
        canvas = await prepareCanvas(apk, table, pkg, meta.activity, signal);
        pages.unshift({ id: 'canvas:main', label: meta.title + ' · 交互画布' });
      } catch (error) {
        aborted(signal);
        notes.push('无法加载此版本的画布。' + (error instanceof Error ? error.message : ''));
      }
    }
    const info = (apk.size('classes.dex')
      ? '未找到网页或 XML 布局。此应用可能通过代码绘制界面，当前版本尚未适配它的运行接口。'
      : '安装包内未找到可预览的网页、XML 布局或应用画布。') + (abi ? ' 包含原生库：' + abi + '。' : '');
    if (web.pages.length && webPriority(web.pages[0].label) <= 1) { pages.unshift(...web.pages); }
    else { pages.push(...web.pages); }
    const initial = pages[0]?.id ?? '';
    const webBuilder = web.pages.length ? (await import('./apk-web')).buildApkWebPage : undefined;
    const setup = rail ? (await import('./rail-bridge')).installRailBridge : undefined;
    return { initial, render(id, nonce) {
      if (id && !pages.some(page => page.id === id)) { throw new Error('选中的 APK 资源不存在。'); }
      const kind = id === 'canvas:main' ? 'canvas' : id.startsWith('web:') ? 'web' : id.startsWith('layout:') ? 'layout' : 'info';
      const service = id === 'web:index.html' ? rail : undefined;
      let detail = info, page = '';
      try {
        if (kind === 'canvas') {
          detail = '运行包内画布与交互逻辑。点击画面后可用方向键、回车和 Esc，图鉴支持滚轮翻页。';
          page = canvas!.render(nonce);
        } else if (kind === 'web') {
          detail = service ? ('unavailable' in service ? service.unavailable : '使用 APK 内的 Python 服务，通过宿主机查询 12306。')
            : '包内网页脚本自动运行，可通过宿主机联网。';
          const parameters: string[] = [];
          if (service) {
            parameters.push('unavailable' in service ? '' : meta.version || 'preview');
            const guide = 'train-prefix-guide.html';
            if (web.files.has(guide)) {
              try { parameters.push(webBuilder!(guide, web.files, nonce)); }
              catch { /* Keep the planner available if its optional guide is malformed. */ }
            }
          }
          page = webBuilder!(id.slice(4), web.files, nonce, service ? setup : undefined, parameters);
        } else if (kind === 'layout') {
          detail = '按 APK 内的 XML 近似呈现布局。控件事件、业务数据和运行时生成的界面需要 Android 环境。';
          page = buildApkLayout(layouts.get(id.slice(7))!, table, nonce);
        }
      } catch (error) {
        return { state: { ...meta, kind: 'info', detail: '此资源无法呈现。' + (error instanceof Error ? error.message : String(error)),
          pages, selected: id }, page: '' };
      }
      return { state: { ...meta, kind, detail: [detail, ...notes].join(' '), pages, selected: id }, page, rail: service, canvas: kind === 'canvas' ? canvas : undefined };
    } };
  } finally { nested?.close(); apk.close(); }
}
