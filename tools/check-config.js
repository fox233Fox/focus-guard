#!/usr/bin/env node
// 配置自检：不修改真实配置，只在临时副本上跑一遍 loadConfig，看会迁移什么
//   node tools/check-config.js            # 自动找当前数据目录
//   node tools/check-config.js <path>     # 指定 config.json

const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig, DEFAULTS, CONFIG_VERSION } = require('../src/config');

const candidates = [
  process.argv[2],
  path.join(__dirname, '..', '.user-data', 'data', 'config.json'),
  path.join(process.env.APPDATA || '', 'focus-guard', 'data', 'config.json'),
].filter(Boolean);

const src = candidates.find((p) => { try { return fs.existsSync(p); } catch (e) { return false; } });
if (!src) {
  console.log('✗ 找不到 config.json，试过：');
  candidates.forEach((p) => console.log('   ' + p));
  process.exit(1);
}

console.log(`源文件：${src}`);
const before = JSON.parse(fs.readFileSync(src, 'utf8'));

// 在临时副本上跑，绝不碰真实文件
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-cfgcheck-'));
const tmp = path.join(dir, 'config.json');
fs.writeFileSync(tmp, JSON.stringify(before, null, 2), 'utf8');

const r = loadConfig(tmp);
const after = r.cfg;

console.log(`\n配置版本：${before.configVersion || '(无)'} → ${after.configVersion}`);
if (r.migrations.length) {
  console.log('\n本次启动会执行的迁移：');
  r.migrations.forEach((m) => console.log('  · ' + m));
} else {
  console.log('\n无需迁移');
}

console.log('\n强制力相关当前值：');
for (const k of ['blockAfterMs', 'blockAfterReminds', 'remindIntervalMs', 'blockRepeatMs', 'urgeGraceMs']) {
  const v = after[k];
  const d = DEFAULTS[k];
  const fmt = (x) => (typeof x === 'number' && /Ms$/.test(k) ? `${x}（${x / 1000} 秒）` : x);
  const mark = v === d ? '' : '   ← 与默认不同';
  console.log(`  ${k.padEnd(20)} ${fmt(v)}${mark}`);
}

if (r.customized.length) {
  console.log('\n用户自定义项：' + r.customized.join(', '));
} else {
  console.log('\n没有自定义项（全是默认值）');
}

fs.rmSync(dir, { recursive: true, force: true });
console.log('\n（以上全部在临时副本上进行，源文件未被修改）');
