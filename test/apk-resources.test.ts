import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { parseApkResources, parseApkXml } from '../src/apk-resources';

function block(type: number, headerBytes: number, size: number): Buffer {
  const b = Buffer.alloc(size);
  b.writeUInt16LE(type); b.writeUInt16LE(headerBytes, 2); b.writeUInt32LE(size, 4);
  return b;
}
function pool(values: string[]): Buffer {
  const offsets: number[] = [], strings: Buffer[] = [];
  let bytes = 0;
  for (const value of values) {
    const text = Buffer.from(value);
    offsets.push(bytes); strings.push(Buffer.from([value.length, text.length]), text, Buffer.alloc(1));
    bytes += 3 + text.length;
  }
  const start = 28 + 4 * values.length;
  const b = block(1, 28, (start + bytes + 3) & ~3);
  b.writeUInt32LE(values.length, 8); b.writeUInt32LE(256, 16); b.writeUInt32LE(start, 20);
  offsets.forEach((offset, index) => b.writeUInt32LE(offset, 28 + 4 * index));
  Buffer.concat(strings).copy(b, start);
  return b;
}

test('plain layouts canonicalize Android attributes, preserve text, and reject entity declarations', () => {
  const layout = parseApkXml(Buffer.from('<LinearLayout xmlns:x="http://schemas.android.com/apk/res/android"><TextView x:text="你好 &amp; hi">body</TextView></LinearLayout>'));
  assert.equal(layout.children[0].attributes['android:text'], '你好 & hi');
  assert.equal(layout.children[0].text, 'body');
  assert.throws(() => parseApkXml(Buffer.from('<!DOCTYPE a><a/>')));
  assert.throws(() => parseApkXml(Buffer.from('<a>'.repeat(100) + '</a>'.repeat(100))));
});

test('compiled XML decodes a typed attribute and rejects an attribute stride outside its chunk', () => {
  const strings = pool(['TextView', 'http://schemas.android.com/apk/res/android', 'textSize']);
  const start = block(0x102, 16, 56), end = block(0x103, 16, 24);
  start.writeUInt32LE(0xffffffff, 16); // name index 0
  start.writeUInt16LE(20, 24); start.writeUInt16LE(20, 26); start.writeUInt16LE(1, 28);
  start.writeUInt32LE(1, 36); start.writeUInt32LE(2, 40); start.writeUInt32LE(0xffffffff, 44);
  start.writeUInt16LE(8, 48); start[51] = 5; start.writeUInt32LE((18 << 8) | 2, 52);
  end.writeUInt32LE(0xffffffff, 16);
  const mapping = block(0x180, 8, 20);
  mapping.writeUInt32LE(0x01010095, 16);
  const xml = block(3, 8, 8 + strings.length + mapping.length + start.length + end.length);
  Buffer.concat([strings, mapping, start, end]).copy(xml, 8);
  assert.equal(parseApkXml(xml).attributes['android:textSize'], '18sp');
  assert.equal(parseApkXml(xml, true).attributeIds?.[0x01010095], 'android:textSize');
  xml.writeUInt16LE(700, 8 + strings.length + mapping.length + 26);
  assert.throws(() => parseApkXml(xml), /属性边界/);
});

test('resource catalog resolves sparse compact layout entries and follows aliases to optimized paths', () => {
  const paths = pool(['res/aB.xml', 'res/../bad.xml']), types = pool(['layout']), keys = pool(['screen', 'alias', 'bad']);
  const header = 24, count = 3, entries = header + count * 4;
  const chunk = block(0x201, header, entries + count * 8);
  chunk[8] = 1; chunk[9] = 1;
  chunk.writeUInt32LE(count, 12); chunk.writeUInt32LE(entries, 16); chunk.writeUInt32LE(4, 20);
  for (let i = 0; i < count; i++) {
    chunk.writeUInt16LE(10 + i, header + i * 4); chunk.writeUInt16LE(i * 2, header + i * 4 + 2);
    const p = entries + i * 8;
    chunk.writeUInt16LE(i, p); chunk.writeUInt16LE(((i === 1 ? 1 : 3) << 8) | 8, p + 2);
    chunk.writeUInt32LE([0, 0x7f01000a, 1][i], p + 4);
  }
  const pkg = block(0x200, 288, 288 + types.length + keys.length + chunk.length);
  pkg.writeUInt32LE(0x7f, 8); pkg.writeUInt32LE(288, 268); pkg.writeUInt32LE(288 + types.length, 276);
  Buffer.concat([types, keys, chunk]).copy(pkg, 288);
  const table = block(2, 12, 12 + paths.length + pkg.length);
  table.writeUInt32LE(1, 8); Buffer.concat([paths, pkg]).copy(table, 12);
  const resources = parseApkResources(table);
  assert.equal(resources.resolve('@0x7f01000b'), 'res/aB.xml');
  assert.equal(resources.resolve('@layout/screen'), 'res/aB.xml');
  assert.equal(resources.resolve('@string/missing'), '@string/missing');
  assert.deepEqual(resources.layouts(), [{ name: 'screen', path: 'res/aB.xml' }, { name: 'alias', path: 'res/aB.xml' }]);
  assert.throws(() => parseApkResources(table.subarray(0, 100)));
  assert.deepEqual(parseApkResources().layouts(), []);
});

