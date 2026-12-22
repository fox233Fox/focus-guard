// 检测链路延迟实测（需要沙箱外运行：要 spawn PowerShell）
//   node tools/bench-detect.js
//
// 量三件事：
//   1. 常驻 PowerShell 单次往返（原来每次 Add-Type 编译，~1000ms）
//   2. 一次完整「检测 + 判定 + 日层 tick」的耗时
//   3. 从「切到分心站」到「发出 urge 动作」需要几个轮询周期

const { getForegroundWindow, getMode, stopWorker } = require('../src/foreground');
const { judge, applyIdle } = require('../src/judge');
const { Day } = require('../src/day');
const { DEFAULTS } = require('../src/config');

const cfg = Object.assign({}, DEFAULTS, { superviseOnBoot: true });
const POLL_MS = 400;

function avg(arr) {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
}

(async () => {
  // ---- 1. 检测往返 ----
  await getForegroundWindow();   // 预热（含 Add-Type 编译）
  const lat = [];
  for (let i = 0; i < 30; i++) {
    const t = Date.now();
    await getForegroundWindow();
    lat.push(Date.now() - t);
  }
  console.log(`[1] 检测往返  平均 ${avg(lat).toFixed(1)}ms  最大 ${Math.max(...lat)}ms  模式=${getMode()}`);

  // ---- 2. 完整一轮 ----
  const day = new Day(cfg);
  day.start(Date.now());
  const loop = [];
  const fakeTab = { url: 'https://www.bilibili.com/video/BV1', title: 'b', tabId: 1, windowId: 1 };
  for (let i = 0; i < 30; i++) {
    const t = Date.now();
    const fw = await getForegroundWindow();
    if (fw) {
      const j = applyIdle(judge(fw, fakeTab, cfg), fw.idleMs, cfg);
      day.tick(Date.now(), j);
    }
    loop.push(Date.now() - t);
  }
  console.log(`[2] 完整一轮  平均 ${avg(loop).toFixed(1)}ms  最大 ${Math.max(...loop)}ms`);

  // ---- 3. 检出延迟（模拟：从走神开始到发出 urge）----
  const day2 = new Day(Object.assign({}, cfg, { urgeGraceMs: cfg.urgeGraceMs }));
  const t0 = 1000000;
  day2.start(t0);
  let ticks = 0, urged = false;
  for (let i = 1; i <= 20; i++) {
    const acts = day2.tick(t0 + i * POLL_MS, { state: 'distract', site: 'bilibili.com', away: false });
    ticks++;
    if (acts.some((a) => a.type === 'urge')) { urged = true; break; }
  }
  console.log(`[3] 检出延迟  ${ticks} 个轮询周期 = ${ticks * POLL_MS}ms（轮询 ${POLL_MS}ms + 宽限 ${cfg.urgeGraceMs}ms）→ ${urged ? '会弹' : '没弹!'}`);

  const okAll = urged && avg(lat) < 100 && avg(loop) < 150;
  console.log(okAll ? '\n✓ 链路达标' : '\n✗ 链路不达标');
  stopWorker();
  process.exit(okAll ? 0 : 1);
})();
