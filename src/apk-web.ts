import { linkModules } from './apk-modules';
import { installWebResources } from './apk-web-runtime';
import * as path from 'node:path';
import { defaultTreeAdapter, parse, type DefaultTreeAdapterTypes as Tree } from 'parse5';

const kib = 1024;
const pageLimit = 6 * 1024 * kib;
const htmlTags = new Set(('html head body title main section header footer article aside nav div span p h1 h2 h3 h4 h5 h6 ' +
  'ul ol li dl dt dd figure figcaption picture source img a b strong i em small sub sup mark code pre blockquote br hr ' +
  'table caption colgroup col thead tbody tfoot tr th td form fieldset legend label input select option optgroup ' +
  'textarea button datalist output meter progress details summary dialog time canvas address center u s kbd samp').split(' '));
const svgTags = new Set(('svg g path rect circle ellipse line polyline polygon defs symbol use title desc text tspan ' +
  'linearGradient radialGradient stop').split(' '));
const voidTags = new Set(['img', 'source', 'input', 'br', 'hr', 'col']);
const htmlAttrs = new Set(('media sizes lang dir role tabindex hidden title width height alt type name value placeholder checked disabled ' +
  'readonly multiple maxlength minlength min max step required selected rows cols size for list open label span colspan ' +
  'rowspan scope start reversed wrap datetime autocomplete inputmode autofocus contenteditable').split(' '));
const svgAttrs = new Set(('viewBox preserveAspectRatio x y x1 x2 y1 y2 cx cy r rx ry d points width height transform ' +
  'opacity fill fill-rule fill-opacity stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-dasharray ' +
  'stroke-dashoffset vector-effect offset stop-color stop-opacity gradientUnits gradientTransform clip-path clip-rule ' +
  'text-anchor font-size font-weight mask patternUnits patternTransform markerWidth markerHeight refX refY orient pathLength').split(' '));
