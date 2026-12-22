const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const yauzl = require('yauzl');
const { supported } = require('./build-runtime.cjs');

const extensionModules = ['extension', 'local-apk', 'app-inspection', 'apk-service', 'apk-modules', 'apk-web-runtime', 'apk-archive', 'apk-layout', 'apk-resources', 'apk-web',
  'canvas-dex', 'canvas-compiler', 'canvas-page', 'canvas-resources', 'canvas-drawable', 'canvas-bridge', 'canvas-runtime', 'canvas-java', 'canvas-io',
  'canvas-network', 'canvas-navigation', 'canvas-activity', 'canvas-fragments', 'canvas-widgets', 'canvas-recycler', 'canvas-layout', 'canvas-android',
  'apk-images', 'apk-portable', 'apk-react', 'apk-launch', 'canvas-compose', 'canvas-bitmap', 'canvas-graphics', 'canvas-screen', 'canvas-audio', 'canvas-database', 'canvas-dialog', 'canvas-storage',
  'rail-bridge', 'rail-catalog', 'rail-network', 'python-service', 'memory', 'cache', 'io', 'types', 'webview', 'zip'];
const mediaFiles = ['media/preview.js', 'media/preview.css', 'media/icon.png'];
const runtimeDependencies = ['@xmldom/xmldom', 'acorn', 'parse5', 'yauzl'];
const required = ['extension.vsixmanifest', '[Content_Types].xml', 'extension/package.json', 'extension/readme.md',
  'extension/changelog.md', 'extension/license.txt', ...mediaFiles.map(file => 'extension/' + file),
  ...extensionModules.map(name => 'extension/dist/' + name + '.js')];
const python = 'extension/dist/python/';
const executable = python + 'bin/python3.13';
const windowsFiles = ['win_sandbox.py', 'python313._pth', ...require('./python/windows-files.json')]
  .map(file => python + 'windows/' + file);
const runtimeFiles = ['guard.so', 'worker.py', 'lib/python313.zip', 'LICENSE.txt', 'NOTICES.txt', 'SOURCE.txt']
  .map(file => python + file).concat(windowsFiles);
const nativeModule = /^extension\/dist\/python\/lib\/python3\.13\/lib-dynload\/[a-z0-9_]+\.cpython-313-x86_64-linux-gnu\.so$/;

function vendorFile(name) {
  const prefix = 'extension/dist/node_modules/';
  if (!name.startsWith(prefix)) return false;
  // Only production packages and their locked transitive dependencies.
  const rest = name.slice(prefix.length);
  const pkg = /^(?:@xmldom\/xmldom|acorn|parse5(?:\/node_modules\/entities)?|yauzl(?:\/node_modules\/pend)?)\/(.+)$/.exec(rest);
  return !!pkg && !pkg[1].split('/').includes('node_modules') &&
    (/(?:^|\/)(?:licen[cs]e|notice|copying)(?:\.(?:md|txt))?$/i.test(pkg[1]) ||
     /\.(?:js|cjs|json)$/i.test(pkg[1]));
}

async function unpack(file, directory) {
  const allowed = new Set([...required, executable, ...runtimeFiles]);
  const seen = new Set();
  const zip = await yauzl.openPromise(file, { lazyEntries: true, autoClose: false, strictFileNames: true });
  let bytes = 0;
  try {
    if (zip.entryCount > 1500) throw new Error('VSIX 条目数量超出轻量安装包预算。');
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName, canonical = name.toLowerCase();
      if (name.split('/').some(part => !part || part === '.' || part === '..') || name.includes('\\') ||
          (!allowed.has(name) && canonical !== 'extension/license.txt' && !nativeModule.test(name) && !vendorFile(name)) || seen.has(canonical)) {
        throw new Error(`VSIX 包含非预期条目：${name}`);
      }
      if (((entry.externalFileAttributes >>> 28) === 10) || entry.uncompressedSize === 0 || (bytes += entry.uncompressedSize) > 64 * 1024 ** 2) {
        throw new Error(`VSIX 资源无效或超出大小预算：${name}`);
      }
      if (name === executable && !(entry.externalFileAttributes >>> 16 & 0o100)) throw new Error('内置 Python 缺少执行权限。');
      seen.add(canonical);
      const dest = path.join(directory, name);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(dest, { flags: 'wx', mode: name === executable ? 0o700 : 0o600 }));
    }
  } finally { zip.close(); }
  const hasPython = supported || [...seen].some(name => name.startsWith(python));
  for (const name of hasPython ? [...required, executable, ...runtimeFiles] : required) {
    if (!seen.has(name.toLowerCase())) throw new Error(`安装包缺少文件：${name}`);
  }
  if (hasPython) {
    const paths = await fs.readFile(path.join(directory, python, 'windows/python313._pth'), 'utf8');
    if (paths.replaceAll('\r\n', '\n') !== '..\\lib\\python313.zip\nDLLs\n.\n') throw new Error('Windows Python 搜索路径不正确。');
    for (const file of windowsFiles.filter(name => /\.(dll|exe|pyd)$/.test(name))) {
      const binary = await fs.readFile(path.join(directory, file));
      const offset = binary.readUInt32LE(60);
      if (binary.readUInt16LE() !== 0x5a4d || binary.readUInt32LE(offset) !== 0x4550 || binary.readUInt16LE(offset + 4) !== 0x8664) {
        throw new Error(`Windows x64 运行文件格式错误：${file}`);
      }
    }
  }
  return hasPython;
}

