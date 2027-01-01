// 引擎无头测试 —— 验证判定 / 日层 / 块层 / 休息额度 / 摩擦 / 配置迁移 / 频繁切换
// 不依赖 Electron GUI：全部是纯逻辑，注入时间戳。
// 运行：node test/engine.js

const { judge } = require('../src/judge');

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

// ---------- judge 测试 ----------
console.log('\n[判定 judge]');

let r = judge({ process: 'windowsterminal' }, null);
ok('非浏览器→放行', r.state === 'focus', JSON.stringify(r));

r = judge({ process: 'weixin' }, null);
ok('微信→放行', r.state === 'focus');

r = judge({ process: 'msedge' }, { url: 'https://www.bilibili.com/video/BV1' });
ok('Edge+B站→走神', r.state === 'distract' && r.site === 'bilibili.com', JSON.stringify(r));

r = judge({ process: 'msedge' }, { url: 'https://www.zhihu.com/question/1' });
ok('Edge+知乎→走神', r.state === 'distract' && r.site === 'zhihu.com');

r = judge({ process: 'msedge' }, { url: 'https://stackoverflow.com/q/1' });
ok('Edge+非白名单站→走神(白名单默认拒绝)', r.state === 'distract', JSON.stringify(r));

r = judge({ process: 'msedge' }, { url: 'https://github.com/some/repo' });
ok('Edge+陌生站(未列入清单)→走神(白名单)', r.state === 'distract', JSON.stringify(r));

r = judge({ process: 'msedge' }, { url: 'edge://extensions' });
ok('Edge+内部页→专注', r.state === 'focus');

r = judge({ process: 'msedge' }, { url: 'https://www.bing.com/?form=HN0002&mkt=zh-CN' });
ok('Edge+新标签页→专注', r.state === 'focus', JSON.stringify(r));

r = judge({ process: 'msedge' }, null);
// V4-5：拿不到标签页 → 第三态 unknown（旧实现判成走神，扩展一断就全站误伤）
ok('Edge+无标签页信息→unknown(不再误判走神)', r.state === 'unknown', JSON.stringify(r));
ok('unknown 带 reason=noTab', r.reason === 'noTab', JSON.stringify(r));

// 白名单：目标站放行、其它拒绝
{
  const cfgW = { distractSites: ['bilibili.com'], targetSites: ['github.com'] };
  r = judge({ process: 'msedge' }, { url: 'https://github.com/x' }, cfgW);
  ok('Edge+目标站(白名单)→专注', r.state === 'focus', JSON.stringify(r));
  r = judge({ process: 'msedge' }, { url: 'https://unknown-site.com/y' }, cfgW);
  ok('Edge+非白名单站→走神', r.state === 'distract');
}
{
  const cfgW = { distractSites: ['bilibili.com'], targetSites: ['example.com', 'docs.example.com'] };
  r = judge({ process: 'msedge' }, { url: 'https://example.com/a' }, cfgW);
  ok('白名单精确域名命中', r.state === 'focus', JSON.stringify(r));
  r = judge({ process: 'msedge' }, { url: 'https://sub.example.com/a' }, cfgW);
  ok('白名单子域名命中', r.state === 'focus', JSON.stringify(r));
  r = judge({ process: 'msedge' }, { url: 'https://notexample.com/a' }, cfgW);
  ok('notexample.com 不误命中 example.com', r.state === 'distract', JSON.stringify(r));
  r = judge({ process: 'msedge' }, { url: 'https://example.com.evil.com/a' }, cfgW);
  ok('example.com.evil.com 不误命中', r.state === 'distract', JSON.stringify(r));
  r = judge({ process: 'msedge' }, { url: 'https://a.docs.example.com/x' }, { distractSites: [], targetSites: ['docs.example.com'] });
  ok('docs.example.com 命中其子域', r.state === 'focus', JSON.stringify(r));
  r = judge({ process: 'msedge' }, { url: 'https://example.com/x' }, { distractSites: [], targetSites: ['docs.example.com'] });
  ok('docs.example.com 不命中父域 example.com', r.state === 'distract', JSON.stringify(r));
  r = judge({ process: 'msedge' }, { url: 'https://notbilibili.com/x' }, { distractSites: ['bilibili.com'], targetSites: [] });
  ok('分心站标注也按域名后缀匹配', r.state === 'distract' && r.site === '(未在白名单)', JSON.stringify(r));
}

// ---------- v2：休息函数（V2-19） ----------
console.log('\n[休息函数 breakfn]');
const { breakMinutes, breakMs } = require('../src/breakfn');
{
  ok('25分钟块→5分钟休息(番茄锚点)', Math.round(breakMinutes(25)) === 5, `实际=${breakMinutes(25)}`);
  ok('45分钟块→10分钟休息(基线锚点)', Math.round(breakMinutes(45)) === 10, `实际=${breakMinutes(45)}`);
  ok('90分钟块→25分钟休息(上界锚点)', Math.round(breakMinutes(90)) === 25, `实际=${breakMinutes(90)}`);
  ok('休息分钟数随块长单调递增',
     breakMinutes(30) < breakMinutes(45) && breakMinutes(45) < breakMinutes(60) && breakMinutes(60) < breakMinutes(90));
  ok('超线性：45→90 增量 > 25→45 增量',
     (breakMinutes(90) - breakMinutes(45)) > (breakMinutes(45) - breakMinutes(25)));
  ok('短块夹紧到下限4分钟', Math.round(breakMinutes(0)) === 4, `实际=${breakMinutes(0)}`);
  ok('超长块夹紧到上限25分钟', Math.round(breakMinutes(300)) === 25);
  ok('breakMs 取整到分钟', breakMs(45 * 60000) === 10 * 60000, `实际=${breakMs(45 * 60000)}`);
}

// ---------- v2：块层（V2-7/V2-8/V2-20/V2-18） ----------
console.log('\n[块层 Block]');
const { Block } = require('../src/block');
const bcfg = {
  blockMinMs: 25 * 60000, blockMaxMs: 90 * 60000,
  urgeGraceMs: 2000, remindIntervalMs: 4000,
  blockAfterReminds: 5, blockAfterMs: 60000,
  blockStage2Ms: 10000,
  awayBreakMs: 300000,
};
{
  const b = new Block();
  ok('独立构造 Block 也有默认额度上限', b.cfg.creditsCapMs === 25 * 60000, String(b.cfg.creditsCapMs));
}

// 宽限 2 秒 + 只弹一次
{
  // 回归：进入走神瞬间不能立刻发提醒（首条提醒要等 remindIntervalMs）
  const b0 = new Block(bcfg, { now: 1000 });
  const a0 = b0.tick(2000, { state: 'distract', site: 'bilibili.com' });
  ok('进入走神不立刻发提醒', !a0.some(a => a.type === 'remind'), JSON.stringify(a0));

  const b = new Block(bcfg, { now: 1000, intent: '写文档' });
  let acts = b.tick(2000, { state: 'distract', site: 'bilibili.com' });
  ok('走神首秒不弹(宽限2秒)', !acts.some(a => a.type === 'urge'), JSON.stringify(acts));
  acts = b.tick(3000, { state: 'distract', site: 'bilibili.com' });
  ok('走神1秒仍不弹', !acts.some(a => a.type === 'urge'), JSON.stringify(acts));
  acts = b.tick(4000, { state: 'distract', site: 'bilibili.com' });
  const u = acts.find(a => a.type === 'urge');
  ok('走神满2秒弹进入摩擦卡', !!u, JSON.stringify(acts));
  ok('摩擦卡带任务声明', u && u.intent === '写文档');
  const rest = [];
  for (let i = 5; i <= 9; i++) rest.push(...b.tick(i * 1000, { state: 'distract', site: 'bilibili.com' }));
  ok('一次走神只弹一次摩擦卡', rest.filter(a => a.type === 'urge').length === 0,
     JSON.stringify(rest.map(a => a.type)));
}

