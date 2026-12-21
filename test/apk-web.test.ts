import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { buildApkWebPage } from '../src/apk-web';

const nonce = 'test-web-nonce';
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jp1sAAAAASUVORK5CYII=', 'base64');
function page(html: string, assets: Record<string, string | Buffer> = {}): string {
  const files = new Map<string, Buffer>([['views/index.html', Buffer.from(html)]]);
  for (const [file, data] of Object.entries(assets)) { files.set(file, Buffer.from(data)); }
  return buildApkWebPage('views/index.html', files, nonce);
}

test('application setup arguments cannot break out of the nonced script', () => {
  const files = new Map([['index.html', Buffer.from('<body>page</body>')]]);
  const html = buildApkWebPage('index.html', files, nonce, () => {}, ['</ScRiPt><script>fake()</script>']);
  assert.equal(elements(html).filter(el => el.tagName === 'script').length, 1);
  assert.doesNotMatch(html, /<script>fake/);
});

function elements(html: string): Tree.Element[] {
  const queue = [...parse(html).childNodes], result: Tree.Element[] = [];
  while (queue.length) {
    const node = queue.pop()!;
    if ('tagName' in node) { result.push(node); queue.push(...node.childNodes); }
  }
  return result;
}

test('packaged HTML uses the offline web root, stylesheet-relative URLs, sprites and responsive images', () => {
  const png = pixel;
  const doc = page('<link rel="stylesheet" href="/css/design.css?ver=4"><body><picture><source srcset="/img/icon.png 2x">' +
    '<img src="../img/icon.png" style="width:2em"></picture><svg><use href="/icons.svg#next"/></svg><input value="本地">',
    { 'css/design.css': '.box{background:url(../img/icon.png)}', 'img/icon.png': png,
      'icons.svg': '<svg><symbol id="next" viewBox="0 0 10 10"><path d="M1 2"/></symbol></svg>' });
  assert.ok(doc.includes('url("data:image/png;base64,' + png.toString('base64') + '")'));
  assert.ok(doc.includes('<source srcset="data:image/png;base64,' + png.toString('base64') + ' 2x">'));
  assert.match(doc, /<svg viewBox="0 0 10 10"><path d="M1 2"><\/path><\/svg>/);
  assert.match(doc, /<style nonce="test-web-nonce">\[data-apk-css="0"\]\{width:2em\}<\/style>/);
  assert.ok(doc.includes('value="本地"'));
});

test('automatic scripts still exclude event handlers, external navigation, package policies and foreign namespaces', () => {
  const doc = page('<base href="https://external.test"><meta http-equiv="refresh" content="0;url=https://external.test">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src *"><body onload="run()"><script type="text/plain">ignored()</script>' +
    '<a href="https://external.test/" ping="https://external.test/">outside</a><a href="#local">inside</a>' +
    '<iframe srcdoc="secret"></iframe><object data="secret"></object><svg><foreignObject><p>secret</p></foreignObject></svg>' +
    '<form action="https://external.test/"><button formaction="https://external.test/">go</button></form>');
  assert.doesNotMatch(doc, /<script|\bonload=|https:\/\/external|secret|<iframe|<object|http-equiv="refresh"|default-src \*/);
  assert.deepEqual(doc.match(/<base[^>]*>/g), ['<base href="about:srcdoc">']);
  assert.match(doc, /<a href="#local">inside<\/a>/);
  assert.match(doc, /form-action 'none'/);
  assert.match(doc, /frame-src 'none'/);
  assert.match(doc, /base-uri about:;/);
});

