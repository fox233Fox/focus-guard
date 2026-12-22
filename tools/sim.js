#!/usr/bin/env node
// 阶段 1 逻辑层验证器 —— 虚拟时钟，不依赖 Electron GUI
//
// 用法：
//   node tools/sim.js            跑内置演示（确定性，秒级加速，看完整流程）
//   node tools/sim.js -i         交互式，自己敲场景
//
// 虚拟时钟说明：演示模式下 1 个真实毫秒 ≈ 1 个虚拟秒，所以 45 分钟块几秒跑完。
// 判定链路是真实的：judge(前台, 标签页) → applyIdle(空闲) → day.tick()。
//
// Windows 控制台请先 chcp 65001，否则中文可能乱码。

const path = require('path');
const { Day } = require('../src/day');
const { judge, applyIdle } = require('../src/judge');
const { DEFAULTS } = require('../src/config');
const { breakMinutes } = require('../src/breakfn');

const cfg = Object.assign({}, DEFAULTS, {
  superviseOnBoot: true,
  // 留一个白名单站，用来演示「白名单内来回切页面」
  targetSites: ['docs.example.com'],
});
let now = Date.UTC(2026, 11, 21, 1, 0, 0);
const T0 = now;
let day = new Day(cfg);
day.start(now);

function fmt(ms) {
  const s = Math.floor(ms / 1000);
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}
const rel = () => fmt(now - T0);

function tag(a) {
  switch (a.type) {
    case 'urge': {
      let s = `  ${rel()} >> 进入摩擦卡  站点=${a.site}  已走神${Math.round(a.distractMs / 1000)}s`;
      if (a.needIntent) s += '  【还没声明块】';
      if (a.intent) s += `  任务=「${a.intent}」`;
      return s;
    }
    case 'remind':
      return `  ${rel()} >> 提醒 L${a.level}  已走神${Math.round(a.distractMs / 1000)}s${a.blocking ? '  (阻止阶段)' : ''}`;
    case 'block':
      return `  ${rel()} >> 阻止 stage${a.stage}  站点=${a.site}`;
    case 'returned':
      return `  ${rel()} OK 回到专注（走神 ${Math.round(a.distractMs / 1000)}s）`;
    case 'away':
      return `  ${rel()} .. 判定离开 PC（暂停计时，不算走神）`;
    case 'back':
      return `  ${rel()} .. 回到 PC（离开 ${Math.round(a.awayMs / 1000)}s）`;
    case 'breakEnd':
      return `  ${rel()} .. 休息结束，回到专注态`;
    case 'silenceEnd':
      return `  ${rel()} .. 静默结束`;
    case 'blockSettled': {
      const s = a.summary;
      return `  ${rel()} ## 块结算：专注 ${(s.focusMs / 60000).toFixed(1)}min / 走神 ${Math.round(s.distractMs / 1000)}s`
        + ` → 赚 ${Math.round(s.earnedBreakMs / 60000)}min 休息  (${s.reason})`;
    }
    case 'targetReached':
      return `  ${rel()} .. 到达目标时长 ${Math.round(a.focusMs / 60000)}min（可用休息额度 ${Math.round((a.creditTotalMs || 0) / 60000)}min）`;
    case 'restStart':
      return `  ${rel()} .. 开始用额度休息（还剩 ${Math.round((a.creditLeftMs || 0) / 60000)}min，期间不提醒）`;
    case 'restEnd':
      return `  ${rel()} .. 额度用完${a.releasedMs ? `，释放 ${Math.round(a.releasedMs / 60000)}min` : ''}`;
    case 'restPrompt':
      return `  ${rel()} ?? 回到工作：还剩 ${Math.round((a.creditLeftMs || 0) / 60000)}min，问是否继续工作`;
    case 'thrash': {
      const top = (a.sites || []).slice(0, 2).map((s) => `${s.site}×${s.n}`).join(' ');
      return `  ${rel()} ⚠ 频繁切换：${Math.round(a.windowMs / 1000)}s 内 ${a.count} 次`
        + `（平均每 ${Math.round(a.avgDwellMs / 1000)}s） ${top}`;
    }
    default:
      return `  ${rel()} ?? ${a.type}`;
  }
}