// 最小 / 最大时长
{
  const b = new Block(bcfg, { now: 0 });
  let t = 0;
  for (let i = 0; i < 600; i++) { t += 1000; b.tick(t, { state: 'focus' }); }
  const s = b.settle(t, 'manual');
  ok('10分钟块不满足最小时长(25分钟)', s.minOk === false, `focusMs=${s.focusMs}`);
  ok('不足最小仍记录专注时长', s.focusMs >= 600000, `实际=${s.focusMs}`);
}
{
  const b = new Block(bcfg, { now: 0 });
  let t = 0, settled = null;
  for (let i = 0; i < 5400; i++) {
    t += 1000;
    const st = b.tick(t, { state: 'focus' }).find(a => a.type === 'settle');
    if (st) { settled = st.summary; break; }
  }
  ok('90分钟到点自动结算(reason=max)', !!settled && settled.reason === 'max', settled ? settled.reason : 'none');
  ok('到点结算时专注≈90分钟', settled && settled.focusMs >= 89 * 60000, settled ? settled.focusMs : 0);
}

// 离开 PC（V2-18）
{
  const b = new Block(bcfg, { now: 0 });
  let t = 0;
  for (let i = 0; i < 60; i++) { t += 1000; b.tick(t, { state: 'focus' }); }
  const before = b.focusMs;
  let acts = b.tick(t += 1000, { state: 'focus', away: true });
  ok('判定离开PC', acts.some(a => a.type === 'away'));
  for (let i = 0; i < 30; i++) { t += 1000; b.tick(t, { state: 'focus', away: true }); }
  ok('离开期间专注时长不增长', b.focusMs === before, `before=${before} now=${b.focusMs}`);
  acts = b.tick(t += 1000, { state: 'focus' });
  ok('回到PC', acts.some(a => a.type === 'back'));
}
{
  const b = new Block(Object.assign({}, bcfg, { awayBreakMs: 60000 }), { now: 0 });
  let t = 0, settled = null;
  for (let i = 0; i < 200; i++) {
    t += 1000;
    const st = b.tick(t, { state: 'focus', away: true }).find(a => a.type === 'settle');
    if (st) { settled = st.summary; break; }
  }
  ok('离开超过阈值→块中断结算', !!settled && settled.reason === 'awayBreak', settled ? settled.reason : 'none');
}

// 赚休息额度
{
  const b = new Block(bcfg, { now: 0 });
  let t = 0;
  for (let i = 0; i < 2700; i++) { t += 1000; b.tick(t, { state: 'focus' }); }
  const s = b.settle(t, 'manual');
  ok('45分钟块赚10分钟休息', s.earnedBreakMs === 10 * 60000, `实际=${s.earnedBreakMs}`);
}

// ---------- v2：日层（V2-7/V2-9） ----------
console.log('\n[日层 Day]');
const { Day } = require('../src/day');
const dcfg = {
  blockMinMs: 25 * 60000, blockMaxMs: 90 * 60000, restStartMs: 25 * 60000,
  creditsCapMs: 25 * 60000, breakMinMs: 60000,
  urgeGraceMs: 500, silenceMs: 15 * 60000,
  remindIntervalMs: 4000, blockAfterReminds: 5, blockAfterMs: 60000,
  blockRepeatMs: 10000,
};

/** 专注 N 分钟 */
function focusFor(d, t, minutes) {
  for (let i = 0; i < minutes * 60; i++) { t += 1000; d.tick(t, { state: 'focus' }); }
  return t;
}
/** 停在分心站 N 秒，返回 {t, acts} */
function distractFor(d, t, seconds, site) {
  const acts = [];
  for (let i = 0; i < seconds; i++) {
    t += 1000;
    acts.push(...d.tick(t, { state: 'distract', site: site || 'bilibili.com' }));
  }
  return { t, acts };
}

{
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  ok('启动即进入监督(常开)', d.getStatus(t).supervising === true);
  const r = d.beginBlock(t, '写决策文档');
  ok('块开始带任务声明', r.ok === true && r.block.intent === '写决策文档');
  ok('不能同时开两个块', d.beginBlock(t, 'x').ok === false);
  ok('新块额度为 0', d.getStatus(t).creditLeftMs === 0);

  // V3-2：不到 restStartMs（25 分钟）额度恒为 0
  t = focusFor(d, t, 10);
  ok('专注 10 分钟额度仍为 0（不到 25 分钟不发额度）', d.current.creditTotalMs() === 0,
     `focusMs=${d.current.focusMs} credit=${d.current.creditTotalMs()}`);

  // 到 25 分钟开始有额度
  t = focusFor(d, t, 15);
  ok('专注 25 分钟开始有额度', d.current.creditTotalMs() > 0, `credit=${d.current.creditTotalMs()}`);

  // 45 分钟 → 10 分钟额度
  t = focusFor(d, t, 20);
  ok('专注 45 分钟额度≈10 分钟', Math.abs(d.current.creditTotalMs() - 10 * 60000) < 60000,
     `credit=${d.current.creditTotalMs()}`);

  // V3-4：可结算（已过最小时长）
  ok('过最小时长后可结算', d.canSettle() === true);
  const s = d.settleBlock(t, 'manual');
  ok('结算后 current 清空', d.current === null);
  ok('块小结带额度字段', s.creditTotalMs === 10 * 60000 || Math.abs(s.creditTotalMs - 10 * 60000) < 60000,
     `credit=${s.creditTotalMs}`);

  // V3-1：额度随块结束释放，日层不再持有账本
  ok('块结束后日层额度归零（不继承）', d.getStatus(t).creditLeftMs === 0);
  const r2 = d.beginBlock(t, '第二块');
  ok('新块从 0 开始攒', r2.ok && d.getStatus(t).creditLeftMs === 0);
}

{
  // V3-8：最小时长与额度起征点对齐 —— 到 25 分钟「可以结算」和「有额度」同时成立
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '对齐测试');
  t = focusFor(d, t, 24);
  ok('24 分钟：既不能结算也没额度',
     d.canSettle() === false && d.current.creditTotalMs() === 0,
     `canSettle=${d.canSettle()} credit=${d.current.creditTotalMs()}`);
  t = focusFor(d, t, 1);
 ok('25 分钟：能结算了，也有额度了（没有空窗）',
    d.canSettle() === true && d.current.creditTotalMs() > 0,
    `canSettle=${d.canSettle()} credit=${d.current.creditTotalMs()}`);
}

{
  // V3-10：走神满 8 秒就强制收走（用户要求「十秒内直接退出当前页面」）
  const fast = Object.assign({}, dcfg, { blockAfterMs: 8000, blockAfterReminds: 3, urgeGraceMs: 500 });
  const d = new Day(fast);
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '写文档');
  const acts = [];
  for (let i = 0; i < 15; i++) {
    t += 1000;
    acts.push(...d.tick(t, { state: 'distract', site: 'bilibili.com' }));
  }
  const firstBlock = acts.findIndex((a) => a.type === 'block' && a.stage === 1);
  const secAtBlock = firstBlock >= 0 ? firstBlock + 1 : -1;
  ok('V3-10 走神 8 秒内触发阻止', secAtBlock > 0 && secAtBlock <= 10, `第 ${secAtBlock} 秒`);
}

