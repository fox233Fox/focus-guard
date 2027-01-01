// V6：跨天 / 自动开块 / 远程会话 —— 纯逻辑无头测试
// 运行：node test/remote-day.js

const { Block } = require('../src/block');
const { Day } = require('../src/day');
const { dayKeyOf, dayBoundaryAt, shouldAutoBlock } = require('../src/clock');
const { parseRemoteState } = require('../src/session');
const { Store } = require('../src/store');

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

// ---------- 时间口径 ----------
console.log('\n[时间口径 clock]');
{
  const t1 = new Date(2026, 11, 27, 23, 59, 0).getTime();
  const t2 = new Date(2026, 11, 28, 0, 0, 1).getTime();
  ok('00:00 前是 27 号', dayKeyOf(t1, 0) === '2026-12-27', dayKeyOf(t1, 0));
  ok('00:00 后是 28 号', dayKeyOf(t2, 0) === '2026-12-28', dayKeyOf(t2, 0));
  ok('日切点 04:00：01:00 仍算前一天',
    dayKeyOf(new Date(2026, 11, 28, 1, 0, 0).getTime(), 4) === '2026-12-27');
  ok('日切点 04:00：05:00 算新一天',
    dayKeyOf(new Date(2026, 11, 28, 5, 0, 0).getTime(), 4) === '2026-12-28');
  const b = dayBoundaryAt(new Date(2026, 11, 28, 0, 30, 0).getTime(), 0);
  ok('00:30 的日切点是当天 00:00', new Date(b).getHours() === 0 && new Date(b).getDate() === 28);
  const b2 = dayBoundaryAt(new Date(2026, 11, 28, 1, 0, 0).getTime(), 4);
  ok('04:00 日切点下 01:00 的边界是前一天 04:00',
    new Date(b2).getDate() === 27 && new Date(b2).getHours() === 4);
}
{
  const wait = 100000;
  const base = { pending: true, waitSince: wait, hasBlock: false, onBreak: false };
  ok('等待中、之后有输入 → 开块',
    shouldAutoBlock({ ...base, now: 120000, idleMs: 5000 }) === true);
  ok('等待中、但最后输入在等待起点之前 → 不开块',
    shouldAutoBlock({ ...base, now: 120000, idleMs: 50000 }) === false);
  ok('没有等待 → 不开块',
    shouldAutoBlock({ ...base, pending: false, now: 120000, idleMs: 5000 }) === false);
  ok('已有块 → 不开块',
    shouldAutoBlock({ ...base, hasBlock: true, now: 120000, idleMs: 5000 }) === false);
  ok('休息中 → 不开块',
    shouldAutoBlock({ ...base, onBreak: true, now: 120000, idleMs: 5000 }) === false);
}

// ---------- 块层：远程 / 时间跳跃 ----------
console.log('\n[块层 Block：远程会话]');
const bcfg = {
  blockMinMs: 25000, blockMaxMs: 90000, awayBreakMs: 30000,
  urgeGraceMs: 1000, blockAfterMs: 5000, blockAfterReminds: 3,
  remindIntervalMs: 1000, blockStage2Ms: 1000,
  blockRepeatMs: 1000, switchWindowMs: 120000, switchThreshold: 8,
  switchCooldownMs: 180000, restStartMs: 25000, creditsCapMs: 25000,
};
{
  const b = new Block(bcfg, { now: 1000, intent: 't' });
  b.tick(2000, { state: 'focus' });
  ok('远程前专注 1 秒', b.focusMs === 1000, `focus=${b.focusMs}`);
  b.beginRemote(3000);
  b.endRemote(13000);
  ok('远程 10 秒不计专注', b.focusMs === 1000, `focus=${b.focusMs}`);
  ok('远程时长单独记录', b.remoteMs === 10000, `remote=${b.remoteMs}`);
  b.tick(14000, { state: 'focus' });
  ok('远程结束后重新计时', b.focusMs === 2000, `focus=${b.focusMs}`);
  ok('summary 带 remoteMs', b.summary(14000).remoteMs === 10000);
}
{
  const b = new Block(bcfg, { now: 1000 });
  b.tick(2000, { state: 'focus' });
  b.shiftTime(120000, 118000);
  b.tick(121000, { state: 'focus' });
  ok('时间跳跃不计专注', b.focusMs === 2000, `focus=${b.focusMs}`);
}
{
  const b = new Block(bcfg, { now: 1000 });
  b.tick(2000, { state: 'focus' });
  b.beginRemote(3000);
  b.shiftTime(103000, 100000);
  b.endRemote(104000);
  ok('时间跳跃不计入块内远程时长', b.remoteMs === 1000, `remote=${b.remoteMs}`);
}

