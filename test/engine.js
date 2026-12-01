// 引擎无头测试 —— 验证 judge + session 逻辑（不依赖 Electron GUI）
// 运行：node test/engine.js

const { judge } = require('../src/judge');
const { FocusSession } = require('../src/session');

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
ok('Edge+无标签页信息→走神(fail-closed)', r.state === 'distract', JSON.stringify(r));

// 白名单：目标站放行、其它拒绝
{
  const cfgW = { distractSites: ['bilibili.com'], targetSites: ['github.com'] };
  r = judge({ process: 'msedge' }, { url: 'https://github.com/x' }, cfgW);
  ok('Edge+目标站(白名单)→专注', r.state === 'focus', JSON.stringify(r));
  r = judge({ process: 'msedge' }, { url: 'https://unknown-site.com/y' }, cfgW);
  ok('Edge+非白名单站→走神', r.state === 'distract');
}

// ---------- session 测试 ----------
console.log('\n[状态机 session]');
const cfg = {
  remindIntervalMs: 4000,
  blockAfterReminds: 5,     // 测试用小值
  blockAfterMs: 60000,
  lockEnabled: false,
  blockStage2Ms: 10000,
  blockStage3Ms: 10000,
};

// 场景1：短暂走神后回来
{
  const s = new FocusSession(cfg);
  let t = 1000;
  s.start(t);
  let acts = [];
  // 走神 10 秒（每秒 tick）
  for (let i = 1; i <= 10; i++) {
    t += 1000;
    acts = acts.concat(s.tick(t, { state: 'distract', site: 'bilibili.com' }));
  }
  const firstRemind = acts.find(a => a.type === 'remind');
  ok('走神立即触发第一次提醒', !!firstRemind && firstRemind.level === 1, JSON.stringify(acts));
  ok('10秒内未进入阻止(未到阈值)', !acts.some(a => a.type === 'block'));

  // 回到专注
  t += 1000;
  acts = s.tick(t, { state: 'focus' });
  ok('回到专注触发 returned', acts.some(a => a.type === 'returned'));

  const sum = s.getSummary();
  ok('累计走神约10秒', sum.totalDistractMs >= 9000 && sum.totalDistractMs <= 12000, `实际=${sum.totalDistractMs}`);
  ok('记录1段走神', sum.distractCount === 1, `实际=${sum.distractCount}`);
}

// 场景2：持续走神→升级到阻止→引导结束
{
  const s = new FocusSession(cfg);
  let t = 1000;
  s.start(t);
  let sawBlock1 = false, sawPromptEnd = false, maxLevel = 0;
  // 持续走神 3 分钟（每秒 tick）
  for (let i = 1; i <= 180; i++) {
    t += 1000;
    const acts = s.tick(t, { state: 'distract', site: 'zhihu.com' });
    for (const a of acts) {
      if (a.type === 'block' && a.stage === 1) sawBlock1 = true;
      if (a.type === 'promptEnd') sawPromptEnd = true;
      if (a.type === 'remind') maxLevel = Math.max(maxLevel, a.level);
    }
  }
  ok('持续走神触发阻止 stage1(切窗口)', sawBlock1);
  ok('lockEnabled=false 时跳过锁屏直接引导结束', sawPromptEnd);
  ok('提醒等级有升级(>1)', maxLevel > 1, `maxLevel=${maxLevel}`);
  const sum = s.getSummary();
  ok('长走神累计时长合理', sum.totalDistractMs >= 170000, `实际=${sum.totalDistractMs}`);
}

// 场景3：结束 session 生成小结
{
  const s = new FocusSession(cfg);
  let t = 1000;
  s.start(t);
  // 专注 60 秒
  for (let i = 0; i < 60; i++) { t += 1000; s.tick(t, { state: 'focus' }); }
  // 走神 30 秒
  for (let i = 0; i < 30; i++) { t += 1000; s.tick(t, { state: 'distract', site: 'weibo.com' }); }
  const sum = s.end(t, '测试结束');
  ok('session 结束后 active=false', s.active === false);
  ok('小结记录结束理由', sum.endReason === '测试结束');
  ok('小结 focusMs + totalDistractMs ≈ 总时长',
     Math.abs((sum.focusMs + sum.totalDistractMs) - sum.durationMs) < 2000,
     `focus=${sum.focusMs} distract=${sum.totalDistractMs} total=${sum.durationMs}`);
  ok('走神段站点正确', sum.distractEpisodes[0] && sum.distractEpisodes[0].site === 'weibo.com');
}

// 场景4：反复短暂走神（多次 episode）
{
  const s = new FocusSession(cfg);
  let t = 1000;
  s.start(t);
  for (let ep = 0; ep < 3; ep++) {
    for (let i = 0; i < 5; i++) { t += 1000; s.tick(t, { state: 'distract', site: 'zhihu.com' }); }
    for (let i = 0; i < 10; i++) { t += 1000; s.tick(t, { state: 'focus' }); }
  }
  const sum = s.getSummary();
  ok('3段独立走神都被记录', sum.distractCount === 3, `实际=${sum.distractCount}`);
}

// 场景5：换分心站（zhihu→bilibili）应算连续走神，计时累加不重置
{
  const s = new FocusSession(cfg);
  let t = 1000;
  s.start(t);
  // zhihu 走神 10 秒
  for (let i = 0; i < 10; i++) { t += 1000; s.tick(t, { state: 'distract', site: 'zhihu.com' }); }
  // 切到 bilibili 继续走神 10 秒（不经过专注）
  for (let i = 0; i < 10; i++) { t += 1000; s.tick(t, { state: 'distract', site: 'bilibili.com' }); }
  const sum = s.getSummary();
  ok('换分心站计时连续累加(约20秒不重置)', sum.totalDistractMs >= 19000 && sum.totalDistractMs <= 22000, `实际=${sum.totalDistractMs}`);
  ok('换站只算1段走神(未拆成两段)', sum.distractCount === 1, `实际=${sum.distractCount}`);
}

// ---------- 结果 ----------
console.log(`\n${'='.repeat(40)}`);
console.log(`引擎测试：${pass} 通过, ${fail} 失败`);
console.log('='.repeat(40));
process.exit(fail > 0 ? 1 : 0);