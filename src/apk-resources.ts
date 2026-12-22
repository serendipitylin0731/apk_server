import { DOMParser, type Element } from '@xmldom/xmldom';

export interface ApkXmlNode {
  name: string;
  attributes: Record<string, string>;
  attributeIds?: Record<number, string>;
  children: ApkXmlNode[];
  text: string;
}
export interface ApkResourceTable {
  resolve(value: string): string;
  theme(ref: string): Record<string, string>;
  array(id: number): string[] | undefined;
  entries(): IterableIterator<[string, number]>;
  layouts(): { name: string; path: string }[];
}

const androidNamespace = 'http://schemas.android.com/apk/res/android';
const none = 0xffffffff;
const xmlLimit = 512 * 1024;

function requireFormat(valid: boolean, detail: string): void {
  if (!valid) throw new Error('APK 资源格式或大小不受支持：' + detail);
}

interface Chunk { type: number; start: number; body: number; end: number }

function chunkAt(data: Buffer, start: number, limit: number): Chunk {
  requireFormat(start + 8 <= limit, '数据块头不完整');
  const header = data.readUInt16LE(start + 2), size = data.readUInt32LE(start + 4);
  requireFormat(header >= 8 && size >= header && start + size <= limit, '数据块边界');
  return { type: data.readUInt16LE(start), start, body: start + header, end: start + size };
}

class Strings {
  private readonly count: number;
  private readonly utf8: boolean;
  private readonly start: number;
  private readonly end: number;
  private readonly decoded = new Map<number, string>();
  private decodedChars = 0;
  constructor(private readonly data: Buffer, private readonly chunk: Chunk) {
    requireFormat(chunk.type === 1 && chunk.body - chunk.start >= 28, '字符串池头');
    this.count = data.readUInt32LE(chunk.start + 8);
    this.utf8 = !!(data.readUInt32LE(chunk.start + 16) & 256);
    this.start = chunk.start + data.readUInt32LE(chunk.start + 20);
    const styles = data.readUInt32LE(chunk.start + 24);
    this.end = styles ? chunk.start + styles : chunk.end;
    requireFormat(this.count <= 200_000 && chunk.body + this.count * 4 <= this.start
      && this.start <= this.end && this.end <= chunk.end, '字符串池边界');
  }
  get(index: number): string {
    requireFormat(index < this.count, '字符串索引');
    const cached = this.decoded.get(index);
    if (cached !== undefined) return cached;
    let p = this.start + this.data.readUInt32LE(this.chunk.body + index * 4);
    const readLength = () => {
      const step = this.utf8 ? 1 : 2, mask = this.utf8 ? 128 : 32768;
      requireFormat(p + step <= this.end, '字符串长度');
      const first = this.data.readUIntLE(p, step); p += step;
      if (first < mask) return first;
      requireFormat(p + step <= this.end, '字符串长度');
      const rest = this.data.readUIntLE(p, step); p += step;
      return (first - mask) * (this.utf8 ? 256 : 65536) + rest;
    };
    const units = readLength();
    const length = this.utf8 ? readLength() : units * 2;
    requireFormat(length <= 64 * 1024 && p + length <= this.end, '字符串超限');
    const value = this.data.toString(this.utf8 ? 'utf8' : 'utf16le', p, p + length);
    this.decodedChars += value.length;
    requireFormat(this.decodedChars <= 2 * 1024 * 1024, '字符串池展开超限');
    this.decoded.set(index, value);
    return value;
  }
}

function scalar(type: number, bits: number, strings: Strings): string {
  const hex = bits.toString(16).padStart(8, '0');
  if (type === 1 || type === 7) return '@0x' + hex;
  if (type === 2 || type === 8) return '?0x' + hex;
  if (type === 3) return strings.get(bits);
  if (type === 4) {
    const word = Buffer.allocUnsafe(4); word.writeUInt32LE(bits);
    return String(word.readFloatLE());
  }
  if (type === 5 || type === 6) {
    const value = (bits >> 8) * [1, 1 / 128, 1 / 32768, 1 / 8388608][(bits >> 4) & 3];
    if (type === 6) return String(value * 100) + ((bits & 15) === 1 ? '%p' : '%');
    return String(value) + (['px', 'dp', 'sp', 'pt', 'in', 'mm'][bits & 15] ?? '');
  }
  if (type === 0x10) return String(bits | 0);
  if (type === 0x11) return '0x' + bits.toString(16);
  if (type === 0x12) return bits ? 'true' : 'false';
  if (type >= 0x1c && type <= 0x1f) return '#' + hex;
  return '';
}

