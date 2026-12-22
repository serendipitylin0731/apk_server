import { parseApkXml, type ApkResourceTable, type ApkXmlNode } from './apk-resources';

const stylesheet = `
:root{color-scheme:light;font:14px Roboto,system-ui,sans-serif;color:#222;background:white}
*{box-sizing:border-box}html,body{width:100%;height:100%;margin:0}body{overflow:auto}
.group{display:flex;flex-direction:column;align-items:flex-start;min-width:0;min-height:0}
.frame{display:grid;align-items:start;justify-items:start}.frame>*{grid-area:1/1}
.scroll{overflow:auto;min-height:0;min-width:0}.text,.choice,button{white-space:pre-wrap;overflow-wrap:anywhere}
.field,button,select,textarea{font:inherit;color:inherit;max-width:100%}
button{padding:.5em 1em}.choice{display:inline-flex;align-items:center;gap:.4em}
.placeholder{display:inline-grid;place-items:center;min-width:32px;min-height:28px;border:1px dashed #aab0b5;color:#62676c;font-size:12px}
img{max-width:100%;object-fit:contain}
.gallery{background:#f5f6f8;padding:16px;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(144px,100%),1fr));gap:12px}
.gallery h1{font-size:16px;grid-column:1/-1;margin:0}.gallery figure{margin:0;min-width:0}
.gallery img{background:#fff;border:1px solid #e2e5e9;border-radius:8px;width:100%;height:144px}
.gallery figcaption{font:12px/1.4 monospace;overflow-wrap:anywhere;padding-top:4px;color:#595f6a}
`;

