import type { ApkArchive } from './apk-archive';
import { parseApkXml, type ApkResourceTable, type ApkXmlNode } from './apk-resources';
import type { DexInfo } from './canvas-dex';
import { aborted } from './types';

const ref = (id: number) => '@0x' + id.toString(16).padStart(8, '0');
const pathXml = /^res\/(?:[\w$.-]+\/)*[\w$.-]+\.xml$/;

// Walk files mentioned by active methods and layout attributes first. Reading
// layout files alphabetically can otherwise spend the entire allowance on
// framework resources before reaching the Activity being opened.
export async function interfaceResources(apk: ApkArchive, table: ApkResourceTable,
  layouts: ReadonlyMap<string, Buffer>, dex: DexInfo, constants: ReadonlySet<number>, pkg: string, signal?: AbortSignal) {
  const names = new Map(table.entries()), byId = new Map([...names].map(([key, id]) => [id, key]));
  const overrides = new Map<number, string>();
  for (const [i, id] of dex.initial) {
    if (typeof id !== 'number' || id <= 0 || byId.has(id)) continue;
    const field = dex.fields[i], group = /\/R\$(\w+);$/.exec(dex.types[field.owner])?.[1];
    if (!group) continue;
    const key = group + '/' + field.name;
    if (names.has(key)) continue;
    names.set(key, id); byId.set(id, key);
    const path = 'res/' + key + '.xml';
    if (apk.size(path)) overrides.set(id, path);
  }
  const value = (id: number) => overrides.get(id) ?? table.resolve(ref(id));
  const priority = new Set<number>(), pending = new Map<string, boolean>(), custom = new Set<string>();
  const pathFor = (path: string, layout: boolean) => {
    if (pending.size < 384 && path.length <= 512 && pathXml.test(path) && !pending.has(path)) pending.set(path, layout);
  };
  function reference(id: number) {
    const key = byId.get(id);
    if (!key || priority.has(id)) return;
    priority.add(id);
    if (/^(layout|drawable|mipmap|color)\//.test(key)) pathFor(value(id), key.startsWith('layout/'));
  }
  for (const n of constants) reference(n);
  // Non-final R fields are also common. Only visit fields of R classes
  // reached by the linker, never arbitrary classes from the archive.
  for (const [i, id] of dex.initial) {
    if (typeof id === 'number' && /\/R\$layout;$/.test(dex.types[dex.fields[i].owner])) reference(id);
  }
  const watch = (node: ApkXmlNode) => {
    const candidate = node.name === 'fragment' || node.name.endsWith('FragmentContainerView')
      ? node.attributes['android:name'] || node.attributes.class : node.name === 'view' ? node.attributes.class : node.name;
    const name = candidate?.startsWith('.') ? pkg + candidate : candidate;
    if (custom.size < 48 && name?.includes('.') && name.length <= 230 && !/^(?:android|androidx|java|com\.google\.android\.material)\./.test(name)) {
      const descriptor = 'L' + name.replaceAll('.', '/') + ';';
      if (!dex.types.includes(descriptor)) custom.add(descriptor);
    }
    for (const input of Object.values(node.attributes)) {
      if (!input.startsWith('@')) continue;
      const key = input.replace(/^@\+?/, ''), id = /^0x[\da-f]+$/i.test(key) ? Number(key) : names.get(key);
      if (id) reference(id);
      else if (/^(layout|drawable|mipmap|color)\/[\w$.-]+$/.test(key)) pathFor('res/' + key + '.xml', key.startsWith('layout/'));
    }
  };
  const trees: [string, ApkXmlNode][] = [], drawables: [string, ApkXmlNode][] = [];
  let treeSize = 0, otherBytes = 0, inspected = 0;
  const seen = new Set<string>();
  async function include(file: string, layout: boolean, linked: boolean) {
    if (seen.has(file)) return;
    seen.add(file);
    try {
      let bytes = layouts.get(file);
      if (!bytes) {
        const length = apk.size(file);
        if (!length || length > 128 * 1024 || otherBytes + length > 704 * 1024 || ++inspected > 96) return;
        otherBytes += length;
        bytes = await apk.read(file, length, signal);
      }
      const tree = parseApkXml(bytes, linked && layout);
      const size = JSON.stringify(tree).length;
      if (size + treeSize > 800000) return;
      (layout ? trees : drawables).push([file, tree]);
      treeSize += size;
      if (linked) {
        const queue = [tree];
        for (const node of queue) {
          watch(node);
          for (const child of node.children) queue.push(child);
        }
      }
    } catch { aborted(signal); } // An optional resource should not discard a working entry.
  }
  // Iterating the map also visits any <include> or drawable added above.
  for (const [file, layout] of pending) await include(file, layout, true);
  for (const file of layouts.keys()) {
    if (treeSize > 795000) break;
    await include(file, true, false);
  }
  const resources: Record<number, string> = {}, arrays: Record<number, string[]> = {};
  const identifiers: [string, number][] = [];
  let characters = 0;
  function add(id: number) {
    const name = byId.get(id);
    if (!name || !/^(?:array|layout|id|string|color|bool|integer|dimen|raw|drawable|mipmap|font)\//.test(name)) return;
    if (identifiers.length >= 5200 || Object.hasOwn(resources, id)) return;
    const text = value(id);
    const entries = name.startsWith('array/') ? table.array(id) : undefined;
    const size = name.length + text.length + (entries?.reduce((n, s) => n + s.length + 4, 0) ?? 0);
    if (characters + size > 560000) return;
    characters += size;
    if (entries) arrays[id] = entries;
    identifiers.push([name, id]); resources[id] = text;
  }
  for (const id of priority) add(id);
  for (const id of byId.keys()) add(id);
  return { custom, payload: { resources, arrays, identifiers, layouts: trees, drawables } };
}