function attrName(uri: string | null, local: string, prefix?: string | null): string {
  if (uri === androidNamespace) return 'android:' + local;
  return prefix ? prefix + ':' + local : local;
}
function node(name: string): ApkXmlNode {
  return { name, attributes: Object.create(null) as Record<string, string>, children: [], text: '' };
}

function textXml(xml: string): ApkXmlNode {
  requireFormat(xml.length <= 128 * 1024 && !/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)
    && (xml.match(/</g)?.length ?? 0) <= 3000, '文本 XML 超限或包含实体声明');
  const document = new DOMParser({ onError: () => { throw new Error('APK 文本 XML 格式错误'); } }).parseFromString(xml, 'application/xml');
  function convert(element: Element, depth: number): ApkXmlNode {
    requireFormat(depth <= 48 && element.attributes.length <= 96, 'XML 层数或属性过多');
    const result = node(element.tagName);
    for (let n = 0; n < element.attributes.length; n++) {
      const attr = element.attributes.item(n)!;
      if (attr.namespaceURI !== 'http://www.w3.org/2000/xmlns/') {
        result.attributes[attrName(attr.namespaceURI, attr.localName || attr.name, attr.prefix)] = attr.value;
      }
    }
    for (let child = element.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 1) result.children.push(convert(child as Element, depth + 1));
      if (child.nodeType === 3 || child.nodeType === 4) result.text += child.nodeValue;
    }
    return result;
  }
  if (!document.documentElement) throw new Error('APK XML 没有根节点');
  return convert(document.documentElement, 1);
}

export function parseApkXml(data: Buffer, keepAttributeIds = false): ApkXmlNode {
  requireFormat(data.length > 0 && data.length <= xmlLimit, 'XML 大小');
  if (data[0] !== 3) {
    if (data[0] === 0xff && data[1] === 0xfe) return textXml(data.toString('utf16le', 2));
    return textXml(data.toString('utf8').replace(/^\uFEFF/, ''));
  }
  const xml = chunkAt(data, 0, data.length);
  requireFormat(xml.type === 3 && xml.end === data.length, '二进制 XML 根块');
  const stack: ApkXmlNode[] = [];
  const prefixes = new Map<number, string[]>();
  let root: ApkXmlNode | undefined, strings: Strings | undefined;
  let resourceIds: Buffer | undefined;
  let nodes = 0, used = 0, chunks = 0;
  for (let pos = xml.body; pos < xml.end;) {
    const item = chunkAt(data, pos, xml.end); pos = item.end;
    requireFormat(++chunks <= 7000, 'XML 块数超限');
    const p = item.body;
    if (item.type === 1) { strings = new Strings(data, item); continue; }
    if (item.type === 0x180 && keepAttributeIds) {
      requireFormat((item.end - p) % 4 === 0, 'XML 属性资源索引');
      resourceIds = data.subarray(p, item.end);
      continue;
    }
    if (item.type < 0x100 || item.type > 0x104) continue;
    if (!strings) throw new Error('APK XML 缺少字符串池');
    requireFormat(p + 8 <= item.end, 'XML 节点');
    const first = data.readUInt32LE(p), second = data.readUInt32LE(p + 4);
    if (item.type === 0x100) {
      const names = prefixes.get(second) ?? [];
      names.push(first === none ? '' : strings.get(first)); prefixes.set(second, names);
    } else if (item.type === 0x101) {
      prefixes.get(second)?.pop();
    } else if (item.type === 0x102) {
      requireFormat(p + 20 <= item.end && ++nodes <= 1500 && stack.length < 48, 'XML 元素超限');
      const start = p + data.readUInt16LE(p + 8), stride = data.readUInt16LE(p + 10), count = data.readUInt16LE(p + 12);
      requireFormat(start >= p + 20 && stride >= 20 && count <= 96 && start + count * stride <= item.end, 'XML 属性边界');
      const result = node(strings.get(second)); used += result.name.length;
      for (let i = 0; i < count; i++) {
        const a = start + i * stride, ns = data.readUInt32LE(a);
        const index = data.readUInt32LE(a + 4);
        const local = strings.get(index);
        const key = attrName(ns === none ? null : strings.get(ns), local, prefixes.get(ns)?.at(-1));
        if (resourceIds && (index + 1) * 4 <= resourceIds.length) {
          const id = resourceIds.readUInt32LE(index * 4);
          if (id) (result.attributeIds ??= {})[id] = key;
        }
        const raw = data.readUInt32LE(a + 8);
        const value = raw === none ? scalar(data[a + 15], data.readUInt32LE(a + 16), strings) : strings.get(raw);
        used += key.length + value.length; result.attributes[key] = value;
      }
      if (!stack.length) { requireFormat(!root, '多个 XML 根元素'); root = result; }
      else stack[stack.length - 1].children.push(result);
      stack.push(result);
    } else if (item.type === 0x103) {
      requireFormat(stack.pop()?.name === strings.get(second), 'XML 元素闭合');
    } else if (stack.length) {
      const text = strings.get(first); used += text.length; stack[stack.length - 1].text += text;
    }
    requireFormat(used <= xmlLimit, 'XML 展开超限');
  }
  if (!root || stack.length) throw new Error('APK XML 元素不完整');
  return root;
}