function feed(j) {
  const acts = day.tick(now, j);
  for (const a of acts) console.log(tag(a));
  return acts;
}

function jFor(url, idleMs) {
  const j = url ? judge({ process: 'msedge', title: '' }, { url, title: '' }, cfg)
                : judge({ process: 'windowsterminal', title: '' }, null, cfg);
  return applyIdle(j, idleMs || 0, cfg);
}

/** 专注 N 秒 */
function focus(sec) {
  for (let i = 0; i < sec; i++) { now += 1000; feed(jFor(null, 0)); }
}
/** 停在某个 URL N 秒 */
function stay(url, sec) {
  for (let i = 0; i < sec; i++) { now += 1000; feed(jFor(url, 0)); }
}
/** 在几个页面之间来回切，每拍换一个（演示 V4-7） */
function flipPages(urls, ticks) {
  for (let i = 0; i < ticks; i++) {
    now += 1000;
    feed(jFor(urls[i % urls.length], 0));
  }
}
/** 离开 PC N 秒（前台是终端，空闲） */
function away(sec) {
  const idle = cfg.idleAwayMs;
  for (let i = 0; i < sec; i++) { now += 1000; feed(jFor(null, idle)); }
}
/** 静默推进（休息/静默中） */
function idle(sec) {
  for (let i = 0; i < sec; i++) { now += 1000; feed(jFor(null, 0)); }
}

function hr(title) { console.log(`\n--- ${title} ---`); }

