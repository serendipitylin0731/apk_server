const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const root = path.resolve(__dirname, '..');
const { version } = require('../package.json');
const directory = path.join(root, 'release');
fs.mkdirSync(directory, { recursive: true });
const filename = `apk-preview-${version}.vsix`;
const target = path.join(directory, filename);
// Ship the exact runtime modules with the compiled extension. This keeps the
// VSIX self contained and avoids relying on a subprocess `npm list` at pack time.
const vendored = path.join(root, 'dist', 'node_modules');
fs.rmSync(vendored, { recursive: true, force: true });
function vendor(name, from, destination, ancestors = new Set()) {
  const lookup = require('node:module').createRequire(path.join(from, 'package.json'));
  const manifest = lookup.resolve.paths(name).map(dir => path.join(dir, name, 'package.json')).find(file => fs.existsSync(file));
  if (!manifest) throw new Error(`找不到运行依赖：${name}`);
  const source = path.dirname(manifest);
  if (ancestors.has(source)) return;
  const next = new Set(ancestors).add(source);
  fs.cpSync(source, destination, { recursive: true, filter: file => !path.relative(source, file).split(path.sep).includes('node_modules') });
  const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  for (const dependency of Object.keys(pkg.dependencies ?? {})) vendor(dependency, source, path.join(destination, 'node_modules', dependency), next);
}
for (const name of Object.keys(require('../package.json').dependencies)) vendor(name, root, path.join(vendored, name));
// Explicitly list the CLI; no shell and no global VSCE installation required.
const cli = require.resolve('@vscode/vsce/vsce');
const result = spawnSync(process.execPath, [cli, 'package', '--no-dependencies', '--out', target], { cwd: root, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
const digest = createHash('sha256').update(fs.readFileSync(target)).digest('hex');
require('./verify-package.cjs').verify(target).then(() => {
  fs.writeFileSync(target + '.sha256', `${digest}  ${filename}\n`);
  console.log(`安装包：release/${filename}\nSHA-256：${digest}`);
}).catch(error => { console.error(error); process.exitCode = 1; });