interface Resource { value: string; score: number }
export function parseApkResources(data?: Buffer): ApkResourceTable {
  const values = new Map<number, Resource>(), names = new Map<string, number>();
  const arrays = new Map<number, string[]>();
  const styles = new Map<number, { parent: number; items: Map<number, string>; score: number }>();
  const attrs = new Map<number, string>([
    [0x01010054, 'windowBackground'], [0x01010564, 'windowSplashscreenContent'],
    [0x0101062c, 'windowSplashScreenBackground'], [0x0101062d, 'windowSplashScreenAnimatedIcon'],
    [0x0101062f, 'windowSplashScreenBrandingImage']
  ]);
  let styleItems = 0;
  let arrayItems = 0;
  const table: ApkResourceTable = { entries: () => names.entries(), resolve(original) {
    let value = original;
    const seen = new Set<number>();
    for (let depth = 0; value.startsWith('@') && depth < 16; depth++) {
      const numeric = /^@0x([0-9a-f]{8})$/i.exec(value);
      const id = numeric ? parseInt(numeric[1], 16) : names.get(value.slice(1));
      if (id === undefined || seen.has(id)) break;
      const entry = values.get(id);
      if (!entry) break;
      seen.add(id); value = entry.value;
    }
    return value;
  }, theme(ref) {
    const result: Record<string, string> = Object.create(null);
    let id = /^@0x[\da-f]{8}$/i.test(ref) ? parseInt(ref.slice(1), 16) : names.get(ref.slice(1));
    const seen = new Set<number>();
    for (let depth = 0; id && !seen.has(id) && depth < 16; depth++) {
      seen.add(id);
      const style = styles.get(id);
      if (!style) break;
      for (const [key, v] of style.items) {
        const name = attrs.get(key);
        if (name && !Object.hasOwn(result, name)) result[name] = table.resolve(v);
      }
      id = style.parent;
    }
    return result;
  }, array(id) {
    return arrays.get(id)?.map(v => table.resolve(v));
  }, layouts() {
    const entries: { name: string; path: string }[] = [];
    for (const key of names.keys()) {
      if (!key.startsWith('layout/')) continue;
      const name = key.slice(7), path = table.resolve('@' + key);
      if (/^[\w.$-]{1,180}$/.test(name) && path.length <= 512 && /^res\/(?:[\w$.-]+\/)*[\w$.-]+\.xml$/.test(path)
        && !path.split('/').some(part => part === '.' || part === '..')) entries.push({ name, path });
      if (entries.length >= 2048) break;
    }
    return entries;
  } };
  if (!data?.length) return table;
  requireFormat(data.length <= 8 * 1024 * 1024, 'resources.arsc 大小');
  const root = chunkAt(data, 0, data.length);
  requireFormat(root.type === 2 && root.body >= 12, 'resources.arsc 根块');
  let strings: Strings | undefined, slots = 0, chars = 0, chunks = 0;
  for (let pos = root.body; pos < root.end;) {
    const pkg = chunkAt(data, pos, root.end); pos = pkg.end;
    requireFormat(++chunks <= 8192, '资源块数超限');
    if (pkg.type === 1) { strings = new Strings(data, pkg); continue; }
    if (pkg.type !== 0x200 || !strings) continue;
    requireFormat(pkg.body - pkg.start >= 284, '资源包头');
    const pkgId = data.readUInt32LE(pkg.start + 8);
    if (pkgId === 0 || pkgId > 255) continue;
    const types = new Strings(data, chunkAt(data, pkg.start + data.readUInt32LE(pkg.start + 268), pkg.end));
    const keys = new Strings(data, chunkAt(data, pkg.start + data.readUInt32LE(pkg.start + 276), pkg.end));
    const typeOffset = pkg.body - pkg.start >= 288 ? data.readUInt32LE(pkg.start + 284) : 0;
    for (let next = pkg.body; next < pkg.end;) {
      const type = chunkAt(data, next, pkg.end); next = type.end;
      requireFormat(++chunks <= 8192, '资源块数超限');
      if (type.type !== 0x201) continue;
      const p = type.start;
      requireFormat(type.body - p >= 24, '类型头');
      const typeId = data[p + 8], flags = data[p + 9], count = data.readUInt32LE(p + 12), base = p + data.readUInt32LE(p + 16);
      requireFormat((flags & ~3) === 0 && flags !== 3, '资源索引编码');
      const config = data.readUInt32LE(p + 20);
      requireFormat(typeId > 0 && typeId + typeOffset < 256 && config >= 4 && config <= 256 && p + 20 + config <= type.body, '资源配置');
      let score = 0;
      // Prefer unqualified resources. For density-only assets, keep one variant.
      for (let c = p + 24; c < p + 20 + config; c++) if (data[c]) score++;
      const typeName = types.get(typeId - 1), stride = flags & 2 ? 2 : 4;
      slots += count;
      requireFormat(count <= 65536 && slots <= 600_000 && type.body + count * stride <= base && base <= type.end, '资源索引超限');
      for (let n = 0; n < count; n++) {
        const slot = type.body + n * stride;
        let id = n, offset: number;
        if (flags & 1) { id = data.readUInt16LE(slot); offset = data.readUInt16LE(slot + 2) * 4; }
        else if (flags & 2) { offset = data.readUInt16LE(slot); if (offset === 0xffff) continue; offset *= 4; }
        else { offset = data.readUInt32LE(slot); if (offset === none) continue; }
        const resId = pkgId * 0x1000000 + (typeId + typeOffset) * 0x10000 + id;
        if ((values.get(resId)?.score ?? Infinity) <= score) continue;
        const entry = base + offset;
        requireFormat(entry + 8 <= type.end, '资源值边界');
        const entryFlags = data.readUInt16LE(entry + 2);
        let key: number, value: string;
        if (entryFlags & 1) {
          if (typeName !== 'array' && typeName !== 'style') continue;
          const size = data.readUInt16LE(entry);
          requireFormat(size >= 16 && entry + size <= type.end, '数组资源头');
          const length = data.readUInt32LE(entry + 12);
          requireFormat(entry + size + length * 12 <= type.end, '数组资源边界');
          if (typeName === 'style') {
            if (length > 512 || styleItems + length > 32768 || styles.size >= 4096 ||
                (styles.get(resId)?.score ?? Infinity) <= score) continue;
            const items = new Map<number, string>();
            for (let i = 0; i < length; i++) {
              const field = entry + size + i * 12, attr = data.readUInt32LE(field);
              if (!attrs.has(attr) && (attr >>> 24) === 1) continue;
              if (data.readUInt16LE(field + 4) !== 8) continue;
              const v = scalar(data[field + 7], data.readUInt32LE(field + 8), strings);
              if (v.length <= 512) { items.set(attr, v); chars += v.length; }
            }
            styleItems += length;
            styles.set(resId, { parent: data.readUInt32LE(entry + 8), items, score });
            const name = 'style/' + keys.get(data.readUInt32LE(entry + 4));
            chars += name.length;
            requireFormat(chars <= 4 * 1024 * 1024, '资源表展开超限');
            names.set(name, resId);
            continue;
          }
          if (length > 512 || arrayItems + length > 16384) continue;
          const items: string[] = [];
          for (let i = 0; i < length; i++) {
            const v = entry + size + i * 12 + 4;
            requireFormat(data.readUInt16LE(v) === 8, '数组资源元素');
            const text = scalar(data[v + 3], data.readUInt32LE(v + 4), strings);
            chars += text.length;
            items.push(text);
          }
          arrays.set(resId, items); arrayItems += length;
          key = data.readUInt32LE(entry + 4); value = '';
        } else if (entryFlags & 8) {
          key = data.readUInt16LE(entry);
          value = scalar(entryFlags >> 8, data.readUInt32LE(entry + 4), strings);
        } else {
          const size = data.readUInt16LE(entry), v = entry + size;
          requireFormat(size >= 8 && v + 8 <= type.end && data.readUInt16LE(v) >= 8, '资源标量边界');
          key = data.readUInt32LE(entry + 4);
          value = scalar(data[v + 3], data.readUInt32LE(v + 4), strings);
        }
        const name = typeName + '/' + keys.get(key);
        if (typeName === 'attr' && name.startsWith('attr/windowSplashScreen')) attrs.set(resId, name.slice(5));
        chars += name.length + value.length;
        requireFormat(values.size < 40_000 && chars <= 4 * 1024 * 1024, '资源表展开超限');
        values.set(resId, { value, score }); names.set(name, resId);
      }
    }
  }
  return table;
}
