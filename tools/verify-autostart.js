#!/usr/bin/env node
// 开机自启往返验证（需要在沙箱外运行，因为要写注册表）
//   node tools/verify-autostart.js
// 写入 → 回读比对 → 删除 → 确认已删，全程用测试值，不碰真实的 FocusGuard 项。

const { getAutostart, setAutostart, buildCommand, syncAutostart, VALUE_NAME } = require('../src/autostart');

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

(async () => {
  console.log('[1] 读取当前状态');
  const before = await getAutostart();
  console.log(`    当前 ${VALUE_NAME} = ${before === null ? '(不存在)' : JSON.stringify(before)}`);

  console.log('\n[2] 写入含空格的带引号命令');
  const cmd = buildCommand('C:\\Program Files\\Electron\\electron.exe', 'D:\\my app dir', false, 'D:\\my app dir\\.user-data');
  console.log(`    目标命令 = ${cmd}`);
  ok('buildCommand 给 exe 和应用目录都加引号',
     cmd.startsWith('"C:\\Program Files\\Electron\\electron.exe" "D:\\my app dir"'), cmd);
  ok('buildCommand 带 Chromium 开关', cmd.includes('--no-sandbox') && cmd.includes('--disable-gpu'), cmd);
  ok('buildCommand 带 user-data-dir', cmd.includes('--user-data-dir=D:\\my app dir\\.user-data'), cmd);

  const w1 = await setAutostart(cmd);
  ok('setAutostart 返回 true', w1 === true);

  const back = await getAutostart();
  ok('回读与写入完全一致（引号没被吞）', back === cmd, `回读=${JSON.stringify(back)}`);

  console.log('\n[3] syncAutostart 幂等');
  const s1 = await syncAutostart(cmd, true);
  ok('命令已一致时不重复写', s1.changed === false, JSON.stringify(s1));

  const cmd2 = buildCommand('C:\\Other\\electron.exe', 'D:\\other', false, 'D:\\other\\.user-data');
  const s2 = await syncAutostart(cmd2, true);
  ok('命令变化时更新并回读确认', s2.changed === true && s2.now === cmd2, JSON.stringify(s2));

  console.log('\n[4] 清除');
  const d1 = await setAutostart('');
  ok('setAutostart("") 返回 true', d1 === true);
  const after = await getAutostart();
  ok('删除后读取为 null', after === null, JSON.stringify(after));

  console.log('\n[5] 恢复原状');
  if (before) {
    const restored = await setAutostart(before);
    ok('已恢复测试前的值', restored === true);
  } else {
    ok('测试前本就没有该项，无需恢复', true);
  }

  console.log(`\n${'='.repeat(46)}`);
  console.log(`自启验证：${pass} 通过, ${fail} 失败`);
  console.log('='.repeat(46));
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
