const { execFileSync } = require('node:child_process');
const path = require('node:path');

// GitHub releases are built on Linux x64. Developers on other hosts can
// still compile and test the platform-independent preview.
const supported = process.platform === 'linux' && process.arch === 'x64';
if (require.main === module && supported) {
  execFileSync('python3', ['-I', '-B', '-S', path.join(__dirname, 'python', 'pack.py')], { stdio: 'inherit' });
}
module.exports = { supported };