{
 // V3-4：不到最小时长不能正常结束
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '写文档');
  t = focusFor(d, t, 5);
  ok('不到最小时长拒绝结算', d.settleBlock(t, 'manual') === null);
  ok('current 仍在', !!d.current);
  const info = d.settleBlockInfo(t);
  ok('告诉上层还差多少', info && info.canSettle === false && info.remainMs > 0, JSON.stringify(info));
  const forced = d.settleBlock(t, 'discarded', true);
  ok('走完摩擦后强制结算', !!forced && forced.reason === 'discarded');
  ok('作废块 minOk=false', forced.minOk === false);
}

{
  // V3-2：有额度时分心被静默吸收，不提醒
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '写文档');
  t = focusFor(d, t, 45);
  const before = d.current.creditLeftMs();
  const r = distractFor(d, t, 30, 'bilibili.com');
  t = r.t;
  ok('有额度时进入休息吸收', r.acts.some(a => a.type === 'restStart'), r.acts.map(a => a.type).join(','));
  ok('有额度期间完全不提醒', !r.acts.some(a => a.type === 'remind' || a.type === 'urge'));
  ok('额度被消耗', d.current.creditLeftMs() < before, `before=${before} after=${d.current.creditLeftMs()}`);
  ok('吸收期间不判定为走神计时', d.current.distractStart === 0 || d.current.distractMs > 0);
  const st = d.getStatus(t);
  ok('被动吸收时状态标出额度休息中',
     st.block && st.block.passiveRest === true && st.block.isDistracting === false,
     JSON.stringify(st.block));
}

{
  // V3-2：额度耗尽 → 恢复升级阶梯
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '写文档');
  t = focusFor(d, t, 45);
  const creditSec = Math.round(d.current.creditLeftMs() / 1000);
  let r = distractFor(d, t, creditSec, 'bilibili.com');
  t = r.t;
  ok('额度耗尽发出 restEnd', r.acts.some(a => a.type === 'restEnd'), r.acts.map(a => a.type).join(','));
  r = distractFor(d, t, 20, 'bilibili.com');
  t = r.t;
  ok('额度耗尽后开始提醒', r.acts.some(a => a.type === 'remind' || a.type === 'urge'),
     r.acts.map(a => a.type).join(','));
}

{
  // V3-3：休息中回到工作 → 问是否继续工作
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '写文档');
  t = focusFor(d, t, 45);
  const r = distractFor(d, t, 20, 'bilibili.com');
  t = r.t;
  const acts = [];
  for (let i = 0; i < 3; i++) { t += 1000; acts.push(...d.tick(t, { state: 'focus' })); }
  ok('回到工作触发 restPrompt', acts.some(a => a.type === 'restPrompt'), acts.map(a => a.type).join(','));
  const p = acts.find(a => a.type === 'restPrompt');
  ok('restPrompt 带剩余额度', p && typeof p.creditLeftMs === 'number' && p.creditLeftMs > 0);
}

{
  // V3-5：显式休息按墙钟消耗，不判定
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '写文档');
  t = focusFor(d, t, 45);
  const sr = d.startRest(t);
  ok('有额度可进入休息', sr.ok === true, JSON.stringify(sr));
  const before = d.current.creditLeftMs();
  const acts = [];
  for (let i = 0; i < 30; i++) {
    t += 1000;
    acts.push(...d.tick(t, { state: 'distract', site: 'bilibili.com' }));
  }
  ok('显式休息期间不判定', acts.length === 0, acts.map(a => a.type).join(','));
  ok('显式休息按墙钟消耗额度', d.current.creditLeftMs() < before);
}

{
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  const sr = d.startRest(t);
  ok('没块不能休息', sr.ok === false && sr.reason === 'noBlock', JSON.stringify(sr));
}

{
  // 无块走神 → 提示先声明块（启动段 V2-17）
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  let acts = d.tick(t += 1000, { state: 'distract', site: 'bilibili.com' });
  ok('无块走神首秒不弹', !acts.some(a => a.type === 'urge'));
  acts = d.tick(t += 2000, { state: 'distract', site: 'bilibili.com' });
  const u = acts.find(a => a.type === 'urge');
  ok('无块走神→提示先声明块', !!u && u.needIntent === true, JSON.stringify(acts));
}

{
  // 静默（V2-21）
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.silence(t, 60000, '开会');
  let acts = d.tick(t += 1000, { state: 'distract', site: 'bilibili.com' });
  ok('静默期间不判定', acts.length === 0, JSON.stringify(acts));
  t += 60000;
  acts = d.tick(t, { state: 'focus' });
  ok('静默到点结束', acts.some(a => a.type === 'silenceEnd'), JSON.stringify(acts.map(a => a.type)));
}
{
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '静默计时');
  d.tick(t += 1000, { state: 'focus' });
  const before = d.current.focusMs;
  d.silence(t, 60000, '开会');
  d.tick(t += 1000, { state: 'distract', site: 'bilibili.com' });
  t += 60000;
  d.tick(t, { state: 'focus' });
  ok('静默期间不计入专注', d.current.focusMs === before, `before=${before} now=${d.current.focusMs}`);
}
{
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '暂停计时');
  d.tick(t += 1000, { state: 'focus' });
  const before = d.current.focusMs;
  d.pause(t + 5000, '远程会话');
  d.resume(t + 15000);
  d.tick(t + 16000, { state: 'focus' });
  ok('暂停/恢复间隔不计入专注', d.current.focusMs === before + 1000,
     `before=${before} now=${d.current.focusMs}`);
}
{
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '检测失败计时');
  d.tick(t += 1000, { state: 'focus' });
  const before = d.current.focusMs;
  d.skipTo(t + 10000);
  d.tick(t + 11000, { state: 'focus' });
  ok('检测失败空档不计入专注', d.current.focusMs === before + 1000,
     `before=${before} now=${d.current.focusMs}`);
}
{
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '第一块');
  for (let i = 0; i < 300; i++) { t += 1000; d.tick(t, { state: 'focus' }); }
  d.end(t, '收工');
  const startedAt = d.startedAt;
  const blockCount = d.blocks.length;
  const resumeAt = t + 600000;
  d.resume(resumeAt);
  ok('收工后重新开始沿用同一日对象', d.startedAt === startedAt && d.blocks.length === blockCount);
  ok('重新开始后清掉旧 endedAt/endReason', d.endedAt === 0 && d.endReason === '');
  d.beginBlock(resumeAt, '第二块');
  let t2 = resumeAt;
  for (let i = 0; i < 10; i++) { t2 += 1000; d.tick(t2, { state: 'focus' }); }
  const sum = d.getSummary(t2);
  ok('重新开始后的新块写回同一日记录', sum.blockCount === 2 && sum.endedAt === t2,
     `blocks=${sum.blockCount} endedAt=${sum.endedAt} now=${t2}`);
}

{
  // 日层小结
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '写文档');
  for (let i = 0; i < 300; i++) { t += 1000; d.tick(t, { state: 'focus' }); }
  for (let i = 0; i < 60; i++) { t += 1000; d.tick(t, { state: 'distract', site: 'zhihu.com' }); }
  for (let i = 0; i < 120; i++) { t += 1000; d.tick(t, { state: 'focus' }); }
  const sum = d.end(t, '收工');
  ok('日层小结含块', sum.blockCount === 1, `实际=${sum.blockCount}`);
  ok('日层小结含走神段', sum.episodes.length === 1, `实际=${sum.episodes.length}`);
  ok('走神段记录站点', sum.episodes[0] && sum.episodes[0].site === 'zhihu.com');
  ok('专注+走神≈总时长',
     Math.abs((sum.focusMs + sum.distractMs) - sum.durationMs) < 3000,
     `focus=${sum.focusMs} distract=${sum.distractMs} total=${sum.durationMs}`);
}