const images = new Map(Object.entries({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.svg': 'image/svg+xml' }));
const fonts = new Map(Object.entries({ '.woff': 'font/woff', '.woff2': 'font/woff2' }));
const escape = (v: string) => v.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const attr = (e: Tree.Element, name: string) => e.attrs.find(a => a.name === name)?.value;
const raw = (e: Tree.Element) => e.childNodes.map(n => 'value' in n ? n.value : '').join('');
function tooLarge(): never { throw new Error('网页超出轻量预览的大小或复杂度限制。'); }

function documentTree(source: string) {
  // Bound the tokenizer's per-tag attribute work before the tree adapter is
  // called. Quoted '>' characters cannot terminate a start tag.
  for (let at = source.indexOf('<'); at >= 0; at = source.indexOf('<', at + 1)) {
    if (!/[a-z]/i.test(source[at + 1] ?? '')) { continue; }
    const start = at;
    let quote = '';
    while (++at < source.length) {
      if (at - start > 8192) { tooLarge(); }
      const ch = source[at];
      if (quote) { if (ch === quote) { quote = ''; } }
      else if (ch === '"' || ch === "'") { quote = ch; }
      else if (ch === '>') { break; }
    }
  }
  let depth = 0, nodes = 0;
  return parse(source, { treeAdapter: { ...defaultTreeAdapter,
    createElement(tag, ns, attrs) {
      if (++nodes > 4096 || attrs.length > 128) { tooLarge(); }
      return defaultTreeAdapter.createElement(tag, ns, attrs);
    },
    onItemPush() { if (++depth > 96) { tooLarge(); } },
    onItemPop() { depth--; }
  } });
}

function local(base: string, input: string): { file: string; fragment: string } | undefined {
  const reference = input.trim();
  if (!reference || reference.length > 2048 || /[\\\x00-\x1f]|^[\w+.-]+:|^\/\//.test(reference)) { return; }
  try {
    const url = new URL(reference, 'https://apk.invalid/' + base.split('/').map(encodeURIComponent).join('/'));
    const decoded = decodeURIComponent(url.pathname);
    if (url.origin !== 'https://apk.invalid' || /[\\\x00-\x1f]/.test(decoded)) { return; }
    return { file: path.posix.normalize(decoded).slice(1), fragment: url.hash };
  } catch { return; }
}

// Read only formats whose decoded size can be bounded before Chromium sees
// them. Reject animated containers and inconsistent canvas/bitstream sizes.
function bitmapSize(data: Buffer, type: string): [number, number] | undefined {
  if (type === 'image/png') {
    if (data.length < 33 || data.readBigUInt64BE() !== 0x89504e470d0a1a0an ||
        data.readUInt32BE(8) !== 13 || data.toString('ascii', 12, 16) !== 'IHDR') { return; }
    let at = 33;
    for (let n = 0; at + 12 <= data.length && n < 2048; n++) {
      const kind = data.toString('ascii', at + 4, at + 8);
      at += data.readUInt32BE(at) + 12;
      if (at > data.length || ['IHDR', 'acTL', 'fcTL', 'fdAT', 'iCCP', 'zTXt', 'iTXt'].includes(kind)) { return; }
      if (kind === 'IEND') {
        if (at === data.length) { return [data.readUInt32BE(16), data.readUInt32BE(20)]; }
        return;
      }
    }
  }
  if (type === 'image/jpeg' && data.length > 4 && data.readUInt16BE() === 0xffd8) {
    let at = 2;
    for (let n = 0; at + 4 <= data.length && n < 512; n++) {
      if (data[at++] !== 0xff) { return; }
      while (at < data.length && data[at] === 0xff) { at++; }
      const marker = data[at++];
      if (at + 2 > data.length || marker === 0xda || marker === 0xd9) { return; }
      const length = data.readUInt16BE(at);
      if (length < 2 || at + length > data.length) { return; }
      if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8) { return [data.readUInt16BE(at + 5), data.readUInt16BE(at + 3)]; }
      at += length;
    }
  }
  if (type === 'image/webp' && data.length >= 20 && data.toString('ascii', 0, 4) === 'RIFF' &&
      data.toString('ascii', 8, 12) === 'WEBP' && data.readUInt32LE(4) === data.length - 8) {
    let canvas: [number, number] | undefined, frame: [number, number] | undefined;
    let at = 12;
    for (let n = 0; at + 8 <= data.length && n < 64; n++) {
      const kind = data.toString('ascii', at, at + 4), length = data.readUInt32LE(at + 4), start = at + 8;
      at = start + length + length % 2;
      if (at > data.length || ['ANIM', 'ANMF'].includes(kind)) { return; }
      if (kind === 'VP8X') {
        if (canvas || length !== 10 || data[start] & 2) { return; }
        canvas = [1 + data.readUIntLE(start + 4, 3), 1 + data.readUIntLE(start + 7, 3)];
      } else if (kind === 'VP8L') {
        if (frame || length < 5 || data[start] !== 0x2f) { return; }
        const bits = data.readUInt32LE(start + 1);
        frame = [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
      } else if (kind === 'VP8 ') {
        if (frame || length < 10 || data.readUIntBE(start + 3, 3) !== 0x9d012a) { return; }
        frame = [data.readUInt16LE(start + 6) & 0x3fff, data.readUInt16LE(start + 8) & 0x3fff];
      }
    }
    if (at === data.length && frame && (!canvas || canvas[0] === frame[0] && canvas[1] === frame[1])) { return frame; }
  }
  return;
}

function safePaint(name: string, value: string): boolean {
  return svgAttrs.has(name) && value.length <= 8192 && !/[<>\\]|url\s*\(/i.test(value.replace(/url\(#[\w.-]+\)/g, ''));
}
function svgImage(data: Buffer): { bytes: Buffer; size: [number, number] } | undefined {
  if (data.length > 64 * kib) { return; }
  const tree = documentTree(data.toString('utf8'));
  const body = tree.childNodes.find(n => 'tagName' in n && n.tagName === 'html');
  const children = body && 'childNodes' in body && body.childNodes.find(n => 'tagName' in n && n.tagName === 'body');
  const svg = children && 'childNodes' in children && children.childNodes.find(n => 'tagName' in n && n.tagName === 'svg');
  if (!svg || !('tagName' in svg)) { return; }
  const box = (attr(svg, 'viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
  const dimension = (key: string, fallback: number) => {
    const value = attr(svg, key);
    return value === undefined ? fallback : /^(?:\d+\.?\d*|\.\d+)(?:px)?$/.test(value) ? parseFloat(value) : NaN;
  };
  const width = dimension('width', box.length === 4 ? box[2] : 300), height = dimension('height', box.length === 4 ? box[3] : 150);
  if (![width, height].every(n => Number.isFinite(n) && n > 0 && n <= 2048)) { return; }
  // Rebuild simple vector images: filters, references to external resources,
  // nested images, animation and recursive use/pattern references are excluded.
  const out = ['<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '"'];
  if (box.length === 4 && box.every(n => Number.isFinite(n) && Math.abs(n) <= 65536) && box[2] > 0 && box[3] > 0) {
    out.push(' viewBox="' + box.join(' ') + '"');
  }
  out.push('>');
  let count = 0;
  function vector(node: Tree.ChildNode) {
    if (++count > 512) { tooLarge(); }
    if ('value' in node) { out.push(escape(node.value)); return; }
    if (!('tagName' in node) || node.namespaceURI !== 'http://www.w3.org/2000/svg' || !svgTags.has(node.tagName) ||
        ['use', 'symbol', 'svg'].includes(node.tagName)) { return; }
    out.push('<' + node.tagName);
    for (const { name, value } of node.attrs) {
      if (safePaint(name, value) || name === 'id' && /^[\w.-]+$/.test(value)) { out.push(' ' + name + '="' + escape(value) + '"'); }
    }
    out.push('>'); node.childNodes.forEach(vector); out.push('</' + node.tagName + '>');
  }
  svg.childNodes.forEach(vector); out.push('</svg>');
  return { bytes: Buffer.from(out.join('')), size: [Math.ceil(width), Math.ceil(height)] };
}

/** The optional setup function comes from the extension, never from the APK. */
export function buildApkWebPage(entry: string, files: ReadonlyMap<string, Buffer>, nonce: string,
  setup?: () => void, parameters: string[] = []): string {
  if (!/^[A-Za-z0-9+/_=-]{1,128}$/.test(nonce)) { throw new Error('无效的预览页面令牌。'); }
  const source = files.get(entry);
  if (!source) { throw new Error('找不到所选网页。'); }
  if (source.length > 256 * kib) { tooLarge(); }

  const links = !parameters.length && /<a\s[^>]{0,512}\bhref\s*=\s*["']?[^\s"']{1,256}\.html?\b/i.test(source.toString('utf8'));
  const resources: [string, string, string][] = [];
  let dataBytes = 0, storage = false;
  for (const [file, bytes] of files) {
    if (/\.(?:html?|m?js)$/i.test(file)) storage ||= bytes.includes('localStorage') || bytes.includes('sessionStorage');
    if (!/\.(?:json|txt|csv|tsv)$/i.test(file) || bytes.length + dataBytes > 1024 * kib) continue;
    dataBytes += bytes.length;
    resources.push([file, file.endsWith('.json') ? 'application/json' : 'text/plain;charset=utf-8', bytes.toString('base64')]);
  }
  const out: string[] = [], deferred: string[] = [], styles: string[] = [];
  const sprites = new Map<string, Map<string, Tree.Element>>();
  let outputBytes = 0, resourceBytes = 0, refs = 0, visits = 0;
  const spend = (amount: number) => { if ((resourceBytes += amount) > pageLimit || ++refs > 1024) { tooLarge(); } };
  const write = (s: string) => { if ((outputBytes += Buffer.byteLength(s)) > pageLimit) { tooLarge(); } out.push(s); };
  let pixels = 0;
  const asset = (base: string, value: string, font = false): string => {
    if (/^#[\w.-]+$/.test(value)) { return value; }
    let type: string | undefined, data: Buffer | undefined, fragment = '';
    if (value.startsWith('data:')) {
      if (value.length > 256 * kib) { return ''; }
      const inline = /^data:(image\/(?:png|jpeg|webp));base64,([a-zA-Z0-9+/=]+)$/.exec(value);
      if (!inline) { return ''; }
      type = inline[1]; data = Buffer.from(inline[2], 'base64');
    } else {
      const loc = local(base, value);
      if (!loc) { return ''; }
      const ext = path.posix.extname(loc.file).toLowerCase();
      type = images.get(ext) ?? (font ? fonts.get(ext) : undefined);
      data = files.get(loc.file);
      if (/^#[\w.-]+$/.test(loc.fragment)) { fragment = loc.fragment; }
    }
    if (!type || !data || data.length > 1024 * kib) { return ''; }
    spend(4 * Math.ceil(data.length / 3) + 64);
    if (type.startsWith('image/')) {
      let size: [number, number] | undefined;
      if (type === 'image/svg+xml') {
        const safe = svgImage(data);
        if (!safe) { return ''; }
        data = safe.bytes; size = safe.size;
        spend(4 * Math.ceil(data.length / 3));
      } else { size = bitmapSize(data, type); }
      if (!size || !size.every(d => d > 0 && d <= 4096) || size[0] * size[1] > 4 * 1024 ** 2) { return ''; }
      if ((pixels += size[0] * size[1]) > 8 * 1024 ** 2) { tooLarge(); }
    } else if (data.length < 48 || data.toString('ascii', 0, 4) !== (type === 'font/woff' ? 'wOFF' : 'wOF2') ||
        data.readUInt32BE(8) !== data.length || data.readUInt32BE(16) > 1024 * kib) { return ''; }
    return 'data:' + type + ';base64,' + data.toString('base64') + fragment;
  };
  const css = (base: string, value: string) => {
    if (value.length > 256 * kib) { tooLarge(); }
    // An authored data: URL can also appear inside image-set or an escaped
    // CSS token. Only this resolver may introduce data URLs in stylesheets.
    const parts: string[] = [];
    let at = 0, start: number;
    while ((start = value.indexOf('/*', at)) !== -1) {
      parts.push(value.slice(at, start));
      const end = value.indexOf('*/', start + 2);
      at = end < 0 ? value.length : end + 2;
    }
    const plain = parts.join('') + value.slice(at);
    if (/[\\]|data\s*:|@import\b/i.test(plain)) { return ''; }
    return plain.replace(/url\(\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^()\s"']+))\s*\)/gi,
      (_whole: string, a?: string, b?: string, c?: string) => 'url("' + asset(base, a ?? b ?? c ?? '', true) + '")')
      .replace(/</g, '\\3c ');
  };
  const styleTag = (s: string) => '<style nonce="' + nonce + '">' + s + '</style>';
  // Two intersecting policies: possession of a script's nonce must not grant
  // permission to execute scripts from the network. Requests for data use
  // the browser's own network stack, including its usual cross-origin rules.
  const policy = "default-src 'none'; base-uri about:; form-action 'none'; frame-src 'none'; connect-src https: http: wss: ws:; " +
    "img-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';";
  const authorized = "style-src 'nonce-" + nonce + "'; script-src 'nonce-" + nonce + "';";
  const meta = (csp: string) => '<meta http-equiv="Content-Security-Policy" content="' + csp + '">';
  function script(e: Tree.Element) {
    const type = (attr(e, 'type') ?? '').trim().toLowerCase();
    if (!['', 'text/javascript', 'application/javascript', 'module'].includes(type)) { return; }
    const src = attr(e, 'src');
    let text: string, origin = entry;
    if (src !== undefined) {
      const file = local(entry, src)?.file;
      const data = file && /\.m?js$/i.test(file) ? files.get(file) : undefined;
      if (!data) { return; }
      if (data.length > 768 * kib) { tooLarge(); }
      origin = file!;
      spend(data.length); text = data.toString('utf8');
    } else { text = raw(e); }
    if (type === 'module') {
      text = linkModules(origin, text, files, (base, ref) => local(base, ref)?.file, spend);
    }
    // Never let an external source file change the HTML tokenizer's script state.
    text = text.replace(/<\/script/gi, match => '<\\/' + match.slice(2)).replace(/<!--/g, '<\\!--');
    const tag = '<script nonce="' + nonce + '"' + (type === 'module' ? ' type="module"' : '') + '>' + text + '</script>';
    if (src !== undefined && (attr(e, 'defer') !== undefined || attr(e, 'async') !== undefined)) { deferred.push(tag); }
    else { write(tag); }
  }

  function svgSymbol(file: string, fragment: string) {
    if (!sprites.has(file)) {
      const data = files.get(file);
      if (!data || data.length > 128 * kib || !file.toLowerCase().endsWith('.svg')) { return; }
      spend(data.length);
      const ids = new Map<string, Tree.Element>();
      const queue: Tree.ChildNode[] = [...documentTree(data.toString('utf8')).childNodes];
      while (queue.length) {
        const node = queue.pop()!;
        if (!('tagName' in node)) { continue; }
        if (node.tagName === 'symbol' && node.namespaceURI === 'http://www.w3.org/2000/svg') {
          const id = attr(node, 'id');
          if (id) { ids.set('#' + id, node); }
        }
        queue.push(...node.childNodes);
      }
      sprites.set(file, ids);
    }
    return sprites.get(file)?.get(fragment);
  }
  function render(node: Tree.ChildNode, base: string, depth: number): void {
    if (++visits > 10000 || depth > 96) { tooLarge(); }
    if ('value' in node) { write(escape(node.value)); return; }
    if (!('tagName' in node)) { return; }
    const tag = node.tagName, svg = node.namespaceURI === 'http://www.w3.org/2000/svg';
    if (!svg && node.namespaceURI !== 'http://www.w3.org/1999/xhtml') { return; }
    if (!svg && tag === 'script') { script(node); return; }
    if (!svg && tag === 'style') { write(styleTag(css(base, raw(node)))); return; }
    if (!svg && tag === 'link') {
      if (!(attr(node, 'rel') ?? '').toLowerCase().split(/\s+/).includes('stylesheet')) { return; }
      const file = local(base, attr(node, 'href') ?? '')?.file;
      const data = file && /\.css$/i.test(file) ? files.get(file) : undefined;
      if (data && file) {
        if (data.length > 256 * kib) { tooLarge(); }
        spend(data.length); write(styleTag(css(file, data.toString('utf8'))));
      }
      return;
    }
    if (!(svg ? svgTags : htmlTags).has(tag)) { return; }
    if (svg && tag === 'use') {
      const href = attr(node, 'href') ?? '';
      const loc = local(base, href);
      // Expand one packaged sprite. Recursive references can multiply SVG work.
      if (href.startsWith('#') || !loc || base !== entry || !/^#[\w.-]+$/.test(loc.fragment)) { return; }
      const symbol = svgSymbol(loc.file, loc.fragment);
      if (!symbol) { return; }
      write('<svg viewBox="' + escape(attr(symbol, 'viewBox') ?? '0 0 24 24') + '">');
      for (const child of symbol.childNodes) { render(child, loc.file, depth + 1); }
      write('</svg>'); return;
    }
    write('<' + tag);
    for (const { name, value, prefix } of node.attrs) {
      if (name === 'style') {
        const id = styles.length;
        styles.push('[data-apk-css="' + id + '"]{' + css(base, value) + '}');
        write(' data-apk-css="' + id + '"'); continue;
      }
      if (name === 'src' && tag === 'img') {
        const url = asset(base, value);
        if (url) { write(' src="' + escape(url) + '"'); }
        continue;
      }
      if (name === 'srcset' && (tag === 'img' || tag === 'source')) {
        const items = value.split(',').slice(0, 20).map(item => item.trim().split(/\s+/)).filter(parts => parts.length <= 2);
        const candidates: string[] = [];
        for (const [src, size] of items) {
          if (size && !/^\d+(?:\.\d+)?[wx]$/.test(size)) { continue; }
          const url = asset(base, src);
          if (url) { candidates.push(url + (size ? ' ' + size : '')); }
        }
        if (candidates.length) { write(' srcset="' + escape(candidates.join(', ')) + '"'); }
        continue;
      }
      if (name === 'href' && tag === 'a' && /^#[\w.-]+$/.test(value)) { write(' href="' + escape(value) + '"'); continue; }
      if (links && name === 'href' && tag === 'a') {
        const target = local(base, value)?.file;
        if (target && /\.html?$/i.test(target) && files.has(target)) write(' href="#" data-apk-target="' + escape(target) + '"');
        continue;
      }
      if (name === 'method' && tag === 'form' && value === 'dialog') { write(' method="dialog"'); continue; }
      if ((tag === 'canvas' || svg) && (name === 'width' || name === 'height') &&
          !/^(?:\d{1,3}(?:\.\d+)?(?:px|%)?|1[0-9]{3}(?:px)?)$/.test(value)) { continue; }
      if (prefix || name === 'data-apk-css' || name === 'data-apk-target' || name === 'type' && tag === 'input' && /^(file|image)$/i.test(value)) { continue; }
      if (name === 'id' || name === 'class' || /^(?:data|aria)-[a-z\d_-]+$/.test(name) || (svg ? safePaint(name, value) : htmlAttrs.has(name))) {
        write(' ' + name + '="' + escape(value) + '"');
      }
    }
    write('>');
    if (tag === 'head') {
      // Without our own base, # links and history.pushState target VS Code's
      // URL and the opaque frame rejects navigation with a SecurityError.
      write('<meta charset="utf-8">' + meta(policy) + meta(authorized) + '<base href="about:srcdoc">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">');
      if (resources.length || links || storage && !parameters.length) {
        const args = JSON.stringify([entry, resources, links]).replace(/</g, '\\u003c');
        write('<script nonce="' + nonce + '">(' + installWebResources.toString() + ')(...' + args + ');</script>');
      }
      if (setup) {
        const args = JSON.stringify(parameters).replace(/</g, '\\u003c');
        write('<script nonce="' + nonce + '">(' + setup.toString() + ')(...' + args + ');</script>');
      }
    }
    if (voidTags.has(tag)) { return; }
    for (const child of node.childNodes) { render(child, base, depth + 1); }
    if (tag === 'body') {
      if (styles.length) { write(styleTag(styles.join('\n'))); }
      for (const pending of deferred) { write(pending); }
    }
    write('</' + tag + '>');
  }
  write('<!doctype html>');
  for (const child of documentTree(source.toString('utf8')).childNodes) { render(child, entry, 0); }
  return out.join('');
}
