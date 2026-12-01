const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createHash } = require('node:crypto');

async function verify(file) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-preview-vsix-'));
  try {
    await require('../dist/zip').extractZip(file, directory);
    const base = path.join(directory, 'extension');
    for (const filename of ['dist/extension.js', 'dist/software-boot.js', 'dist/linux-guard.js', 'dist/wsl-memory.js', 'native/linux-x64/libapk-preview-nodump.so', 'native/linux-x64/no-crash-dump.c', 'media/preview.js', 'media/preview.css', 'native/android/emulator-display.proto', 'package.json', 'readme.md', 'changelog.md', 'docs/linux-startup.md']) {
      const stat = await fs.stat(path.join(base, filename));
      if (!stat.size) throw new Error(`安装包包含空文件：${filename}`);
    }
    const apks = (await fs.readdir(base, { recursive: true })).filter(name => name.toLowerCase().endsWith('.apk'));
    if (apks.length !== 1 || path.normalize(apks[0]) !== path.join('native', 'android', 'keyboard.apk')) throw new Error('VSIX 只能包含插件自带的键盘 APK。');
    const packaged = JSON.parse(await fs.readFile(path.join(base, 'package.json'), 'utf8'));
    if (packaged.version !== require('../package.json').version) throw new Error('安装包版本与源代码版本不一致。');
    if (packaged.icon !== 'media/icon.png') throw new Error('扩展清单缺少插件图标。');
    const icon = await fs.readFile(path.join(base, packaged.icon));
    if (icon.length < 33 || !icon.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) || icon.toString('ascii', 12, 16) !== 'IHDR') throw new Error('插件图标不是有效的 PNG。');
    if (icon.readUInt32BE(16) < 128 || icon.readUInt32BE(16) !== icon.readUInt32BE(20)) throw new Error('插件图标必须为至少 128 像素的正方形。');
    const entry = path.join(base, 'dist', 'extension.js');
    const standalone = createRequire(entry);
    for (const name of ['yauzl', '@xmldom/xmldom', '@grpc/grpc-js', '@grpc/proto-loader']) {
      const resolved = standalone.resolve(name);
      if (!resolved.startsWith(directory + path.sep)) throw new Error(`安装包缺少独立的运行依赖：${name}`);
      standalone(name);
    }
    for (const name of ['./cache', './provision', './android']) standalone(name);
    const { DOMParser } = standalone('@xmldom/xmldom');
    const manifest = new DOMParser().parseFromString(await fs.readFile(path.join(directory, 'extension.vsixmanifest'), 'utf8'), 'application/xml');
    const iconPath = `extension/${packaged.icon}`;
    if (manifest.getElementsByTagName('Icon')[0]?.textContent !== iconPath || !Array.from(manifest.getElementsByTagName('Asset')).some(asset => asset.getAttribute('Type') === 'Microsoft.VisualStudio.Services.Icons.Default' && asset.getAttribute('Path') === iconPath)) throw new Error('VSIX 未声明插件显示图标。');
    const guard = standalone('./linux-guard');
    const library = await fs.readFile(path.join(base, 'native/linux-x64/libapk-preview-nodump.so'));
    if (createHash('sha256').update(library).digest('hex') !== guard.linuxGuardSha256) throw new Error('Linux 运行保护文件校验失败。');
    const keyboard = await fs.readFile(path.join(base, 'native/android/keyboard.apk'));
    if (createHash('sha256').update(keyboard).digest('hex') !== standalone('./keyboard').keyboardSha256) throw new Error('Android 输入组件校验失败。');
    console.log('VSIX 校验通过：插件图标、入口、页面资源、发布文档及独立运行依赖齐全。');
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
module.exports = { verify };
if (require.main === module) verify(path.resolve(process.argv[2])).catch(error => { console.error(error); process.exitCode = 1; });