// ---------- v2：摩擦（V2-22） ----------
console.log('\n[摩擦 friction]');
const { Cooldown, PHRASES, verifyPhrase, normalize, diffConfig, isWeakening } = require('../src/friction');
{
  const cd = new Cooldown(60000);
  cd.start(1000);
  ok('冷却中剩余正确', cd.remaining(31000) === 30000, `实际=${cd.remaining(31000)}`);
  ok('冷却未结束不算 done', cd.done(31000) === false);
  ok('冷却结束 done=true', cd.done(61000) === true);
  ok('剩余不会为负', cd.remaining(999999) === 0);
  cd.cancel();
  ok('取消后不再 active', cd.active() === false);
}
{
  ok('抄写完全一致通过', verifyPhrase('我确认放弃本次专注', 'end') === true);
  ok('抄写含空格也通过', verifyPhrase(' 我确认 放弃本次专注 ', 'end') === true);
  ok('抄写含标点也通过', verifyPhrase('我确认放弃本次专注。', 'end') === true);
  ok('抄写不一致被拒', verifyPhrase('我确认放弃专注', 'end') === false);
  ok('抄写空字符串被拒', verifyPhrase('', 'end') === false);
  ok('未知 phraseKey 被拒', verifyPhrase('我确认放弃本次专注', 'nope') === false);
  ok('三道摩擦文案齐全', !!(PHRASES.end && PHRASES.quit && PHRASES.config));
}
{
  const before = {
    blockAfterReminds: 10, blockAfterMs: 90000, lockEnabled: true,
    blockWholeBrowser: true,
    creditsCapMs: 1500000, restStartMs: 1500000, superviseOnBoot: true, autoStartBlock: true,
    urgeGraceMs: 2000, blockMaxMs: 5400000, blockMinMs: 900000,
    targetSites: ['github.com'], distractSites: ['bilibili.com', 'zhihu.com'],
  };
  const after = Object.assign({}, before, { blockAfterReminds: 20 });
  let ch = diffConfig(before, after);
  ok('调高连续提醒次数=放松', ch.length === 1 && ch[0].weakening === true, JSON.stringify(ch));
  ok('变化里带可读的 before/after', ch[0].before === '10' && ch[0].after === '20');

  ch = diffConfig(before, Object.assign({}, before, { blockAfterReminds: 5 }));
  ok('调低连续提醒次数=收紧', ch[0].weakening === false);

  ch = diffConfig(before, Object.assign({}, before, { targetSites: ['github.com', 'bilibili.com'] }));
  ok('白名单加站=放松', ch.length === 1 && ch[0].weakening === true, JSON.stringify(ch));

  ch = diffConfig(before, Object.assign({}, before, { targetSites: [] }));
  ok('白名单删站=收紧', ch[0].weakening === false);

  ch = diffConfig(before, Object.assign({}, before, { distractSites: ['bilibili.com'] }));
  ok('分心站删站=放松', ch[0].weakening === true, JSON.stringify(ch));

  ch = diffConfig(before, Object.assign({}, before, { lockEnabled: false }));
  ok('关掉锁屏=放松', ch[0].weakening === true);

  ch = diffConfig(before, Object.assign({}, before, { blockWholeBrowser: false }));
  ok('关掉阻止时最小化整个浏览器=放松', ch[0] && ch[0].weakening === true, JSON.stringify(ch));

  ch = diffConfig(before, Object.assign({}, before, { superviseOnBoot: false }));
  ok('关掉常开=放松', ch[0].weakening === true);

  ch = diffConfig(before, Object.assign({}, before, { autoStartBlock: false }));
  ok('关掉启动即开块=放松', ch[0] && ch[0].weakening === true, JSON.stringify(ch));

  ch = diffConfig(before, Object.assign({}, before, { restStartMs: 3000000 }));
  ok('调高额度起征时长=收紧（要更久才有额度）', ch[0].weakening === false, JSON.stringify(ch));

  ch = diffConfig(before, Object.assign({}, before, { restStartMs: 600000 }));
  ok('调低额度起征时长=放松（更早拿到额度）', ch[0].weakening === true);

  ch = diffConfig(before, Object.assign({}, before, { blockAfterMs: 300000 }));
  ok('调高走神触发时长=放松', ch[0].weakening === true);

  ch = diffConfig(before, Object.assign({}, before, { urgeGraceMs: 10000 }));
  ok('调高走神宽限=放松', ch[0].weakening === true);

  ch = diffConfig(before, Object.assign({}, before, { creditsCapMs: 3600000 }));
  ok('调高额度上限=放松（能囤更多）', ch[0].weakening === true, JSON.stringify(ch));

  ch = diffConfig(before, Object.assign({}, before, { creditsCapMs: 600000 }));
  ok('调低额度上限=收紧', ch[0].weakening === false);

  ch = diffConfig(before, Object.assign({}, before, { remindText: '换个文案' }));
  ok('无关参数改动不算降级', ch.length === 0 && isWeakening(ch) === false);

  ch = diffConfig(before, before);
  ok('配置没变则无 diff', ch.length === 0);
}

// ---------- v2：目标时长提示 + 配置热更新 ----------
console.log('\n[块目标提示 / 配置热更新]');
{
  const b = new Block(Object.assign({}, bcfg, { blockTargetMs: 10 * 60000 }), { now: 0 });
  let t = 0, nudges = 0;
  for (let i = 0; i < 700; i++) {
    t += 1000;
    for (const a of b.tick(t, { state: 'focus' })) if (a.type === 'targetReached') nudges++;
  }
  ok('到达目标时长只提示一次', nudges === 1, `实际=${nudges}`);
  ok('提示后块未结算', b.done === false);
}
{
  const d = new Day(Object.assign({}, dcfg, { blockMinMs: 60 * 60000 }));
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '热更新测试');
  for (let i = 0; i < 300; i++) { t += 1000; d.tick(t, { state: 'focus' }); }
  ok('更新前：5分钟不达最小', d.current.isMinOk() === false);
  d.reconfigure({ blockMinMs: 5 * 60000 });
  ok('reconfigure 后块阈值生效', d.current.isMinOk() === true);
  ok('日层自身阈值也更新', d.cfg.blockMinMs === 5 * 60000);
  d.reconfigure({ switchWindowMs: 60000, switchThreshold: 3, switchCooldownMs: 30000 });
  ok('reconfigure 同步 SwitchWatcher 配置',
     d.current.switchWatch.cfg.windowMs === 60000
     && d.current.switchWatch.cfg.threshold === 3
     && d.current.switchWatch.cfg.cooldownMs === 30000,
     JSON.stringify(d.current.switchWatch.cfg));
}

