import { parseApkXml, type ApkResourceTable, type ApkXmlNode } from './apk-resources';
import type { ApkArchive } from './apk-archive';
import { readImages } from './apk-images';
import { staticPage } from './apk-layout';
import { aborted } from './types';

// Android can draw the starting window before any app or engine code runs.
// Resolve only the manifest/theme's own resources. Raw XML and paths never
// enter HTML, and the result is always shown as a static starting window.
export async function launchWindow(apk: ApkArchive, table: ApkResourceTable, app: ApkXmlNode, activity: ApkXmlNode | undefined,
  signal?: AbortSignal) {
  const attr = (key: string) => activity?.attributes['android:' + key] ?? app.attributes['android:' + key] ?? '';
  const style = table.theme(attr('theme'));
  const background = style.windowSplashScreenBackground || style.windowBackground;
  const icon = style.windowSplashScreenAnimatedIcon || style.windowSplashscreenContent || attr('icon') || attr('roundIcon');
  if (!background && !icon) return;
  const xml = new Map<string, ApkXmlNode>(), names = new Set<string>();
  let files = 0, bytes = 0, nodes = 0;
  function resolve(ref = '') {
    const key = table.resolve(ref);
    if (/^@(drawable|mipmap)\/[\w.-]+$/.test(key)) {
      const base = 'res/' + key.slice(1);
      for (const suffix of ['.xml', '.png', '.webp', '.jpg']) if (apk.size(base + suffix)) return base + suffix;
    }
    return key;
  }
  async function load(ref: string, depth: number) {
    if (!ref || depth > 7 || files >= 16) return;
    const key = resolve(ref);
    if (!key.startsWith('res/') || xml.has(key)) return;
    if (/\.(?:png|jpe?g|webp)$/i.test(key)) { if (names.size < 10) names.add(key); return; }
    const n = apk.size(key);
    if (!key.endsWith('.xml') || !n || n > 128 * 1024 || (bytes += n) > 384 * 1024) return;
    files++;
    try {
      const root = parseApkXml(await apk.read(key, n, signal));
      xml.set(key, root);
      const queue = [root];
      for (const item of queue) {
        if (++nodes > 500 || queue.length > 500) break;
        const v = item.attributes['android:drawable'] || item.attributes['android:src'];
        if (v) await load(v, depth + 1);
        queue.push(...item.children);
      }
    } catch { aborted(signal); }
  }
  for (const ref of [icon, background, style.windowSplashScreenBrandingImage]) await load(ref, 0);
  const images = await readImages(apk, names, signal);
  function paint(ref = '') {
    const v = resolve(ref);
    if (/^#[a-f\d]{8}$/i.test(v)) return '#' + v.slice(3) + v.slice(1, 3);
    if (/^#(?:[a-f\d]{3}|[a-f\d]{6})$/i.test(v)) return v;
    if (v === '@android:color/white' || v === '@0x0106000b') return '#ffffff';
    if (v === '@android:color/black' || v === '@0x0106000c') return '#000000';
    return '';
  }
  let budget = 3 * 1024 * 1024, drawn = 0;
  function draw(input: ApkXmlNode | string | undefined, depth = 0): string {
    if (!input || depth > 12 || ++drawn > 512) return '';
    if (typeof input === 'string') {
      const key = resolve(input), image = images.get(key), color = paint(key);
      if (image && (budget -= image.length) >= 0) return '<img alt="" src="' + image + '">';
      if (color) return '<svg viewBox="0 0 1 1" preserveAspectRatio="none"><rect width="1" height="1" fill="' + color + '"/></svg>';
      return draw(xml.get(key), depth + 1);
    }
    const get = (k: string) => input.attributes['android:' + k];
    const num = (k: string, fallback = 0) => {
      const n = parseFloat(get(k)); return Number.isFinite(n) && Math.abs(n) <= 8192 ? n : fallback;
    };
    const children = () => input.children.map(n => draw(n, depth + 1)).join('');
    switch (input.name) {
      case 'adaptive-icon': case 'layer-list': case 'inset': case 'shape': return children();
      case 'solid': return draw(get('color'), depth + 1);
      case 'bitmap': case 'item': case 'background': case 'foreground':
        return draw(get('drawable') || get('src'), depth + 1) || children();
      case 'vector': {
        const w = num('viewportWidth'), h = num('viewportHeight');
        if (w <= 0 || h <= 0) return '';
        const content = children();
        return content && '<svg viewBox="0 0 ' + w + ' ' + h + '">' + content + '</svg>';
      }
      case 'group': return '<g transform="translate(' + num('translateX') + ' ' + num('translateY') +
        ') scale(' + num('scaleX', 1) + ' ' + num('scaleY', 1) + ')">' + children() + '</g>';
      case 'path': {
        const path = get('pathData'), fill = paint(get('fillColor')), stroke = paint(get('strokeColor'));
        if ((!fill && !stroke) || !path || path.length > 32768 || (budget -= path.length) < 0 || /[^MmLlHhVvCcSsQqTtAaZz\d\s.,Ee+-]/.test(path)) return '';
        return '<path d="' + path + '" fill="' + (fill || 'none') + '" stroke="' + (stroke || 'none') + '" stroke-width="' + num('strokeWidth') + '"/>';
      }
      default: return '';
    }
  }
  const foreground = draw(icon), behind = paint(background) ? '' : draw(background);
  const brand = draw(style.windowSplashScreenBrandingImage);
  if (!foreground && !behind && !brand) return;
  const html = '<main class="launch">' + behind + '<div class="logo">' + foreground + '</div><div class="brand">' + brand + '</div></main>';
  const css = '.launch{display:grid;place-items:center;width:100%;height:100%;background:' + (paint(background) || '#fff') + '}' +
    '.launch img,.launch svg,.logo,.brand{grid-area:1/1;display:grid;place-items:center;width:100%;height:100%;object-fit:contain}' +
    '.logo{width:34vmin;height:34vmin;border-radius:24%;overflow:hidden}.brand{align-self:end;width:44vmin;height:14vmin;margin-bottom:7vh}';
  return (nonce: string) => staticPage(nonce, html, css);
}