// ---------------- 内置演示 ----------------
function demo() {
  console.log('=== Focus Guard v2 逻辑层演示（虚拟时钟）===');
  console.log(`配置：块 ${cfg.blockMinMs / 60000}–${cfg.blockMaxMs / 60000} 分钟，目标 ${cfg.blockTargetMs / 60000} 分钟`);
  console.log(`      额度起征 ${cfg.restStartMs / 60000} 分钟，单块上限 ${cfg.creditsCapMs / 60000} 分钟，宽限 ${cfg.urgeGraceMs / 1000}s`);
  console.log('休息额度（专注 <25 分钟为 0）：'
    + [25, 45, 60, 75, 90].map(t => `${t}→${Math.round(breakMinutes(t))}`).join('  ') + '（分钟）');

  hr('1. 常开之后还没声明块，就开了 B 站（关键：这里也有强制力）');
  stay('https://www.bilibili.com/', 3);
  console.log('  ↑ 先弹「先声明你要做什么」，同时开始计时');
  stay('https://www.bilibili.com/', 45);
  console.log('  ↑ 不给理由也不声明块 → 提醒逐级升压 → 触发阻止（收走浏览器）');
  console.log('  ↑ 还原窗口也会每 10 秒再被收走一次（blockRepeatMs）');

  hr('2. 声明一个块');
  const r = day.beginBlock(now, '把 v2 决策记录写完');
  console.log(`  ${rel()} ## 块开始：「${r.block.intent}」`);

  hr('3. 专注 20 分钟');
  focus(1200);
  const st = day.getStatus(now);
  console.log(`  ${rel()} 状态：专注 ${(st.block.focusMs / 60000).toFixed(1)}min，满足最小时长=${st.block.minOk}`);

  hr('3b. 在白名单里来回切页面（判定上算专注，但什么都没读进去）');
  flipPages(['https://docs.example.com/a', 'https://docs.example.com/b'], 10);
  console.log('  ↑ 连换 10 拍 → 120 秒窗口内累计到 8 次，触发「频繁切换」提醒（V4-7，只提醒不干预）');
  console.log('  ↑ 口径：120 秒窗口内累计 8 次切换。这是一次性抖一下，之后会自己沉下去');

  hr('4. 切到 B 站 → 立即进入摩擦卡（宽限 0.5 秒）');
  stay('https://www.bilibili.com/', 2);
  console.log('  ↑ 模拟器按 1 秒步进，所以第 2 拍就弹；真机是 400ms 轮询 + 事件驱动，实际约 0.5~0.9 秒');
  console.log('  ↑ 误点链接就弹窗的问题由宽限兜住，宽限可在设置里调');

  hr('5. 摩擦卡上显示的是任务声明，不是「你走神了」');
  console.log(`  ↑ 当前块声明：「${day.current.intent}」`);

  hr('6. 写下「为什么想去」');
  day.setUrge('想看比赛结果');
  console.log(`  ${rel()} 用户输入：想看比赛结果`);

  hr('7. 持续走神 58 秒：提醒升级 → 触发阻止 → 10 秒后再强制');
  stay('https://www.bilibili.com/', 58);

  hr('8. 回到专注，再专注 25 分钟（块总专注 45 分钟）');
  focus(1500);

  const st9 = day.getStatus(now);
  hr('9. 专注到 45 分钟 → 自动攒到休息额度');
  console.log(`  ${rel()} 专注 ${(st9.block.focusMs / 60000).toFixed(1)}min，可用额度 ${Math.round(st9.creditLeftMs / 60000)}min`);
  console.log('  ↑ 不到 25 分钟额度恒为 0；超过后按非线性函数发放（不需要点任何按钮）');

  hr('10. 切到 B 站：有额度就静默吸收，完全不提醒');
  stay('https://www.bilibili.com/', 60);
  console.log('  ↑ 这 1 分钟在刷视频，程序一声不吭（额度在减少，且不计入走神时长）');

  hr('11. 回到工作 → 问「还剩多少休息，是否继续工作」');
  focus(5);

  hr('12. 继续刷，把额度全部刷完 → 额度耗尽');
  stay('https://www.bilibili.com/', 620);
  console.log('  ↑ 额度一归零，立刻恢复升级阶梯：提醒 → 阻止');

  hr('13. 结束这一块：剩余额度释放，不继承');
  const s1 = day.settleBlock(now, 'manual');
  console.log(`  ${rel()} 块结算：专注 ${(s1.focusMs / 60000).toFixed(1)}min，额度共 ${Math.round(s1.creditTotalMs / 60000)}min，释放 ${Math.round(s1.creditLeftMs / 60000)}min`);
  console.log(`  ${rel()} 新块从 0 开始攒（不继承）`);

  hr('14. 新块 + 离开电脑 6 分钟（前台是终端、无键鼠输入）');
  const r2 = day.beginBlock(now, '继续写阶段 2');
  console.log(`  ${rel()} ## 块开始：「${r2.block.intent}」`);
  focus(300);
  const beforeAway = day.current.focusMs;
  away(360);
  console.log(`  ↑ 离开期间专注时长 ${(beforeAway / 60000).toFixed(1)}min → ${(day.current.focusMs / 60000).toFixed(1)}min（不增长），也不算走神`);

  hr('14b. 新块专注 5 分钟就想结束 → 被拒绝（不到最小时长）');
  const s2 = day.settleBlock(now, 'manual');
  console.log(`  ${rel()} 结算结果：${s2 ? '通过（异常）' : '被拒绝，需走摩擦流程'}`);

  hr('15. 收工');
  const sum = day.end(now, '演示结束');
  console.log(`\n=== 当日小结 ===`);
  console.log(`  总时长 ${(sum.durationMs / 60000).toFixed(1)}min，专注 ${(sum.focusMs / 60000).toFixed(1)}min，走神 ${(sum.distractMs / 1000).toFixed(0)}s，离开 ${(sum.awayMs / 1000).toFixed(0)}s`);
  console.log(`  块数 ${sum.blockCount}，走神段 ${sum.episodes.length}，额度 ${Math.round(sum.creditTotalMs / 60000)}min，已用 ${Math.round(sum.creditUsedMs / 60000)}min`);
  for (const ep of sum.episodes) {
    console.log(`  · 走神 ${(ep.durationMs / 1000).toFixed(0)}s @ ${ep.site}  理由=${ep.urge || '(未写)'}  任务=「${ep.blockIntent}」`);
  }
  console.log('\n=== 演示结束 ===');
  console.log('如果以上行为符合预期，说明阶段 1 逻辑层可用，可以进入阶段 2。');
}

