const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { extensionModules, mediaFiles, runtimeDependencies, verify } = require('./verify-package.cjs');
const { supported } = require('./build-runtime.cjs');

const root = path.resolve(__dirname, '..');
const manifest = require('../package.json');
const directory = path.join(root, 'release');
const filename = `apk-preview-${manifest.version}.vsix`;
const target = path.join(directory, filename);

// The locked production packages expose CommonJS entrypoints. Copy their
// runtime subtree and license; omit alternate builds, source maps and tooling.
function vendor(name, from, destination) {
  const lookup = createRequire(path.join(from, 'package.json'));
  const pkgFile = lookup.resolve.paths(name).map(dir => path.join(dir, name, 'package.json')).find(file => fs.existsSync(file));
  if (!pkgFile) throw new Error(`找不到运行依赖：${name}`);
  const source = path.dirname(pkgFile);
  const entryDir = path.dirname(lookup.resolve(name));
  const subtree = path.relative(source, entryDir);
  if (subtree.startsWith('..') || path.isAbsolute(subtree)) throw new Error(`依赖入口不属于当前包：${name}`);
  fs.mkdirSync(destination, { recursive: true });
  fs.cpSync(entryDir, path.join(destination, subtree), {
    recursive: true,
    filter(file) {
      if (file === entryDir) return true;
      const base = path.basename(file);
      if (/^(?:node_modules|tests?|fixtures|examples|coverage|\.git)$/i.test(base)) return false;
      if (fs.statSync(file).isDirectory()) return true;
      return /\.(?:js|cjs|json)$/i.test(base) && !/(^test|\.test|\.spec)\.js$/.test(base);
    }
  });
  fs.copyFileSync(pkgFile, path.join(destination, 'package.json'));
  for (const license of fs.readdirSync(source).filter(file => /^(?:licen[cs]e|notice|copying)(?:$|[.-])/i.test(file))) {
    fs.copyFileSync(path.join(source, license), path.join(destination, license));
  }
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  for (const dependency of Object.keys(pkg.dependencies ?? {})) {
    vendor(dependency, source, path.join(destination, 'node_modules', dependency));
  }
}

async function main() {
  if (Object.keys(manifest.dependencies).sort().join() !== [...runtimeDependencies].sort().join()) {
    throw new Error('package.json 的运行依赖与轻量预览不匹配。');
  }
  fs.mkdirSync(directory, { recursive: true });
  const stage = fs.mkdtempSync(path.join(directory, '.staging-'));
  // The compiler has exited by this stage. Build a fresh allowlisted tree so
  // old dist files, APKs and SDK caches cannot become release assets.
  try {
    fs.mkdirSync(path.join(stage, 'dist'));
    fs.mkdirSync(path.join(stage, 'media'));
    const files = ['README.md', 'CHANGELOG.md', 'LICENSE', '.vscodeignore',
      ...mediaFiles, ...extensionModules.map(name => 'dist/' + name + '.js')];
    for (const file of files) fs.copyFileSync(path.join(root, file), path.join(stage, file));
    if (supported) fs.cpSync(path.join(root, 'dist/python'), path.join(stage, 'dist/python'), { recursive: true });
    for (const name of runtimeDependencies) vendor(name, root, path.join(stage, 'dist', 'node_modules', name));
    const published = { ...manifest };
    delete published.scripts;
    delete published.devDependencies;
    fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(published, null, 2) + '\n');
    const cli = require.resolve('@vscode/vsce/vsce');
    const result = spawnSync(process.execPath, [cli, 'package', '--no-dependencies', '--out', target], { cwd: stage, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('VSIX 打包失败。');
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  await verify(target);
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(target)) hash.update(chunk);
  const digest = hash.digest('hex');
  fs.writeFileSync(target + '.sha256', `${digest}  ${filename}\n`);
  console.log(`安装包：release/${filename}\nSHA-256：${digest}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
