#!/usr/bin/env node
// 扩展连接自检：程序运行时跑，直接告诉你「扩展有没有把网页报上来」
//   node tools/check-ext.js
//
// 判定需要浏览器扩展上报当前标签页 URL。扩展没连上时程序识别不到任何网页，
// 主界面会显示红色横幅、托盘带 ⚠ —— 这个脚本用来快速确认。

const PORTS = Array.from({ length: 10 }, (_, i) => 17651 + i);

async function probe(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/ping`, { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return null;
    const j = await res.json();
    if (j && j.name === 'focus-guard') return { port, j };
  } catch (e) { /* 端口没人听 */ }
  return null;
}

(async () => {
  let hit = null;
  for (const p of PORTS) {
    hit = await probe(p);
    if (hit) break;
  }

  if (!hit) {
    console.log('✗ 没找到 Focus Guard（17651~17660 都没响应）');
    console.log('  → 程序没在运行？先双击 start.bat');
    process.exit(1);
  }

  const { port, j } = hit;
  console.log(`✓ 找到程序：http://127.0.0.1:${port}`);
  console.log(`  监督中：${j.supervising ? '是' : '否'}    休息中：${j.onBreak ? '是' : '否'}`);

  if (!j.lastReportAt) {
    console.log('');
    console.log('✗ 扩展从未上报过任何标签页');
    console.log('  → 判定现在处于 unknown 状态：不判走神，但也监督不了任何网页');
    console.log('  → 修法：edge://extensions 确认「Focus Guard Connector」已启用，并点一次「刷新」');
    process.exit(2);
  }

  const ago = Math.round((Date.now() - j.lastReportAt) / 1000);
  console.log(`  扩展最后上报：${ago} 秒前`);
  console.log(`  当前标签页：${j.lastUrl || '(无 url)'}`);

  if (ago > 180) {
    console.log('');
    console.log(`⚠ 已经 ${ago} 秒没收到上报，扩展可能已休眠或断开`);
    console.log('  → 切一次浏览器标签页，再跑一遍本脚本');
    process.exit(3);
  }
  if (j.extNoTab) {
    console.log('');
    console.log('⚠ 正在浏览器里但拿不到标签页信息（扩展上报里没有 url）');
    console.log('  → 确认扩展的 tabs 权限没被撤销，刷新一次扩展');
    process.exit(3);
  }

  console.log('');
  console.log('✓ 扩展工作正常');
})();