// ---------------- 交互模式 ----------------
function interactive() {
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const help = `
命令（虚拟时钟，回车执行）：
  s <分钟>          专注 N 分钟
  d <秒> [url]      停在分心站 N 秒（默认 bilibili.com）
  b <秒>            回到专注 N 秒
  i <声明>          开始一个块并声明任务
  w <一句话>        提交「为什么想去」
  k <分钟>          兑换休息
  x                 结束当前块
  a <秒>            模拟离开 PC N 秒
  z <分钟> <理由>   静默 N 分钟
  t                 看状态
  e                 收工并打小结
  q                 退出
`;
  console.log(help);
  const ask = () => rl.question('> ', (line) => {
    const [cmd, ...rest] = line.trim().split(/\s+/);
    const arg = rest.join(' ');
    try {
      switch (cmd) {
        case 's': focus(Math.max(1, +arg) * 60); break;
        case 'b': focus(Math.max(1, +arg)); break;
        case 'd': {
          const sec = Math.max(1, parseInt(rest[0] || '10', 10));
          const url = rest[1] || 'https://www.bilibili.com/';
          stay(url, sec); break;
        }
        case 'i': {
          const r = day.beginBlock(now, arg || '');
          console.log(r.ok ? `  块开始：「${r.block.intent || '(空声明)'}」` : `  失败：${r.reason}`);
          break;
        }
        case 'w': day.setUrge(arg); console.log('  已记录理由'); break;
        case 'k': {
          const rb = day.startRest(now);
          console.log('  ' + (rb.ok ? `进入休息，还剩 ${(rb.creditLeftMs / 60000).toFixed(1)}min` : '被拒：' + rb.reason));
          break;
        }
        case 'x': {
          const s = day.settleBlock(now, 'manual');
          console.log(s
            ? `  结算：专注 ${(s.focusMs / 60000).toFixed(1)}min，额度 ${(s.creditTotalMs / 60000).toFixed(1)}min（释放 ${(s.creditLeftMs / 60000).toFixed(1)}min）`
            : '  结算被拒：没有块，或还没到最小时长（真机会走摩擦流程）');
          break;
        }
        case 'a': away(Math.max(1, +arg)); break;
        case 'z': {
          const mins = Math.max(1, parseInt(rest[0] || '15', 10));
          const reason = rest.slice(1).join(' ') || '开会';
          day.silence(now, mins * 60000, reason);
          console.log(`  静默 ${mins} 分钟：${reason}`);
          break;
        }
        case 't': console.log('  ' + JSON.stringify(day.getStatus(now))); break;
        case 'e': {
          const sum = day.end(now, '收工');
          console.log(`  总 ${(sum.durationMs / 60000).toFixed(1)}min 专注 ${(sum.focusMs / 60000).toFixed(1)}min 走神 ${(sum.distractMs / 1000).toFixed(0)}s 块 ${sum.blockCount} 赚 ${(sum.earnedMs / 60000).toFixed(1)}min`);
          break;
        }
        case 'q': rl.close(); return;
        case 'h': case '?': console.log(help); break;
        default: console.log('  未知命令，h 看帮助');
      }
    } catch (e) {
      console.log('  出错：' + e.message);
    }
    ask();
  });
  ask();
}

if (process.argv.includes('-i')) interactive();
else demo();
