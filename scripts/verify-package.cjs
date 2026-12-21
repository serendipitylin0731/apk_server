const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pipeline } = require('node:stream/promises');
const yauzl = require('yauzl');

const extensionModules = ['extension', 'local-apk', 'apk-archive', 'apk-layout', 'apk-resources', 'apk-web', 'rail-catalog', 'cache', 'io', 'types', 'webview', 'zip'];
const mediaFiles = ['media/preview.js', 'media/preview.css', 'media/icon.png'];
const runtimeDependencies = ['@xmldom/xmldom', 'parse5', 'yauzl'];
const required = ['extension.vsixmanifest', '[Content_Types].xml', 'extension/package.json', 'extension/readme.md',
  'extension/changelog.md', 'extension/license.txt', ...mediaFiles.map(file => 'extension/' + file),
  ...extensionModules.map(name => 'extension/dist/' + name + '.js')];

function vendorFile(name) {
  const prefix = 'extension/dist/node_modules/';
  if (!name.startsWith(prefix)) return false;
  // Only the three production packages and their locked transitive dependencies.
  const rest = name.slice(prefix.length);
  const pkg = /^(?:@xmldom\/xmldom|parse5(?:\/node_modules\/entities)?|yauzl(?:\/node_modules\/pend)?)\/(.+)$/.exec(rest);
  return !!pkg && !pkg[1].split('/').includes('node_modules') &&
    (/(?:^|\/)(?:licen[cs]e|notice|copying)(?:\.(?:md|txt))?$/i.test(pkg[1]) ||
     /\.(?:js|cjs|json)$/i.test(pkg[1]));
}

async function unpack(file, directory) {
  const allowed = new Set(required);
  const seen = new Set();
  const zip = await yauzl.openPromise(file, { lazyEntries: true, autoClose: false, strictFileNames: true });
  let bytes = 0;
  try {
    if (zip.entryCount > 1500) throw new Error('VSIX 条目数量超出轻量安装包预算。');
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName, canonical = name.toLowerCase();
      if (name.split('/').some(part => !part || part === '.' || part === '..') || name.includes('\\') ||
          (!allowed.has(name) && !(canonical === 'extension/license.txt') && !vendorFile(name)) || seen.has(canonical)) {
        throw new Error(`VSIX 包含非预期条目：${name}`);
      }
      if (((entry.externalFileAttributes >>> 28) === 10) || entry.uncompressedSize === 0 || (bytes += entry.uncompressedSize) > 16 * 1024 ** 2) {
        throw new Error(`VSIX 资源无效或超出大小预算：${name}`);
      }
      seen.add(canonical);
      const dest = path.join(directory, name);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(dest, { flags: 'wx' }));
    }
  } finally { zip.close(); }
  for (const name of required) {
    if (!seen.has(name.toLowerCase())) throw new Error(`安装包缺少文件：${name}`);
  }
}

async function verify(file) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-preview-vsix-'));
  try {
    await unpack(file, directory);
    const base = path.join(directory, 'extension');
    const packaged = JSON.parse(await fs.readFile(path.join(base, 'package.json'), 'utf8'));
    if (packaged.version !== require('../package.json').version || packaged.main !== './dist/extension.js') throw new Error('安装包版本或入口与源代码不匹配。');
    if (Object.keys(packaged.dependencies).sort().join() !== [...runtimeDependencies].sort().join()) throw new Error('安装包的运行依赖不匹配。');
    if (packaged.icon !== 'media/icon.png') throw new Error('扩展清单缺少插件图标。');
    const icon = await fs.readFile(path.join(base, packaged.icon));
    if (icon.length < 33 || !icon.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) || icon.toString('ascii', 12, 16) !== 'IHDR' ||
        icon.readUInt32BE(16) < 128 || icon.readUInt32BE(16) !== icon.readUInt32BE(20)) throw new Error('插件图标必须是至少 128 像素的正方形 PNG。');

    // The extension host supplies vscode. Provide its module name only, outside
    // the extracted extension, then load the entry without activating the plugin.
    const vscode = path.join(directory, 'node_modules', 'vscode');
    await fs.mkdir(vscode, { recursive: true });
    await fs.writeFile(path.join(vscode, 'index.js'), 'module.exports = {};\n');
    const entry = path.join(base, 'dist', 'extension.js'), standalone = createRequire(entry);
    const vendorDir = path.join(base, 'dist', 'node_modules') + path.sep;
    for (const name of runtimeDependencies) {
      const resolved = standalone.resolve(name);
      if (!resolved.startsWith(vendorDir)) throw new Error(`安装包缺少运行依赖：${name}`);
      standalone(name);
    }
    for (const [pkg, imports] of [['parse5', ['entities/decode', 'entities/escape']], ['yauzl', ['pend']]]) {
      const load = createRequire(standalone.resolve(pkg));
      for (const specifier of imports) {
        if (!load.resolve(specifier).startsWith(vendorDir)) throw new Error(`安装包缺少传递依赖：${specifier}`);
        load(specifier);
      }
    }
    for (const name of extensionModules) standalone('./' + name);
    if (typeof standalone('./extension').activate !== 'function') throw new Error('VSIX 入口缺少 activate。');

    const { DOMParser } = standalone('@xmldom/xmldom');
    const manifest = new DOMParser().parseFromString(await fs.readFile(path.join(directory, 'extension.vsixmanifest'), 'utf8'), 'application/xml');
    const iconPath = 'extension/' + packaged.icon;
    if (manifest.getElementsByTagName('Icon')[0]?.textContent !== iconPath || !Array.from(manifest.getElementsByTagName('Asset')).some(asset => asset.getAttribute('Type') === 'Microsoft.VisualStudio.Services.Icons.Default' && asset.getAttribute('Path') === iconPath)) {
      throw new Error('VSIX 未声明插件显示图标。');
    }
    console.log('VSIX 校验通过：轻量预览入口、页面、图标和独立运行依赖齐全。');
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
module.exports = { verify, extensionModules, mediaFiles, runtimeDependencies };
if (require.main === module) verify(path.resolve(process.argv[2])).catch(error => { console.error(error); process.exitCode = 1; });