test('web pages automatically embed packaged scripts and standalone modules, with network data access and deferred order', () => {
  const text = "window.mark = '</SCRIPT><img src=x onerror=bad()>';";
  const doc = page('<head><script defer src="/scripts/main.js"></script></head><body><input id="q"><script>local()</script>' +
    '<script src="https://external.test/other.js"></script><script type="module" src="/scripts/view.mjs"></script></body>',
    { 'scripts/main.js': text, 'scripts/view.mjs': 'moduleOnly()' });
  const nodes = elements(doc);
  assert.equal(nodes.filter(x => x.tagName === 'script').length, 3);
  assert.ok(nodes.filter(x => x.tagName === 'script').every(e => e.attrs.some(a => a.name === 'nonce' && a.value === nonce)));
  assert.ok(!nodes.some(e => e.tagName === 'img' || e.attrs.some(a => a.name === 'onerror')));
  assert.ok(doc.indexOf('local()') < doc.indexOf('window.mark'));
  assert.match(doc, /type="module">moduleOnly\(\)/);
  assert.doesNotMatch(doc, /external\.test|unsafe-eval/);
  assert.match(doc, /connect-src https: http: wss: ws:;/);
  assert.match(doc, /script-src 'unsafe-inline';/);
  assert.match(doc, /script-src 'nonce-test-web-nonce'/);
});

test('bounds nesting and repeated image expansion before building the Webview message', () => {
  assert.throws(() => page('<section>'.repeat(110) + 'x'), /复杂度/);
  const big = Buffer.from(pixel);
  big.writeUInt32BE(2048, 16); big.writeUInt32BE(2048, 20);
  assert.throws(() => page('<img src="/big.png">'.repeat(3), { 'big.png': big }), /大小或复杂度/);
  big.writeUInt32BE(60000, 16);
  assert.doesNotMatch(page('<img src="/big.png">', { 'big.png': big }), /data:image\/png/);
  assert.doesNotMatch(page('<img src="data:image/png;base64,' + big.toString('base64') + '">'), /data:image\/png/);
  const vector = page('<img src="/icon.svg">', { 'icon.svg': '<svg width="12" height="10"><filter id="burst"/><rect width="12" height="10"/></svg>' });
  const encoded = /data:image\/svg\+xml;base64,([^"]+)/.exec(vector)?.[1];
  assert.ok(encoded);
  assert.doesNotMatch(Buffer.from(encoded, 'base64').toString(), /filter/);
});

test('module resolution follows the importing file, bounds imports and keeps all guest syntax in one nonced module', () => {
  const assets = {
    'js/app.mjs': 'import * as f from "./parts/value.js"; import("./next.mjs"); console.log(f.value)',
    'js/parts/value.js': 'export { default as value } from "../data.js"',
    'js/data.js': 'export default "</script><script>BAD</script>";',
    'js/next.mjs': 'export const name="async"'
  };
  const doc = page('<script type="module" src="../js/app.mjs"></script>', assets);
  const scripts = elements(doc).filter(e => e.tagName === 'script');
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].attrs.find(a => a.name === 'nonce')?.value, nonce);
  const content = scripts[0].childNodes[0];
  assert.ok(content.nodeName === '#text' && 'value' in content && content.value.includes('<\\/script><script>BAD<\\/script>'));
  assert.ok(doc.includes('async') && doc.includes('Object.defineProperty'));
  assert.doesNotMatch(doc, /<\/script>\s*<script>BAD|unsafe-eval|\bimport\s*\(/i);
  assert.throws(() => page('<script type="module">import "https://example.org/other.js"</script>'), /未找到包内依赖/);
  assert.throws(() => page('<script type="module">import(someVariable)</script>'), /字符串常量/);
});

test('relative data reads and links stay inside the embedded web root', () => {
  const doc = page('<a href="../details.html">open</a><a href="https://example.org/external.html">external</a>' +
    '<script>fetch("../data.json")</script>', { 'data.json': '"text"', 'details.html': '<main>data</main>' });
  assert.match(doc, /data-apk-target="details.html"/);
  assert.match(doc, /application\/json/);
  assert.doesNotMatch(doc, /https:\/\/example\.org|allow-same-origin|acquireVsCodeApi/);
});
