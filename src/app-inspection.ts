import type { ApkArchive } from './apk-archive';
import type { ApkXmlNode } from './apk-resources';

export interface Inspection {
  engines: string[];
  components: string[];
  permissions: string[];
  limits: string[];
}
export function qualifiedName(pkg: string, name: string) {
  if (!name) return '';
  return name.startsWith('.') ? pkg + name : name.includes('.') ? name : pkg + '.' + name;
}
const attr = (node: ApkXmlNode, name: string) => node.attributes['android:' + name] ?? '';
export function inspectApk(apk: ApkArchive, manifest: ApkXmlNode) {
  const pkg = manifest.attributes.package ?? '';
  const app = manifest.children.find(node => node.name === 'application');
  const entries = /^(false|0)$/.test(app ? attr(app, 'enabled') : '') ? [] : app?.children ?? [];
  const manifestEntries: { name: string; alias: string; label: string; actions: string[]; categories: string[] }[] = [];
  const values = (node: ApkXmlNode, tag: string) => node.children
    .filter(c => c.name === tag).map(c => attr(c, 'name').slice(0, 230)).slice(0, 16);
  const activities = new Set<string>(), launchers = new Set<string>();
  const components: string[] = [], engines = Array.from(apk.markers), limits: string[] = [];
  const disabled = new Set(entries.filter(n => n.name === 'activity' && /^(?:false|0)$/.test(attr(n, 'enabled')))
    .map(n => qualifiedName(pkg, attr(n, 'name'))));
  for (const node of entries) {
    if (!['activity', 'activity-alias'].includes(node.name) || /^(?:false|0)$/.test(attr(node, 'enabled'))) continue;
    const target = qualifiedName(pkg, attr(node, node.name === 'activity-alias' ? 'targetActivity' : 'name'));
    if (!target || target.length > 230 || disabled.has(target)) continue;
    activities.add(target);
    const label = attr(node, 'label').slice(0, 240);
    const alias = qualifiedName(pkg, attr(node, 'name'));
    const filters = node.children.filter(c => c.name === 'intent-filter');
    for (const f of filters.length ? filters : [node]) {
      if (manifestEntries.length >= 768) break;
      manifestEntries.push({ name: target, alias, label, actions: values(f, 'action'), categories: values(f, 'category') });
    }
    if (node.children.some(filter => filter.name === 'intent-filter' &&
      filter.children.some(c => c.name === 'action' && attr(c, 'name') === 'android.intent.action.MAIN') &&
      filter.children.some(c => c.name === 'category' && /^android\.intent\.category\.(?:LAUNCHER|LEANBACK_LAUNCHER)$/.test(attr(c, 'name'))))) {
      launchers.add(target);
    }
  }
  const all = [...new Set([...launchers, ...activities])];
  const dex = apk.names().filter(n => /^classes(?:\d+)?\.dex$/.test(n)).sort((a, b) => a.length - b.length || a.localeCompare(b));
  if (dex.length) components.push(`${dex.length} 个 DEX`);
  if (all.length) components.push(`${all.length} 个页面入口`);
  for (const [tag, label] of [['service', '服务'], ['receiver', '广播接收器'], ['provider', '内容提供器']]) {
    const n = entries.filter(c => c.name === tag).length;
    if (n) components.push(`${n} 个${label}`);
  }
  const internet = manifest.children.some(c => /^uses-permission(?:-sdk-\d+)?$/.test(c.name) &&
    attr(c, 'name') === 'android.permission.INTERNET');
  const permissions = [...new Set(manifest.children.filter(c => /^uses-permission(?:-sdk-\d+)?$/.test(c.name))
    .map(n => attr(n, 'name').replace(/^android\.permission\./, '').slice(0, 128)).filter(Boolean))].slice(0, 64);
  if (apk.abis.size) components.push('原生库 ' + [...apk.abis].sort().join('、'));
  if (apk.abis.size) limits.push('不会执行 JNI 或 .so 原生库。');
  const unsupported = engines.filter(e => ['Unity', 'Flutter', 'React Native', 'Jetpack Compose'].includes(e));
  if (unsupported.length) limits.push('检测到 ' + unsupported.join('、') + ' 依赖，暂不支持这些框架的渲染引擎。');
  if (components.length && entries.some(c => ['service', 'receiver', 'provider'].includes(c.name))) {
    limits.push('不启动 Android 系统服务、广播或内容提供器。');
  }
  const report: Inspection = { engines, components, limits, permissions };
  return { pkg, app, internet, manifestEntries, activities: all, launcher: [...launchers][0] ?? '', dex, report };
}
export type AppInfo = ReturnType<typeof inspectApk>;
