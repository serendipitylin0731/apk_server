import type { ApkArchive } from './apk-archive';
import { parseApkXml, type ApkXmlNode } from './apk-resources';
import type { ElementData } from './apk-react';
import { aborted } from './types';

type Props = Record<string, unknown>;
interface PortableLayout { file: string; engine: string; tree: ApkXmlNode }
const object = (value: unknown): Props => value && typeof value === 'object' && !Array.isArray(value) ? value as Props : {};
const string = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, 2048) : '';
const normalize = (key: string) => key.replace(/[-_]/g, '').toLowerCase();

function flutter(input: unknown): ElementData | undefined {
  let count = 0;
  function build(value: unknown, depth: number): ElementData | undefined {
    if (depth > 30 || ++count > 650) throw new Error('布局超限');
    const src = object(value);
    const type = string(src.type);
    if (!type) return;
    const args = src.args ? object(src.args) : src;
    const props = { ...args, ...object(args.style) };
    const code = object(args.icon).codePoint;
    const text = string(args.text ?? args.data ?? args.label ?? args.title) ||
      (type === 'icon' && typeof code === 'number' && Number.isInteger(code) && code > 0 && code <= 0x10ffff
        ? 'U+' + code.toString(16).toUpperCase() : '');
    const children: ElementData[] = [];
    for (const key of ['appBar', 'leading', 'title', 'subtitle', 'actions', 'body', 'icon', 'child', 'children', 'trailing', 'bottomNavigationBar', 'floatingActionButton']) {
      const entry = args[key] ?? src[key];
      if (!entry || typeof entry !== 'object') continue;
      for (const child of Array.isArray(entry) ? entry : [entry]) {
        const item = build(child, depth + 1);
        if (item) children.push(item);
      }
    }
    return { type, props, text, children };
  }
  const widget = build(input, 0);
  if (widget && /^(scaffold|materialapp|column|row|stack|container|safearea|listview|center|padding|singlechildscrollview|card|form|text|align)$/.test(normalize(widget.type))) return widget;
}