function escape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function color(value: string): string | undefined {
  if (/^#(?:[a-f\d]{3}|[a-f\d]{6})$/i.test(value)) return value;
  if (/^#[a-f\d]{4}$/i.test(value)) return '#' + value.slice(2) + value[1];
  if (/^#[a-f\d]{8}$/i.test(value)) return '#' + value.slice(3) + value.slice(1, 3);
  return undefined;
}

function size(value: string): string | undefined {
  const match = /^(\d+(?:\.\d+)?)(dp|dip|sp|px|pt|mm|in)?$/.exec(value);
  if (!match) return undefined;
  const pixels = Number(match[1]) * (match[2] === 'pt' ? 96 / 72 : match[2] === 'mm' ? 96 / 25.4 : match[2] === 'in' ? 96 : 1);
  return Math.min(4096, pixels) + 'px';
}
function extent(value: string): string | undefined {
  if (value === 'match_parent' || value === 'fill_parent' || value === '-1') return '100%';
  if (value === 'wrap_content' || value === '-2') return 'fit-content';
  return size(value);
}
function displayText(value: string): string {
  return escape(value.length > 2048 ? value.slice(0, 2048) + '…' : value);
}

export function staticPage(nonce: string, markup: string, css = '') {
  if (!/^[a-zA-Z0-9+/_=-]{1,128}$/.test(nonce)) throw new Error('预览样式验证失败');
  return '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'nonce-' + nonce + '\'; base-uri \'none\'; form-action \'none\'">'
    + '<style nonce="' + nonce + '">' + stylesheet + css + '</style></head><body>' + markup + '</body></html>';
}

export function buildImagePage(images: ReadonlyMap<string, string>, nonce: string) {
  const cards = Array.from(images, ([name, src]) => '<figure><img loading="lazy" src="' + escape(src) +
    '" alt=""><figcaption>' + escape(name) + '</figcaption></figure>');
  return staticPage(nonce, '<main class="gallery"><h1>包内图片 · 静态预览</h1>' + cards.join('') + '</main>');
}

export function buildApkLayout(bytes: Buffer | ApkXmlNode, table: Pick<ApkResourceTable, 'resolve'>, nonce: string,
  layouts?: ReadonlyMap<string, Buffer>, image?: (name: string) => string | undefined): string {
  const root = Buffer.isBuffer(bytes) ? parseApkXml(bytes) : bytes, markup: string[] = [], rules: string[] = [];
  const parsed = new Map<Buffer, ApkXmlNode>(), active = new Set<Buffer>();
  if (Buffer.isBuffer(bytes)) { parsed.set(bytes, root); active.add(bytes); }
  let imageBytes = 0;
  let nodes = 0, length = 0;
  function append(target: string[], value: string): void {
    length += value.length;
    if (length > 256 * 1024 + imageBytes) throw new Error('布局内容超出轻量预览上限');
    target.push(value);
  }
  function render(node: ApkXmlNode, depth: number): void {
    if (++nodes > 800 || depth > 40) throw new Error('布局层级或控件数量超出轻量预览上限');
    const index = nodes;
    const attr = (key: string) => table.resolve(node.attributes['android:' + key] ?? node.attributes[key] ?? '');
    const name = ((node.name === 'view' && node.attributes.class) || node.name).split('.').at(-1) || 'View';
    const visibility = attr('visibility');
    if (visibility === 'gone' || visibility === '8' || ['data', 'requestFocus', 'tag'].includes(name)) return;
    if (name === 'include' && layouts) {
      const key = attr('layout').replace(/^@layout\/([\w.-]+)$/, 'res/layout/$1.xml');
      const child = layouts.get(key);
      if (child && !active.has(child)) {
        if (!parsed.has(child)) parsed.set(child, parseApkXml(child));
        const target = parsed.get(child)!;
        active.add(child);
        if (target.name === 'merge') {
          for (const item of target.children) render(item, depth + 1);
        } else render({ ...target, attributes: { ...target.attributes, ...node.attributes } }, depth + 1);
        active.delete(child);
        return;
      }
      append(markup, '<span class="placeholder">无法展开布局 ' + displayText(key) + '</span>');
      return;
    }
    const css: string[] = [];
    const style = (property: string, value?: string) => { if (value) css.push(property + ':' + value); };
    style('width', extent(attr('layout_width'))); style('height', extent(attr('layout_height')));
    style('min-width', size(attr('minWidth'))); style('min-height', size(attr('minHeight')));
    style('background-color', color(attr('background'))); style('color', color(attr('textColor')));
    style('font-size', size(attr('textSize')));
    if (visibility === 'invisible' || visibility === '4') style('visibility', 'hidden');
    const textStyle = attr('textStyle').split('|');
    if (textStyle.some(v => ['bold', '1', '3'].includes(v))) style('font-weight', 'bold');
    if (textStyle.some(v => ['italic', '2', '3'].includes(v))) style('font-style', 'italic');
    const gravity = attr('gravity');
    if (!Buffer.isBuffer(bytes)) {
      const widget = attr('widget');
      if (widget.endsWith('button')) {
        const plain = ['textbutton', 'outlinedbutton', 'iconbutton'].includes(widget);
        style('background-color', color(attr('background')) || (plain ? 'transparent' : '#ede9fb'));
        style('border', widget === 'outlinedbutton' ? '1px solid #777' : 'none');
        style('border-radius', '24px'); style('padding', '12px 24px');
        style('box-shadow', widget === 'elevatedbutton' ? '0 1px 4px #0003' : '');
        if (widget === 'floatingactionbutton') {
          style('position', 'fixed'); style('right', '16px'); style('bottom', '16px');
        }
      }
      if (widget === 'appbar') style('min-height', '56px');
      if (widget === 'column' && attr('layout_weight')) style('width', '100%');
      const align = (v: string) => ['center', 'flex-start', 'flex-end', 'space-between', 'space-evenly', 'space-around', 'stretch'].includes(v) ? v : '';
      style('justify-content', align(attr('mainAxis')));
      style('align-items', align(attr('crossAxis')));
      style('border-radius', size(attr('radius')));
      style('gap', size(attr('gap')));
    }
    if (/\bcenter(?:_horizontal)?\b/.test(gravity) || ['1', '17', '0x11'].includes(gravity)) style('text-align', 'center');
    if (/\b(?:end|right)\b/.test(gravity) || gravity === '5') style('text-align', 'right');
    const weight = attr('layout_weight');
    if (/^\d+(?:\.\d+)?$/.test(weight) && Number(weight) > 0) style('flex-grow', String(Math.min(1000, Number(weight))));
    const sides = [['Left', 'left'], ['Right', 'right'], ['Top', 'top'], ['Bottom', 'bottom'], ['Start', 'inline-start'], ['End', 'inline-end']];
    for (const [android, cssName] of [['padding', 'padding'], ['layout_margin', 'margin']]) {
      style(cssName, size(attr(android)));
      for (const [side, property] of sides) style(cssName + '-' + property, size(attr(android + side)));
    }

    const text = displayText(attr('text') || node.text.trim());
    const hint = displayText(attr('hint')), description = displayText(attr('contentDescription'));
    const disabled = attr('enabled') === 'false' ? ' disabled' : '';
    const checked = attr('checked') === 'true' ? ' checked' : '';
    const label = description ? ' aria-label="' + description + '"' : '';
    let tag = 'div', kind = '', extra = '', content = '', children = false;
    if (/EditText$/.test(name)) {
      tag = 'input'; kind = 'field'; extra = ' type="text" autocomplete="off" placeholder="' + hint + '" value="' + text + '"' + disabled;
    } else if (/(?:CheckBox|RadioButton|Switch|SwitchCompat)$/.test(name)) {
      tag = 'label'; kind = 'choice';
      content = '<input type="' + (name.endsWith('RadioButton') ? 'radio' : 'checkbox') + '"' + checked + disabled + '>' + text;
    } else if (/Image(?:Button|View)$/.test(name)) {
      const src = image?.(attr('src') || attr('app:srcCompat') || attr('srcCompat'));
      if (src && imageBytes + src.length <= 3 * 1024 * 1024) {
        imageBytes += src.length;
        tag = 'img'; extra = ' alt="' + description + '" src="' + escape(src) + '"';
        if (['centerCrop', '6'].includes(attr('scaleType'))) style('object-fit', 'cover');
      } else { kind = 'placeholder'; content = description || '图片'; }
    } else if (/Button$/.test(name)) {
      tag = 'button'; extra = ' type="button"' + disabled; content = text;
    } else if (/TextView$/.test(name)) {
      tag = 'span'; kind = 'text'; content = text;
    } else if (/ProgressBar$/.test(name)) {
      tag = 'progress';
      if (/^\d{1,3}$/.test(attr('progress'))) extra = ' value="' + Math.min(100, Number(attr('progress'))) + '" max="100"';
      if (text) append(markup, '<span class="text">' + text + '</span>');
    } else if (/SeekBar$/.test(name)) {
      tag = 'input'; extra = ' type="range"' + disabled;
    } else if (name.endsWith('ScrollView')) {
      kind = 'scroll'; children = true;
    } else if (name === 'FrameLayout') {
      kind = 'frame'; children = true;
    } else if (node.children.length || /Layout$/.test(name) || ['merge', 'layout', 'RadioGroup'].includes(name)) {
      kind = 'group'; children = true;
      const orientation = attr('orientation');
      if ((name.endsWith('LinearLayout') && !orientation) || ['horizontal', '0'].includes(orientation)) style('flex-direction', 'row');
    } else if (!['Space', 'View'].includes(name)) {
      kind = 'placeholder'; content = text || description || displayText(name);
    }
    if (css.length) append(rules, '.n' + index + '{' + css.join(';') + '}');
    append(markup, '<' + tag + ' class="' + kind + ' n' + index + '"' + label + extra + '>');
    if (tag !== 'input' && tag !== 'img') {
      append(markup, content);
      if (children) for (const child of node.children) render(child, depth + 1);
      append(markup, '</' + tag + '>');
    }
  }
  render(root, 1);
  return staticPage(nonce, markup.join(''), rules.join('\n'));
}