// ---------- 日层：远程段 / 跨天结束 ----------
console.log('\n[日层 Day：远程段]');
{
  const d = new Day(bcfg);
  const t0 = 1000;
  d.start(t0);
  d.beginBlock(t0, 'x');
  let t = t0 + 1000;
  d.tick(t, { state: 'focus' });
  ok('Day 远程前专注', d.current.focusMs === 1000);
  d.beginRemote(t + 1000);
  d.pause(t + 1000, '远程会话');
  const seg = d.endRemote(t + 11000);
  ok('Day 远程段时长', seg && seg.durationMs === 10000, JSON.stringify(seg));
  ok('Day 远程不计专注', d.current.focusMs === 1000, `focus=${d.current.focusMs}`);
  ok('Day remoteMs 累计', d.remoteMs === 10000);
  const sum = d.getSummary(t + 12000);
  ok('Day summary 含 remoteSegments', sum.remoteSegments.length === 1 && sum.remoteMs === 10000);
  const acts = d.tick(t + 15000, { state: 'distract', site: 'x' });
  ok('暂停中 tick 不产生动作', acts.length === 0);
}
{
  const d = new Day(bcfg);
  d.start(1000);
  d.beginBlock(1000, 'z');
  d.tick(2000, { state: 'focus' });
  d.beginRemote(3000);
  d.shiftTime(103000, 100000);
  const seg = d.endRemote(104000);
  ok('Day 时间跳跃不计入远程段', seg && seg.durationMs === 1000,
     seg ? `duration=${seg.durationMs}` : 'null');
}
{
  const d = new Day(bcfg);
  d.start(1000);
  d.beginBlock(1000, 'y');
  d.tick(2000, { state: 'focus' });
  d.beginRemote(3000);
  const sum = d.end(8000, 'test');
  ok('day.end 时正在远程 → 远程段计入 summary', sum.remoteMs === 5000, `remote=${sum.remoteMs}`);
}

// ---------- 远程检测结果归一化 ----------
console.log('\n[远程会话检测 parseRemoteState]');
{
  ok('ok:false → null', parseRemoteState({ ok: false }) === null);
  ok('null → null', parseRemoteState(null) === null);
  const one = parseRemoteState({ ok: true, sessions: { id: 2, name: 'RDP-Tcp#0', state: 0 }, mySession: 1 });
  ok('单元素对象被归一化', Array.isArray(one.sessions) && one.sessions.length === 1);
  ok('Active RDP 会话 → remote', one.remote === true);
  const two = parseRemoteState({ ok: true, sessions: [
    { id: 1, name: 'Console', state: 0 },
    { id: 2, name: 'RDP-Tcp#1', state: 4 },
  ] });
  ok('断开中的 RDP 会话不算远程', two.remote === false);
  const three = parseRemoteState({ ok: true, sessions: [
    { id: 1, name: 'Console', state: 0 },
    { id: 2, name: 'RDP-Tcp#1', state: 0 },
  ] });
  ok('Active RDP 会话 → remote', three.remote === true);
  ok('sessions 字段归一化', three.sessions[1].name === 'RDP-Tcp#1');
}

// ---------- 历史保存 ----------
console.log('\n[历史保存 remote 字段]');
{
  const st = new Store(':memory:');
  const id = st.saveDay({
    startedAt: 1, endedAt: 2, durationMs: 1, focusMs: 1000, distractMs: 0, awayMs: 0,
    remoteMs: 5000,
    remoteSegments: [{ startAt: 1, endAt: 2, durationMs: 5000 }],
    blocks: [], episodes: [], log: [], endReason: '跨天自动收工',
  });
  const rec = st.getDay(id);
  ok('store 保存 remote_ms', rec.remote_ms === 5000, `remote_ms=${rec.remote_ms}`);
  ok('store 保存 remote_segments', Array.isArray(rec.remote_segments) && rec.remote_segments.length === 1);
  ok('store 不再写旧字段 spent_ms/credits_ms',
     rec.spent_ms === undefined && rec.credits_ms === undefined,
     JSON.stringify({ spent_ms: rec.spent_ms, credits_ms: rec.credits_ms }));
}

console.log(`\n${'='.repeat(40)}`);
console.log(`V6 远程/跨天测试：${pass} 通过, ${fail} 失败`);
console.log('='.repeat(40));
process.exit(fail > 0 ? 1 : 0);