// ---------- v2 修正：无块状态必须有强制力 ----------
// 用户实测：「打开 Edge 摸鱼，等 30 秒，程序没强制退出，连提醒都停了」
console.log('\n[无块状态强制力]');
{
  const d = new Day(Object.assign({}, dcfg, {
    urgeGraceMs: 500,
    remindIntervalMs: 1000,
    blockAfterReminds: 3,
    blockAfterMs: 999999,
    blockRepeatMs: 2000,
    lockEnabled: false,
  }));
  let t = 1000;
  d.start(t);
  const acts = [];
  for (let i = 0; i < 30; i++) {
    t += 1000;
    acts.push(...d.tick(t, { state: 'distract', site: 'bilibili.com' }));
  }
  const reminds = acts.filter((a) => a.type === 'remind');
  const blocks = acts.filter((a) => a.type === 'block');
  ok('无块状态会持续提醒（不再只弹一次）', reminds.length >= 3, `remind=${reminds.length}`);
  ok('无块状态会触发阻止', blocks.length >= 1, `block=${blocks.length}`);
  ok('无块阻止动作带 noBlock 标记', blocks.every((b) => b.noBlock === true));
  ok('无块提醒动作带 noBlock 标记', reminds.every((b) => b.noBlock === true));
  ok('无块提醒等级会升压', reminds.some((r) => r.level >= 2), reminds.map(r => r.level).join(','));
  ok('宽限内不弹（首条 urge 在 1 秒后）', acts.filter((a) => a.type === 'urge').length === 1);
}
{
  // 阻止后仍走神 → 定期再强制（用户还原窗口就再收走）
  const d = new Day(Object.assign({}, dcfg, {
    urgeGraceMs: 500, remindIntervalMs: 1000,
    blockAfterReminds: 2, blockAfterMs: 999999,
    blockRepeatMs: 2000, lockEnabled: false,
  }));
  let t = 1000;
  d.start(t);
  const blocks = [];
  for (let i = 0; i < 30; i++) {
    t += 1000;
    blocks.push(...d.tick(t, { state: 'distract', site: 'zhihu.com' }).filter((a) => a.type === 'block'));
  }
  ok('阻止会反复执行（不是只切一次）', blocks.length >= 3, `block=${blocks.length}`);
  ok('首次阻止不带 repeat 标记', blocks[0] && !blocks[0].repeat);
  ok('后续阻止带 repeat 标记', blocks.slice(1).every((b) => b.repeat === true));
}
{
  // 回到专注后阶梯清零：再次走神要从宽限重新开始
  const d = new Day(Object.assign({}, dcfg, { urgeGraceMs: 500, remindIntervalMs: 500, blockAfterReminds: 2 }));
  let t = 1000;
  d.start(t);
  for (let i = 0; i < 6; i++) { t += 1000; d.tick(t, { state: 'distract', site: 'weibo.com' }); }
  t += 1000; d.tick(t, { state: 'focus' });
  const second = [];
  for (let i = 0; i < 8; i++) { t += 1000; second.push(...d.tick(t, { state: 'distract', site: 'weibo.com' })); }
  ok('回到专注后再走神会重新弹摩擦卡', second.filter((a) => a.type === 'urge').length === 1);
  ok('回到专注后阶梯重置（还会再阻止）', second.some((a) => a.type === 'block'));
}

// ---------- V4：开机自启命令 ----------
console.log('\n[开机自启命令 buildCommand]');
const { buildCommand } = require('../src/autostart');
{
  const dev = buildCommand('C:\\e\\electron.exe', 'D:\\app dir', false, 'D:\\app dir\\.user-data');
  ok('开发态带应用目录', dev.includes('"D:\\app dir"'), dev);
  ok('带 Chromium 开关（与 start.bat 一致）',
     dev.includes('--no-sandbox') && dev.includes('--disable-gpu') && dev.includes('--in-process-gpu'), dev);
  ok('带 user-data-dir（两种启动方式同库）',
     dev.includes('--user-data-dir=D:\\app dir\\.user-data'), dev);

  const packed = buildCommand('C:\\app\\fg.exe', 'D:\\ignored', true, '');
  ok('打包态从 exe 开始', packed.startsWith('"C:\\app\\fg.exe"'), packed);
  ok('打包态不带应用目录', !packed.includes('D:\\ignored'), packed);
  ok('打包态仍带开关', packed.includes('--disable-gpu'), packed);
}

// ---------- V4-4：本块临时放行 ----------
console.log('\n[本块临时放行 allowSite]');
{
  const b = new Block(bcfg, { now: 1000, intent: '查文档' });
  ok('初始没有临时放行', b.tempSites.length === 0);
  ok('放行一个站点返回 true', b.allowSite('docs.example.com', '查接口文档', 2000) === true);
  ok('tempSites 记下了', b.tempSites.includes('docs.example.com'));
  ok('放行日志带理由', b.tempAllowLog.length === 1 && b.tempAllowLog[0].note === '查接口文档');
  ok('重复放行不重复入表', (() => { b.allowSite('docs.example.com', '', 3000); return b.tempSites.length === 1; })());
  ok('域名统一小写', b.allowSite('API.Example.COM', '', 4000) && b.tempSites.includes('api.example.com'));
  ok('空域名被拒', b.allowSite('', '', 5000) === false);

  const s = b.settle(6000, 'manual');
  ok('小结带临时放行列表', Array.isArray(s.tempSites) && s.tempSites.length === 2, JSON.stringify(s.tempSites));
  ok('小结带放行理由', s.tempAllowLog.length >= 2);
}
{
  // 临时放行不继承到下一块
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '块一');
  d.current.allowSite('docs.example.com', '查文档', t);
  t = focusFor(d, t, 26);
  ok('块一有临时放行', d.current.tempSites.length === 1);
  d.settleBlock(t, 'manual');
  d.beginBlock(t, '块二');
  ok('块二不继承临时放行', d.current.tempSites.length === 0,
     JSON.stringify(d.current.tempSites));
}

// ---------- V4-5：扩展未连接不误伤 ----------
console.log('\n[扩展未连接 → unknown]');
{
  const b = new Block(bcfg, { now: 0, intent: '写文档' });
  let t = 0;
  for (let i = 0; i < 300; i++) { t += 1000; b.tick(t, { state: 'focus' }); }
  const before = b.focusMs;
  const acts = [];
  for (let i = 0; i < 60; i++) {
    t += 1000;
    acts.push(...b.tick(t, { state: 'unknown', reason: 'noTab' }));
  }
  ok('unknown 不累计专注时长', b.focusMs === before, `before=${before} now=${b.focusMs}`);
  ok('unknown 不产生走神时长', b.distractMs === 0, `distractMs=${b.distractMs}`);
  ok('unknown 不触发提醒/阻止',
     !acts.some((a) => a.type === 'remind' || a.type === 'block' || a.type === 'urge'),
     acts.map((a) => a.type).join(','));
}
{
  // 无块状态下 unknown 也不应该逼声明
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  const acts = [];
  for (let i = 0; i < 20; i++) {
    t += 1000;
    acts.push(...d.tick(t, { state: 'unknown', reason: 'noTab' }));
  }
  ok('无块 + unknown 不弹声明卡', !acts.some((a) => a.type === 'urge'),
     acts.map((a) => a.type).join(','));
}

