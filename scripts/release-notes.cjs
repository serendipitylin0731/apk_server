const fs = require('node:fs');
const { version } = require('../package.json');
const changelog = fs.readFileSync(require('node:path').join(__dirname, '../CHANGELOG.md'), 'utf8');
const escaped = version.replace(/\./g, '\\.');
const match = new RegExp(`^## \\[${escaped}\\][^\\n]*\\n([\\s\\S]*?)(?=^## \\[|$(?![\\s\\S]))`, 'm').exec(changelog);
if (!match) throw new Error(`CHANGELOG.md 缺少 ${version} 的发布记录。`);
process.stdout.write(match[1].trim() + '\n');
