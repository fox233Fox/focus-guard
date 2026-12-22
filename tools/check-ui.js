// 临时：抽取 ui/*.html 里的内联 <script> 做语法检查（避免 PowerShell 编码干扰）
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const dir = path.join(__dirname, '..', 'src', 'ui');
let bad = 0;
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.html'))) {
  const html = fs.readFileSync(path.join(dir, f), 'utf8');
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  if (!m) { console.log(`  -  ${f}（无内联脚本）`); continue; }
  try {
    new vm.Script(m[1], { filename: f });
    console.log(`  ✓ ${f}`);
  } catch (e) {
    bad++;
    console.log(`  ✗ ${f}: ${e.message}`);
  }
}
console.log(bad ? `\n${bad} 个文件有语法错误` : '\n全部通过');
process.exit(bad ? 1 : 0);