// ---------- V4-6：配置迁移 ----------
console.log('\n[配置迁移]');
{
  const fs2 = require('fs');
  const os2 = require('os');
  const p2 = require('path');
  const { loadConfig, DEFAULTS, CONFIG_VERSION } = require('../src/config');

  const dir = fs2.mkdtempSync(p2.join(os2.tmpdir(), 'fg-cfg-'));
  const file = p2.join(dir, 'config.json');

  // 模拟 v1 时代留下的老配置
  fs2.writeFileSync(file, JSON.stringify({
    port: 17651, remindIntervalMs: 3000,
    blockAfterReminds: 10, blockAfterMs: 90000, lockEnabled: false,
    distractSites: ['bilibili.com'], targetSites: [],
  }), 'utf8');

  const r = loadConfig(file);
  ok('老配置被识别为需要迁移', r.migrations.length >= 2, JSON.stringify(r.migrations));
  ok('blockAfterMs 迁移到新默认', r.cfg.blockAfterMs === DEFAULTS.blockAfterMs, `实际=${r.cfg.blockAfterMs}`);
  ok('blockAfterReminds 迁移到新默认', r.cfg.blockAfterReminds === DEFAULTS.blockAfterReminds, `实际=${r.cfg.blockAfterReminds}`);
  ok('configVersion 写回当前版本', r.cfg.configVersion === CONFIG_VERSION);
  ok('迁移结果已落盘', JSON.parse(fs2.readFileSync(file, 'utf8')).blockAfterMs === DEFAULTS.blockAfterMs);
  ok('用户自定义的分心站保留', r.cfg.distractSites.includes('bilibili.com'));

  const r2 = loadConfig(file);
  ok('已迁移过的配置不再重复迁移', r2.migrations.length === 0, JSON.stringify(r2.migrations));

  // 迁移后用户改阈值，下次启动必须尊重用户的选择
  const userCfg = Object.assign({}, r2.cfg, { blockAfterMs: 20000 });
  fs2.writeFileSync(file, JSON.stringify(userCfg), 'utf8');
  const r3 = loadConfig(file);
  ok('迁移完成后尊重用户自己的改动', r3.cfg.blockAfterMs === 20000 && r3.migrations.length === 0,
     `实际=${r3.cfg.blockAfterMs}`);
  ok('能列出用户自定义项', r3.customized.includes('blockAfterMs'), JSON.stringify(r3.customized));

  fs2.rmSync(dir, { recursive: true, force: true });
}
{
  // 用户自己设得比新默认更严 → 迁移不能踩掉
  const fs2 = require('fs');
  const os2 = require('os');
  const p2 = require('path');
  const { loadConfig } = require('../src/config');
  const dir = fs2.mkdtempSync(p2.join(os2.tmpdir(), 'fg-cfg3-'));
  const file = p2.join(dir, 'config.json');
  fs2.writeFileSync(file, JSON.stringify({
    port: 17651, blockAfterReminds: 2, blockAfterMs: 5000,
  }), 'utf8');
  const r = loadConfig(file);
  ok('用户设得更严的阈值被保留', r.cfg.blockAfterMs === 5000 && r.cfg.blockAfterReminds === 2,
     `ms=${r.cfg.blockAfterMs} n=${r.cfg.blockAfterReminds}`);
  ok('更严的配置不产生迁移记录', r.migrations.length === 0, JSON.stringify(r.migrations));
  fs2.rmSync(dir, { recursive: true, force: true });
}
{
  const fs2 = require('fs');
  const os2 = require('os');
  const p2 = require('path');
  const { loadConfig, CONFIG_VERSION, DEFAULTS } = require('../src/config');
  const dir = fs2.mkdtempSync(p2.join(os2.tmpdir(), 'fg-cfg2-'));
  const file = p2.join(dir, 'config.json');
  const r = loadConfig(file);
  ok('全新配置直接是当前版本', r.cfg.configVersion === CONFIG_VERSION && r.migrations.length === 0);
  ok('全新配置用新阈值', r.cfg.blockAfterMs === DEFAULTS.blockAfterMs);
  fs2.rmSync(dir, { recursive: true, force: true });
}

// ---------- V4-7：频繁切换页面 ----------
console.log('\n[频繁切换页面 switching]');
{
  const { SwitchWatcher } = require('../src/switching');

  // 9 个不同 url → 8 次切换，5 秒一次，全在 120 秒窗口内
  {
    const w = new SwitchWatcher({ windowMs: 120000, threshold: 8, cooldownMs: 180000 });
    let t = 0; const acts = [];
    for (let i = 0; i < 9; i++) {
      t += 5000;
      acts.push(...w.observe(t, { state: 'focus', url: `https://a.com/${i}`, site: 'a.com' }));
    }
    ok('8 次快速切换触发 thrash', acts.some((a) => a.type === 'thrash'), acts.map((a) => a.type).join(','));
    const th = acts.find((a) => a.type === 'thrash');
    ok('thrash 带切换次数', th && th.count === 8, th && String(th.count));
    ok('thrash 带平均停留', th && th.avgDwellMs === 5000, th && String(th.avgDwellMs));
    ok('thrash 带站点统计', th && th.sites.length > 0);
  }

  // 7 次不触发
  {
    const w = new SwitchWatcher({ windowMs: 120000, threshold: 8, cooldownMs: 180000 });
    let t = 0; const acts = [];
    for (let i = 0; i < 8; i++) { t += 5000; acts.push(...w.observe(t, { state: 'focus', url: `https://a.com/${i}` })); }
    ok('7 次切换不触发', !acts.some((a) => a.type === 'thrash'), acts.map((a) => a.type).join(','));
  }

  // 每 30 秒切一次，同样 8 次但摊在 240 秒里
  {
    const w = new SwitchWatcher({ windowMs: 120000, threshold: 8, cooldownMs: 180000 });
    let t = 0; const acts = [];
    for (let i = 0; i < 9; i++) { t += 30000; acts.push(...w.observe(t, { state: 'focus', url: `https://a.com/${i}` })); }
    ok('慢速切换不触发（窗口滑动）', !acts.some((a) => a.type === 'thrash'), acts.map((a) => a.type).join(','));
  }

  // 冷却抑制重复提醒，但事件继续累计
  {
    const w = new SwitchWatcher({ windowMs: 120000, threshold: 8, cooldownMs: 180000 });
    let t = 0; let n = 0;
    for (let i = 0; i < 9; i++) { t += 5000; n += w.observe(t, { state: 'focus', url: `https://a.com/${i}` }).length; }
    ok('首次抖动只提醒 1 次', n === 1, `实际=${n}`);
    for (let i = 0; i < 20; i++) { t += 5000; n += w.observe(t, { state: 'focus', url: `https://a.com/x${i}` }).length; }
    ok('冷却内不再重复提醒', n === 1, `实际=${n}`);
    ok('冷却期间事件仍在累计', w.recentCount(t) >= 8, String(w.recentCount(t)));
  }

  // 同一页面重复观察不算切换；走神后回到同一页也不算
  {
    const w = new SwitchWatcher({ windowMs: 120000, threshold: 2, cooldownMs: 180000 });
    let t = 0; const acts = [];
    t += 1000; acts.push(...w.observe(t, { state: 'focus', url: 'https://a.com/1' }));
    t += 1000; acts.push(...w.observe(t, { state: 'focus', url: 'https://a.com/1' }));
    ok('同一页面重复观察不算切换', !acts.some((a) => a.type === 'thrash'));
    t += 1000; acts.push(...w.observe(t, { state: 'distract', url: 'https://b.com/1' }));
    t += 1000; acts.push(...w.observe(t, { state: 'focus', url: 'https://a.com/2' }));
    ok('跨状态不累计切换', !acts.some((a) => a.type === 'thrash'), acts.map((a) => a.type).join(','));
  }
}
{
  // 块层集成
  const b = new Block(bcfg, { now: 0, intent: '写文档' });
  let t = 0; const acts = [];
  for (let i = 0; i < 12; i++) {
    t += 5000;
    acts.push(...b.tick(t, { state: 'focus', url: `https://docs.example.com/${i}`, site: 'docs.example.com' }));
  }
  ok('块层会产出 thrash 动作', acts.some((a) => a.type === 'thrash'), acts.map((a) => a.type).join(','));
  const s = b.settle(t, 'manual');
  ok('块小结带抖动记录', s.thrashCount >= 1, String(s.thrashCount));
  ok('抖动记录带站点', s.thrashEpisodes[0].sites.length > 0);
}