function unity(data: Buffer): ElementData | undefined {
  const xml = parseApkXml(data);
  const kind = (n: ApkXmlNode) => n.name.split(':').at(-1)!;
  if (kind(xml) !== 'UXML') return;
  function build(node: ApkXmlNode): ElementData {
    const props: Props = Object.assign(Object.create(null), node.attributes);
    for (const rule of (node.attributes.style ?? '').slice(0, 4096).split(';')) {
      const [k, v] = rule.split(':');
      if (k && v) props[k.trim().replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = v.trim();
    }
    const type = kind(node);
    return { type, props, text: node.attributes.text || node.attributes.label || node.attributes.title || node.text,
      children: node.children.filter(c => !['Style', 'Template', 'AttributeOverrides'].includes(kind(c))).map(build) };
  }
  return build(xml);
}

function androidTree(tree: ElementData, engine: string): ApkXmlNode | undefined {
  let visible = 0;
  const color = (value: unknown) => {
    const s = string(object(value).empty ?? value);
    if (engine === 'Flutter' && /^(?:0x)?[a-f\d]{8}$/i.test(s)) return '#' + s.replace(/^0x/i, '');
    return s;
  };
  function layout(n: ElementData, depth: number): ApkXmlNode {
    const t = normalize(n.type), p = n.props;
    let name = 'LinearLayout';
    if (/^(text|label|textelement|richtext)$/.test(t)) name = 'TextView';
    else if (/button$/.test(t) || ['pressable', 'touchableopacity'].includes(t)) name = 'Button';
    else if (['textfield', 'textinput', 'textformfield', 'integerfield', 'floatfield'].includes(t)) name = 'EditText';
    else if (['checkbox', 'toggle', 'switch'].includes(t)) name = 'CheckBox';
    else if (['progressbar', 'circularprogressindicator', 'linearprogressindicator', 'activityindicator'].includes(t)) name = 'ProgressBar';
    else if (['slider', 'sliderint'].includes(t)) name = 'SeekBar';
    else if (['image', 'assetimage', 'imageasset'].includes(t)) name = 'ImageView';
    else if (['scrollview', 'singlechildscrollview', 'listview'].includes(t)) name = 'ScrollView';
    else if (t === 'stack') name = 'FrameLayout';
    const a: Record<string, string> = Object.create(null);
    a.widget = t;
    const align = (value: unknown) => {
      const s = string(value);
      return s === 'start' || s === 'end' ? 'flex-' + s : s.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
    };
    a.orientation = t === 'row' || p.flexDirection === 'row' || p.horizontal === 'true' ? 'horizontal' : 'vertical';
    a.layout_width = string(p.width) || (!depth || ['scaffold', 'appbar', 'expanded', 'center', 'listview'].includes(t) ? '-1' : '');
    a.layout_height = string(p.height) || (!depth || t === 'scaffold' ? '-1' : '');
    a.layout_weight = string(p.flex) || (t === 'expanded' || engine === 'Flutter' && depth === 1 && t === 'column' ? '1' : '');
    if (p.width === '100%' || p.width === 'infinity') a.layout_width = '-1';
    if (p.height === '100%') a.layout_height = '-1';
    a.gravity = string(p.textAlign);
    a.crossAxis = align(p.crossAxisAlignment ?? p.alignItems) || (['center', 'column', 'row'].includes(t) ? 'center' : 'stretch');
    a.mainAxis = align(p.mainAxisAlignment ?? p.justifyContent) || (t === 'center' ? 'center' : '');
    a.padding = string(object(p.padding).all ?? p.padding) || (t === 'appbar' ? '16' : '');
    a.gap = string(p.gap ?? p.spacing);
    a.layout_margin = string(p.margin);
    a.radius = string(p.borderRadius);
    a.textSize = string(p.fontSize) || (t === 'appbar' ? '20' : '');
    a.textStyle = ['bold', '700', 'w700'].includes(string(p.fontWeight)) ? 'bold' : '';
    a.background = color(p.backgroundColor ?? (t === 'container' ? p.color : object(p.decoration).color));
    a.textColor = color(p.foregroundColor ?? (t !== 'container' ? p.color : undefined));
    a.hint = string(p.placeholder ?? object(p.decoration).hintText ?? p.label);
    a.checked = String(p.value === true || p.value === 'true');
    a.text = n.text || string(p.title ?? p.value);
    a.contentDescription = string(p.accessibilityLabel ?? p.semanticLabel);
    if (p.display === 'none' || p.visible === 'false') a.visibility = 'gone';
    if (p.disabled === 'true' || p.enabled === false) a.enabled = 'false';
    if (name === 'ImageView') {
      const source = string(p.asset ?? p.src ?? p.name ?? p.image);
      if (source && !source.includes('..') && !source.includes(':')) {
        a.src = (engine === 'Flutter' ? 'assets/flutter_assets/' : 'assets/') + source;
      }
    }
    const children = n.children.map(item => layout(item, depth + 1));
    if (name === 'Button' && !a.text) a.text = children.map(el => el.attributes.text).join(' ').slice(0, 2048);
    if (name === 'ProgressBar') a.progress = string(p.value);
    if (a.text || ['EditText', 'CheckBox', 'ProgressBar', 'SeekBar', 'ImageView'].includes(name)) visible++;
    return { name, attributes: a, text: '', children };
  }
  const root = layout(tree, 0);
  return visible ? root : undefined;
}

export async function portableLayouts(archive: ApkArchive, limits: string[], signal?: AbortSignal) {
  const result: PortableLayout[] = [];
  let remaining = 5 * 1024 * 1024, examined = 0, records = 0;
  const paths = archive.names().filter(key => key.startsWith('assets/') && key.length <= 340 &&
    (/\.uxml$/i.test(key) || /\.(?:jsbundle|bundle|hbc)$/i.test(key) ||
    /^assets\/flutter_assets\/.+\.json$/i.test(key) && !/\/(?:AssetManifest|FontManifest|NativeAssetsManifest)\.json$/i.test(key)));
  for (const file of paths.sort((a, b) => a.length - b.length)) {
    if (examined >= 48 || result.length >= 24 || remaining <= 0) break;
    const engine = /\.json$/i.test(file) ? 'Flutter' : /\.uxml$/i.test(file) ? 'Unity' : 'React Native';
    const size = archive.size(file)!;
    if (!size || size > remaining || size > (engine === 'React Native' ? 4 * 1024 * 1024 : 128 * 1024)) continue;
    remaining -= size; examined++;
    try {
      const bytes = await archive.read(file, size, signal);
      let trees: (ElementData | undefined)[];
      if (engine === 'React Native') {
        if (bytes.subarray(0, 8).toString('hex') === 'c61fbc03c103191f') {
          if (!limits.some(s => s.includes('Hermes'))) limits.push('识别到 Hermes 字节码，此格式没有可直接读取的 JavaScript 视图。');
          continue;
        }
        const { reactTrees } = await import('./apk-react');
        trees = reactTrees(bytes.toString('utf8'));
      } else trees = [engine === 'Flutter' ? flutter(JSON.parse(bytes.toString('utf8'))) : unity(bytes)];
      for (const item of trees) {
        if (!item || result.length >= 24) continue;
        const tree = androidTree(item, engine);
        if (!tree) continue;
        const volume = JSON.stringify(tree).length;
        if (volume > 512000 || (records += volume) > 1500000) break;
        result.push({ file, engine, tree });
      }
    } catch { aborted(signal); }
  }
  return result;
}
