// 启动耗时实测（只读，不碰注册表写入）
//   node tools/bench-boot.js      （需要能 spawn PowerShell，请在沙箱外运行）
//
// 验证「开机自启很慢」的根因：旧实现把最多 3 次 PowerShell 冷启动
// 压在了创建托盘/窗口之前（main.js 里的 await syncAutostartIfNeeded()）。

const path = require('path');
const { spawn } = require('child_process');
const { getAutostart, buildCommand } = require('../src/autostart');

const t = () => process.hrtime.bigint();
const ms = (a, b) => Number(b - a) / 1e6;

function spawnPS(script) {
  return new Promise((resolve) => {
    const s = t();
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    ps.on('close', () => resolve(ms(s, t())));
    ps.on('error', () => resolve(-1));
  });
}

(async () => {
  console.log('=== 自启命令（应与 start.bat 一致）===');
  const appDir = path.join(__dirname, '..');
  console.log('  ' + buildCommand(
    path.join(appDir, 'node_modules', 'electron', 'dist', 'electron.exe'),
    appDir, false, path.join(appDir, '.user-data')
  ));
  console.log('');

  console.log('=== 单次 PowerShell 冷启动成本 ===');
  const spawns = [];
  for (let i = 0; i < 3; i++) spawns.push(await spawnPS("Write-Output 'ok'"));
  spawns.forEach((v, i) => console.log(`  第 ${i + 1} 次: ${v.toFixed(0)} ms`));
  const avgSpawn = spawns.reduce((a, b) => a + b, 0) / spawns.length;
  console.log(`  平均: ${avgSpawn.toFixed(0)} ms`);

  console.log('\n=== 旧路径每次开机至少 1 次读 ===');
  const reads = [];
  for (let i = 0; i < 2; i++) {
    const s = t();
    await getAutostart();
    reads.push(ms(s, t()));
  }
  reads.forEach((v, i) => console.log(`  读 Run 项 第 ${i + 1} 次: ${v.toFixed(0)} ms`));
  const avgRead = reads.reduce((a, b) => a + b, 0) / reads.length;
  console.log(`  平均: ${avgRead.toFixed(0)} ms`);

  console.log('\n=== 结论 ===');
  console.log(`  旧路径：命令不一致时 = 读 + 写 + 回读 = 3 次 ≈ ${(avgRead * 3).toFixed(0)} ms`);
  console.log(`          命令一致时   = 读 = 1 次 ≈ ${avgRead.toFixed(0)} ms（仍然压在窗口之前）`);
  console.log('  V4-2 快速路径：config 命中 → 0 次 ≈ 0 ms');
  console.log(`  再加上 Electron 冷启动本身，开机自启的「慢」主要来自这几秒的串行等待。`);
})();