// ---------- V5-1：结算即休息（块间休息窗口） ----------
console.log('\n[V5-1 结算即休息 / 块间休息窗口]');
{
  // 用户实测场景：专注约 58 分钟 → 结算 → 打开网页想休息 14 分钟。
  // 旧实现：结算把额度一起释放，且没有块 → 立刻被无块升级阶梯按住。
  // 新实现：结算把剩余额度变成休息窗口，窗口内一条提醒都不许有。
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '写文档');
  t = focusFor(d, t, 58);
  const s = d.settleBlock(t, 'manual');
  ok('58 分钟块结算仍带额度', !!s && s.creditLeftMs > 13 * 60000, `creditLeft=${s && s.creditLeftMs}`);

  const r = d.startRestWindow(t, s.creditLeftMs, 'settle');
  ok('结算后能开出休息窗口', r.ok === true, JSON.stringify(r));
  const st = d.getStatus(t + 1000);
  ok('休息窗口算作 onBreak', st.onBreak === true);
  ok('休息窗口 restKind=window', st.restKind === 'window');
  ok('休息窗口倒计时从额度开始',
     Math.abs(st.breakLeftMs - s.creditLeftMs) < 2000, `left=${st.breakLeftMs}`);
  ok('休息窗口时长≈14 分钟', Math.round(r.restMs / 60000) === 14, `实际=${Math.round(r.restMs / 60000)} 分钟`);

  // 窗口内刷分心站：不提醒、不强制、不算走神
  const inWin = distractFor(d, t, 13 * 60, 'bilibili.com');
  t = inWin.t;
  ok('休息窗口内打开分心网页完全无动作（不提醒不强制）',
     inWin.acts.length === 0, inWin.acts.map((a) => a.type).join(','));

  // 走完窗口：这一拍只发 restOver，仍然不提醒
  const leftSec = Math.ceil(d.restWindowLeftMs(t) / 1000);
  const edge = distractFor(d, t, leftSec, 'bilibili.com');
  t = edge.t;
  ok('休息窗口到点发 restOver', edge.acts.some((a) => a.type === 'restOver'),
     edge.acts.map((a) => a.type).join(','));
  ok('到点这一拍仍然不提醒', !edge.acts.some((a) => a.type === 'urge' || a.type === 'remind'),
     edge.acts.map((a) => a.type).join(','));

  // 窗口结束之后才恢复提醒（用户要求「14 分钟到了之后才冒出来」）
  const after = distractFor(d, t, 20, 'bilibili.com');
  t = after.t;
  ok('休息结束后才恢复提醒', after.acts.some((a) => a.type === 'urge' || a.type === 'remind'),
     after.acts.map((a) => a.type).join(','));
  ok('休息结束后不再算休息', d.getStatus(t).onBreak === false);
}

{
  // 休息窗口不继承：开新块 / 提前结束 / 收工都会清掉
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.startRestWindow(t, 14 * 60000, 'settle');
  ok('休息窗口进行中', d.inRestWindow(t + 1000) === true);
  const rel = d.endRestWindow(t + 1000);
  ok('提前结束释放剩余休息', !!rel && rel.releasedMs > 13 * 60000, JSON.stringify(rel));
  ok('释放后不再是休息窗口', d.inRestWindow(t + 2000) === false);
  ok('释放后重复调用返回 null', d.endRestWindow(t + 3000) === null);

  d.startRestWindow(t + 4000, 10 * 60000, 'settle');
  const sum = d.end(t + 5000, '收工');
  ok('收工清空休息窗口', d.inRestWindow(t + 6000) === false);
  ok('收工小结照常产出', sum && sum.blockCount === 0);

  const d2 = new Day(dcfg);
  ok('未监督时不开休息窗口', d2.startRestWindow(1000, 60000).ok === false);
  ok('零额度不开休息窗口', d.startRestWindow(t + 7000, 0).ok === false);
}

// ---------- V5-2：收工 / 退出的摩擦分级 ----------
console.log('\n[V5-2 收工/退出摩擦分级]');
{
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  ok('没有块 → 未达标', d.workDoneToday() === false);
  d.beginBlock(t, '写文档');
  t = focusFor(d, t, 10);
  ok('块内 10 分钟 → 未达标', d.workDoneToday() === false);
  t = focusFor(d, t, 15);
  ok('块内 25 分钟 → 已达标', d.workDoneToday() === true);
}
{
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '写文档');
  t = focusFor(d, t, 30);
  d.settleBlock(t, 'manual');
  ok('结算过一个有效块 → 之后无块也算达标', d.workDoneToday() === true);
}
{
  const d = new Day(dcfg);
  let t = 1000;
  d.start(t);
  for (let i = 0; i < 3; i++) {
    d.beginBlock(t, '短块' + i);
    t = focusFor(d, t, 10);
    d.settleBlock(t, 'discarded', true);
  }
  ok('三个 10 分钟短块（单块都不达标）累计 30 分钟 → 已达标', d.workDoneToday() === true);
}
{
  const { closingSpec } = require('../src/friction');
  const cfgF = { endCooldownMs: 180000 };

  const full = closingSpec('dayEnd', false, cfgF);
  ok('未达标：收工仍是 3 分钟冷却', full.cooldownMs === 180000, JSON.stringify(full));
  ok('未达标：收工仍要抄写', full.phraseKey === 'end');
  ok('未达标：收工 kind=dayEnd', full.kind === 'dayEnd');
  ok('未达标：退出仍要抄写', closingSpec('quit', false, cfgF).phraseKey === 'quit');

  const light = closingSpec('dayEnd', true, cfgF);
  ok('已达标：收工免冷却', light.cooldownMs === 0);
  ok('已达标：收工免抄写', light.phraseKey === '');
  ok('已达标：收工仍记一句理由', light.askReason === true);
  ok('已达标：收工 kind=dayEndOk', light.kind === 'dayEndOk');

  const lq = closingSpec('quit', true, cfgF);
  ok('已达标：退出免冷却', lq.cooldownMs === 0);
  ok('已达标：退出免抄写', lq.phraseKey === '');
  ok('已达标：退出 kind=quitOk', lq.kind === 'quitOk');
}

// ---------- V7：计划任务自动启动 ----------
console.log('\n[V7 计划任务自动启动]');
const { splitCommand, buildTaskCommand, buildTaskXml, hasAutoStartFlag, TASK_TIME } = require('../src/autostart');
{
  const cmd = '"C:\\Program Files\\Electron\\electron.exe" "D:\\my app" --no-sandbox --user-data-dir="D:\\my app\\.user-data"';
  const s = splitCommand(cmd);
  ok('splitCommand 拆出 exe', s.exe === 'C:\\Program Files\\Electron\\electron.exe', s.exe);
  ok('splitCommand 保留参数', s.args.startsWith('"D:\\my app" --no-sandbox') && s.args.includes('--user-data-dir'), s.args);

  const t = buildTaskCommand(cmd);
  ok('计划任务命令带 --auto-start', t.endsWith(' --auto-start') && t.startsWith('"C:\\Program Files\\Electron\\electron.exe"'), t);
  ok('计划任务命令保留原参数', t.includes('--no-sandbox') && t.includes('--user-data-dir'));

  const x = buildTaskXml(t, new Date(2026, 11, 28, 10, 0, 0).getTime());
  ok('XML 含每日 00:05 触发器', x.includes('<StartBoundary>2026-12-28T00:05:00</StartBoundary>'));
  ok('XML 含登录触发器', x.includes('<LogonTrigger>'));
  ok('XML 含解锁事件触发器', x.includes('TerminalServices-LocalSessionManager') && x.includes('EventID=25'));
  ok('XML 含 StartWhenAvailable（错过补跑）', x.includes('<StartWhenAvailable>true</StartWhenAvailable>'));
  ok('XML 含 exe 与参数', x.includes('C:\\Program Files\\Electron\\electron.exe') && x.includes('--auto-start'));
  ok('XML 转义了 & 和 <', buildTaskXml('"C:\\a&b\\x.exe" --flag <x>').includes('C:\\a&amp;b\\x.exe'));
  ok('TASK_TIME = 00:05', TASK_TIME === '00:05');

  ok('hasAutoStartFlag 识别标记', hasAutoStartFlag(['electron.exe', 'app', '--auto-start']) === true);
  ok('hasAutoStartFlag 无标记', hasAutoStartFlag(['electron.exe', 'app']) === false);
  ok('hasAutoStartFlag 空参数', hasAutoStartFlag(null) === false);
}