test('array resources expose string and integer values and bound the number of map entries', () => {
  const strings = pool(['Sun', 'Moon']), types = pool(['array']), keys = pool(['labels']);
  const chunk = block(0x201, 24, 28 + 16 + 3 * 12);
  chunk[8] = 1;
  chunk.writeUInt32LE(1, 12); chunk.writeUInt32LE(28, 16); chunk.writeUInt32LE(4, 20);
  chunk.writeUInt16LE(16, 28); chunk.writeUInt16LE(1, 30); chunk.writeUInt32LE(3, 40);
  for (let i = 0; i < 3; i++) {
    const offset = 44 + 12 * i;
    chunk.writeUInt32LE(0x01000000 + i, offset);
    chunk.writeUInt16LE(8, offset + 4); chunk[offset + 7] = i < 2 ? 3 : 16;
    chunk.writeUInt32LE(i, offset + 8);
  }
  const pkg = block(0x200, 288, 288 + types.length + keys.length + chunk.length);
  pkg.writeUInt32LE(0x7f, 8); pkg.writeUInt32LE(288, 268); pkg.writeUInt32LE(288 + types.length, 276);
  Buffer.concat([types, keys, chunk]).copy(pkg, 288);
  const table = block(2, 12, 12 + strings.length + pkg.length);
  table.writeUInt32LE(1, 8); Buffer.concat([strings, pkg]).copy(table, 12);
  assert.deepEqual(parseApkResources(table).array(0x7f010000), ['Sun', 'Moon', '2']);
  table.writeUInt32LE(1000, table.length - chunk.length + 40);
  assert.throws(() => parseApkResources(table), /数组资源边界/);
});

test('compiled launch themes inherit splash attributes and stop on parent cycles', () => {
  const strings = pool(['unused']), types = pool(['style']), keys = pool(['Child', 'Parent']);
  const chunk = block(0x201, 24, 32 + 56);
  chunk[8] = 1;
  chunk.writeUInt32LE(2, 12); chunk.writeUInt32LE(32, 16); chunk.writeUInt32LE(4, 20);
  chunk.writeUInt32LE(28, 28);
  for (let i = 0; i < 2; i++) {
    const off = 32 + i * 28;
    chunk.writeUInt16LE(16, off); chunk.writeUInt16LE(1, off + 2);
    chunk.writeUInt32LE(i, off + 4); chunk.writeUInt32LE(i ? 0x7f010000 : 0x7f010001, off + 8);
    chunk.writeUInt32LE(1, off + 12); chunk.writeUInt32LE(i ? 0x0101062c : 0x0101062d, off + 16);
    chunk.writeUInt16LE(8, off + 20); chunk[off + 23] = i ? 0x1c : 1;
    chunk.writeUInt32LE(i ? 0xff445566 : 0x7f020005, off + 24);
  }
  const pkg = block(0x200, 288, 288 + types.length + keys.length + chunk.length);
  pkg.writeUInt32LE(0x7f, 8); pkg.writeUInt32LE(288, 268); pkg.writeUInt32LE(288 + types.length, 276);
  Buffer.concat([types, keys, chunk]).copy(pkg, 288);
  const table = block(2, 12, 12 + strings.length + pkg.length);
  table.writeUInt32LE(1, 8); Buffer.concat([strings, pkg]).copy(table, 12);
  assert.deepEqual({ ...parseApkResources(table).theme('@style/Child') }, {
    windowSplashScreenBackground: '#ff445566', windowSplashScreenAnimatedIcon: '@0x7f020005'
  });
});