async function verifyPython(directory, standalone) {
  const runtime = path.join(directory, python);
  const windows = process.platform === 'win32';
  const guard = windows ? undefined : await fs.open(path.join(runtime, 'guard.so'), 'r');
  let bundle, wsgi;
  try {
    const binary = windows ? path.join(runtime, 'windows/python.exe') : path.join(directory, executable);
    const options = { cwd: directory, encoding: 'utf8', windowsHide: true, timeout: 15_000 };
    if (guard) {
      options.stdio = ['ignore', 'pipe', 'pipe', guard.fd];
      options.env = { LD_PRELOAD: '/proc/self/fd/3', LC_ALL: 'C.UTF-8', TMPDIR: directory, MALLOC_ARENA_MAX: '2' };
    }
    const memory = await standalone('./memory').requireMemory();
    options.env = { ...(options.env ?? process.env), APK_PREVIEW_MEMORY_BYTES: String(memory) };
    const run = (...args) => JSON.parse(execFileSync(binary, ['-I', '-S', '-B', '-u', '-X', 'utf8', ...args], options));
    const selfTest = run(path.join(runtime, windows ? 'windows/win_sandbox.py' : 'worker.py'), '--check');
    if (selfTest.type !== 'isolated' || !selfTest.python.startsWith('3.13.')) throw new Error('内置 Python 隔离自检失败。');
    const fixture = run(path.join(__dirname, 'python', 'fixture.py'));
    wsgi = { module: 'demo.catalog_backend', mode: 'wsgi', app: Buffer.from(fixture.wsgi, 'base64'), requirements: Buffer.alloc(0) };
    bundle = { module: 'sample.runtime', mode: 'http', app: Buffer.from(fixture.app, 'base64'), requirements: Buffer.from(fixture.requirements, 'base64') };
  } finally { await guard?.close(); }
  // Exercise both sides of the packaged bridge without contacting live data
  // sources. A second immediate GET must be queued, not reported as offline.
  const { RailBridge } = standalone('./rail-bridge');
  const network = standalone('./rail-network');
  const original = network.downloadRail;
  let requests = 0;
  network.downloadRail = async url => {
    if (url !== 'https://kyfw.12306.cn/otn/leftTicket/init') throw new Error('意外的测试地址。');
    requests++;
    return { status: 200, headers: [['content-type', 'text/plain']], body: Buffer.from('transport-ok') };
  };
  const service = new RailBridge({ ...bundle, timetable: true }, runtime, directory, false);
  try {
    const body = JSON.stringify({ origins: ['北京西'], destinations: ['拉萨'], vias: ['西宁'],
      max_transfers: 1, min_transfer: 20, max_transfer: 90, train_types: ['Z'], departure_start: '19:00' });
    const reply = await service.request({ method: 'POST', path: '/api/live/estimate', body, localUI: true });
    if (reply.status !== 200 || reply.body !== body || requests !== 2) throw new Error('VSIX 内置服务请求回归失败。');
    const refresh = await service.request({ method: 'POST', path: '/api/community/refresh', body: '{}', localUI: true });
    const saved = await service.request({ method: 'GET', path: '/api/stations?dataset=trip.json', body: '', localUI: false });
    if (refresh.body !== 'updated' || saved.body !== 'saved') throw new Error('刷新离线时刻表后读取规划结果失败。');
  } finally {
    network.downloadRail = original;
    await service.close();
  }
  const { ApiBridge } = standalone('./apk-service');
  const sample = new ApiBridge(wsgi, runtime, directory);
  try {
    const body = JSON.stringify({ message: '应用内回显' });
    for (const method of ['POST', 'PATCH']) {
      const response = await sample.request({ method, path: '/api/echo?sample=1', body });
      if (response.status !== 201 || response.body !== body) throw new Error('VSIX 包内 WSGI 服务验证失败。');
    }
  } finally { await sample.close(); }
  if (windows && (await fs.readdir(path.join(directory, '.apk_server'))).length) throw new Error('Windows 服务临时文件未回收。');
}

async function verify(file) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-preview-vsix-'));
  try {
    const hasPython = await unpack(file, directory);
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
    const runnable = supported || (hasPython && process.platform === 'win32' && process.arch === 'x64');
    if (runnable) await verifyPython(directory, standalone);
    console.log('VSIX 入口、页面、图标及运行依赖校验通过。' + (runnable ? '内置 Python 隔离和请求测试通过。' : ''));
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
module.exports = { verify, extensionModules, mediaFiles, runtimeDependencies };
if (require.main === module) verify(path.resolve(process.argv[2])).catch(error => { console.error(error); process.exitCode = 1; });