// ---------- V8：暂停监督 / 切换标签页 unknown 不清空走神计时 / 白名单归一化 ----------
console.log('\n[V8 暂停监督 pause]');
{
  const d = new Day(Object.assign({}, dcfg, { pauseRemindMs: 30 * 60000 }));
  let t = 1000;
  d.start(t);
  d.beginBlock(t, '写文档');
  t = focusFor(d, t, 1);
  const focusBefore = d.current.focusMs;
  ok('暂停前块已累计 1 分钟专注', focusBefore === 60000, `focus=${focusBefore}`);

  d.pause(t, '休息');
  ok('暂停后 supervising=false', d.supervising === false);
  ok('暂停态 paused=true', d.paused === true);
  ok('暂停态 getStatus 暴露 paused/elapsed',
     d.getStatus(t + 5000).paused === true && d.getStatus(t + 5000).pauseElapsedMs === 5000,
     JSON.stringify(d.getStatus(t + 5000)));

  // 暂停期间一直停在分心站：不弹卡、不提醒、不阻止、不计时
  const acts = [];
  for (let i = 0; i < 600; i++) {
    t += 1000;
    acts.push(...d.tick(t, { state: 'distract', site: 'bilibili.com' }));
  }
  ok('暂停期间不产生任何提醒/阻止/摩擦卡',
     !acts.some((a) => ['urge', 'remind', 'block'].includes(a.type)),
     acts.map((a) => a.type).join(','));
  ok('暂停期间不计专注', d.current.focusMs === focusBefore, `focus=${d.current.focusMs}`);

  // 满 30 分钟提醒一次
  const reminds = [];
  for (let i = 0; i < 1800; i++) {
    t += 1000;
    reminds.push(...d.tick(t, { state: 'distract', site: 'bilibili.com' }));
  }
  const pr = reminds.filter((a) => a.type === 'pauseRemind');
  ok('暂停满 30 分钟提醒一次', pr.length === 1, `remind=${pr.length}`);
  ok('提醒带已暂停时长', pr[0] && pr[0].elapsedMs === 30 * 60000, JSON.stringify(pr[0]));

  d.resume(t);
  ok('恢复后 supervising=true 且 paused=false', d.supervising === true && d.paused === false);
  ok('恢复后暂停提醒不再触发', d.pauseRemindAt === 0);
  t += 1000;
  d.tick(t, { state: 'focus' });
  ok('恢复后块接着计时（不重置）', d.current.focusMs === focusBefore + 1000,
     `focus=${d.current.focusMs}`);
}
{
  // 暂停期间每 pauseRemindMs 提醒一次
  const d = new Day(Object.assign({}, dcfg, { pauseRemindMs: 10 * 60000 }));
  let t = 1000;
  d.start(t);
  d.pause(t, '临时任务');
  const n = [];
  for (let i = 0; i < 30 * 60; i++) { t += 1000; n.push(...d.tick(t, { state: 'focus' })); }
  ok('暂停期间每 pauseRemindMs 提醒一次', n.filter((a) => a.type === 'pauseRemind').length === 3,
     `remind=${n.filter((a) => a.type === 'pauseRemind').length}`);
}

console.log('\n[切换标签页 unknown 不清空走神计时]');
{
  const b = new Block(Object.assign({}, bcfg, {
    urgeGraceMs: 500, remindIntervalMs: 4000, blockAfterReminds: 3, blockAfterMs: 8000,
  }), { now: 0, intent: '写文档' });
  let t = 0;
  for (let i = 0; i < 4; i++) { t += 1000; b.tick(t, { state: 'distract', site: 'bilibili.com' }); }
  ok('走神段已建立', b.distractStart === 1000 && b.urgePrompted === true, `start=${b.distractStart}`);
  const distractBefore = b.distractMs;
  const startBefore = b.distractStart;
  const acts = [];
  for (let i = 0; i < 3; i++) { t += 1000; acts.push(...b.tick(t, { state: 'unknown', reason: 'noTab' })); }
  ok('unknown 不产生 returned', !acts.some((a) => a.type === 'returned'), acts.map((a) => a.type).join(','));
  ok('unknown 不清空走神段', b.distractStart === startBefore + 3000 && b.urgePrompted === true,
     `start=${b.distractStart} urged=${b.urgePrompted}`);
  ok('unknown 不计入走神时长', b.distractMs === distractBefore, `distract=${b.distractMs}`);
  ok('unknown 不触发提醒/阻止', !acts.some((a) => a.type === 'remind' || a.type === 'block'),
     acts.map((a) => a.type).join(','));
  t += 1000;
  b.tick(t, { state: 'distract', site: 'bilibili.com' });
  ok('回到走神后走神计时连续', b.distractStart === startBefore + 3000 && b.distractMs === distractBefore + 1000,
     `start=${b.distractStart} distract=${b.distractMs}`);
}
{
  // 无块状态同样不被 unknown 清空
  const d = new Day(Object.assign({}, dcfg, { urgeGraceMs: 500 }));
  let t = 1000;
  d.start(t);
  for (let i = 0; i < 4; i++) { t += 1000; d.tick(t, { state: 'distract', site: 'bilibili.com' }); }
  ok('无块走神段已建立', d.nbDistractStart > 0 && d.nbUrged === true);
  const nbBefore = d.nbDistractStart;
  for (let i = 0; i < 3; i++) { t += 1000; d.tick(t, { state: 'unknown', reason: 'noTab' }); }
  ok('无块 unknown 不清空走神段', d.nbDistractStart === nbBefore + 3000, `nb=${d.nbDistractStart}`);
}

console.log('\n[永久白名单输入归一化]');
{
  const { normalizeDomainInput, parseDomainList, normalizeSiteList } = require('../src/whitelist');
  ok('裸域名归一化', normalizeDomainInput(' GitHub.com ') === 'github.com');
  ok('完整 URL 取域名', normalizeDomainInput('https://www.Example.EDU.cn/foo?x=1') === 'www.example.edu.cn');
  ok('带路径的地址取域名', normalizeDomainInput('example.com/a/b') === 'example.com');
  ok('通配符前缀去掉', normalizeDomainInput('*.example.com') === 'example.com');
  ok('非法输入返回空', normalizeDomainInput('not a domain') === '');
  const list = parseDomainList('github.com, https://a.edu.cn/x  github.com\nb.edu.cn');
  ok('批量粘贴去重', list.length === 3 && list.includes('a.edu.cn') && list.includes('b.edu.cn'), JSON.stringify(list));
  const norm = normalizeSiteList(['GitHub.com', 'https://GitHub.com/x', '']);
  ok('保存时归一化去重', norm.length === 1 && norm[0] === 'github.com', JSON.stringify(norm));
}

// ---------- 结果 ----------
console.log(`\n${'='.repeat(40)}`);
console.log(`引擎测试：${pass} 通过, ${fail} 失败`);
console.log('='.repeat(40));
process.exit(fail > 0 ? 1 : 0);
