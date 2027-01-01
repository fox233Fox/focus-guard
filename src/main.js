// Focus Guard v2 - 主程序（集成层）
// 串联：扩展上报(HTTP) + 前台/空闲检测(PowerShell) + 判定(judge) + 日层(day) + 块层(block) + 落库(store) + UI
//
// v2 与 v1 的结构差别（见 docs/decisions-focus-guard-v2.md）：
//   · 拆掉 `if (session.active)` 总闸 → 常开监督（V2-4）
//   · session 状态机 → 日层 Day + 块层 Block（V2-7/V2-8）
//   · 首次走神弹「进入摩擦卡」而不是提醒卡（V2-10/V2-16）
//   · 阻止 stage1 优先让扩展精确切回目标标签（修 F2）
//   · 结束/退出/改配置三道摩擦（V2-22）

const { app, Tray, Menu, nativeImage, BrowserWindow, ipcMain, screen, powerMonitor } = require('electron');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { getForegroundWindow } = require('./foreground');
const { judge, applyIdle, BROWSER_PROCESSES } = require('./judge');
const { Day } = require('./day');
const { Store } = require('./store');
const { focusWindowByPid, minimizeWindowsByPid, lockWorkstation } = require('./win32');
const { loadConfig, saveConfig, CONFIG_VERSION } = require('./config');
const { diffConfig, isWeakening, PHRASES, closingSpec } = require('./friction');
const {
  buildCommand, syncAutostart, buildTaskCommand, splitCommand, TASK_TIME,
  setScheduledTask, getScheduledTask, hasAutoStartFlag,
} = require('./autostart');
const { stopWorker: stopPsWorker, getMode: getDetectMode } = require('./foreground');
const { detectRemote, stopWorker: stopSessionWorker } = require('./session');
const { dayKeyOf: clockDayKeyOf, dayBoundaryAt: clockDayBoundaryAt, shouldAutoBlock } = require('./clock');
const { normalizeSiteList } = require('./whitelist');

// 检测粒度：常驻 PowerShell 单次往返 6~20ms，400ms 轮询 CPU 占用约 2%，
// 换来「切到分心站几乎立刻被抓到」。扩展上报事件还会额外触发一次立即轮询。
const POLL_MS = 400;
const SAVE_EVERY_MS = 60000;   // 定时落盘，崩溃也不丢当天数据

// V7：计划任务（每天 00:05 / 登录 / 解锁）拉起时带 --auto-start → 只驻留托盘
const AUTO_START = hasAutoStartFlag(process.argv) || process.env.FG_AUTO_START === '1';

let activePort = 17651;
let cfgPath = '';

// ---- 运行时状态 ----
let tray = null;
let pollTimer = null;
let saveTimer = null;
let store = null;
let day = null;
let dayId = 0;
let CFG = {};
let lastTab = null;            // 扩展上报的当前活动标签页
// V4-5：扩展连接状态。扩展没连上时判定是 unknown，必须让用户看见，
// 否则他会以为「程序在监督」，实际上什么也识别不了。
let lastReportAt = 0;          // 最后一次收到 /report 的时间（0 = 从未收到）
let lastReportLogAt = 0;
let extNoTabSince = 0;         // 连续「拿不到标签页」的起点
let extWarnedAt = 0;           // 上次弹「扩展未连接」提示的时间
let lastTargetPid = 0;         // 最近一个专注窗口 pid（阻止兜底用）
let lastDistractPid = 0;
let lastTargetTabId = 0;       // 最近一个专注标签 tabId（修 F2 用）
let lastJudgment = { state: 'focus', away: false };
let lastSavedAt = 0;

// ---- V6：跨天 / 自动开块 / 远程会话 ----
let pendingAutoBlock = false;   // 等待键鼠活动后自动开块
let autoBlockWaitSince = 0;     // 等待起点：只有这之后的新输入才算「真的开始干活」
let currentDayKey = '';         // 当前日层对应的本地日期
let lastPollAt = 0;             // 上一次轮询时刻（检测时间跳跃）
let frozenAt = 0;               // 系统挂起时刻（powerMonitor suspend）
let remoteActive = false;       // 是否处于入站远程桌面会话中
let remoteStartedAt = 0;
let remotePaused = false;       // 远程结束后的暂停态（等用户手动重新开始）
let remoteWasSupervising = false; // 远程开始前是否在监督（决定结束后是否显示暂停态）
let remoteLastCheckAt = 0;      // 远程检测节流（2 秒一次）
let remoteFailCount = 0;
let remoteFailWarnedAt = 0;

// 窗口句柄
const W = {
  main: null, urge: null, reminder: null, breakWin: null,
  confirm: null, summary: null, settings: null, history: null, restWin: null, whitelist: null,
};

// 扩展指令队列（同一时刻只挂一条）
let pendingCmd = null;
let cmdSeq = 1;
const acks = new Map();        // id -> {ok, err, at}

// 摩擦流程状态（放主进程，关窗再开会接着算，不能靠重开窗口重置计时）
let friction = null;           // {kind, cooldownMs, startedAt, changes, nextCfg, reason}
let cdTimer = null;
let pendingConfig = null;      // 等待摩擦确认的新配置

// ---------- 数据目录 ----------
function dataDir() {
  const d = path.join(app.getPath('userData'), 'data');
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  return d;
}
// 日志同时写文件：用户在 GUI 里看不到控制台，出问题要能拿到证据
let logStream = null;
let logPath = '';
function log(msg) {
  const line = msg;
  try { console.log(line); } catch (e) {}
  try {
    if (!logStream) {
      logPath = path.join(dataDir(), 'focus-guard.log');
      try {
        if (fs.existsSync(logPath) && fs.statSync(logPath).size > 2 * 1024 * 1024) {
          fs.renameSync(logPath, logPath + '.old');
        }
      } catch (e) {}
      logStream = fs.createWriteStream(logPath, { flags: 'a' });
    }
    logStream.write(`[${new Date().toISOString()}] ${line}\n`);
  } catch (e) { /* 日志失败绝不影响主流程 */ }
}

// ---------- 通用窗口 ----------
function makeWin(opts) {
  const w = new BrowserWindow(Object.assign({
    show: false, resizable: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  }, opts));
  return w;
}

// ---- 窗口就绪投递 ----
// 修 bug：原来 createXxxWin() 之后立刻 webContents.send()，但 loadFile 是异步的，
// 首次 send 发生在渲染进程还没注册 ipcRenderer.on 之前 → 消息直接丢掉。
// 用户看到的就是「卡片弹出来了，但上面没有输入框」。
function markWinReady(win) {
  if (!win || win.isDestroyed()) return;
  win._pageReady = true;
  if (win._lastPush) {
    try { win.webContents.send(win._lastPush.channel, win._lastPush.payload); } catch (e) {}
  }
}

function pushWhenReady(win, channel, payload) {
  win._lastPush = { channel, payload };
  if (win._pageReady) {
    try { win.webContents.send(channel, payload); } catch (e) {}
  }
}

function attachReady(win) {
  win.webContents.on('did-finish-load', () => markWinReady(win));
  win.on('closed', () => { win._pageReady = false; win._lastPush = null; });
  return win;
}

/**
 * 关窗时清引用，但**只清自己那一份**。
 * 直接写 `W.x.on('closed', () => { W.x = null; })` 有竞态：
 * 'closed' 是延后派发的，如果这中间已经建了新的同名窗口，
 * 旧窗口的 closed 回调会把新窗口的引用一起清掉，后续操作就全落到空对象上。
 */
function onClosedClear(win, key) {
  win.on('closed', () => {
    win._pageReady = false;
    win._lastPush = null;
    if (W[key] === win) W[key] = null;
  });
}

/** 等页面能画了再显示，避免白屏一闪 */
function showCard(win) {
  if (!win || win.isDestroyed()) return;
  const doShow = () => {
    if (win.isDestroyed() || win.isVisible()) return;
    positionTopCenter(win);
    win.showInactive();   // 不抢前台，避免自己弹窗被判定成「回到专注」
  };
  if (win._pageReady) doShow();
  else win.once('ready-to-show', doShow);
}

// ---------- 进入摩擦卡（V2-10 / V2-16）----------
function createUrgeWin() {
  if (W.urge && !W.urge.isDestroyed()) return W.urge;
  W.urge = makeWin({
    width: 420, height: 390, frame: false, alwaysOnTop: true,
    transparent: true, skipTaskbar: true, hasShadow: false,
  });
  W.urge.loadFile(path.join(__dirname, 'ui', 'urge.html'));
  W.urge.setAlwaysOnTop(true, 'screen-saver');
  attachReady(W.urge);
  onClosedClear(W.urge, 'urge');
  return W.urge;
}

function showUrge(action) {
  const win = createUrgeWin();
  const st = day.getStatus(Date.now());
  const payload = {
    needIntent: !!action.needIntent,
    // V5-1：区分「用户自己点开始一个块」（可取消）和「无块走神时的声明卡」（不可取消）
    declare: action.mode === 'declare',
    site: action.site || '',
    distractMs: action.distractMs || 0,
    intent: st.block ? st.block.intent : '',
    creditsMs: st.creditsMs,
    prefill: action.prefill || '',
  };
  // V5-1：这张卡有两种用途，生命周期规则完全不同（见 _urgeMode 注释）。
  // 注意不能靠 needIntent 判断：无块走神时的压力卡也带 needIntent（要你先声明块）。
  _urgeMode = action.mode === 'declare' ? 'declare' : 'distract';
  pushWhenReady(win, 'urge-data', payload);
  showCard(win);
  log(`[URGE] 弹出进入摩擦卡 site=${payload.site} needIntent=${payload.needIntent} intent="${payload.intent}"`);
}

function positionTopCenter(win) {
  const wa = screen.getPrimaryDisplay().workAreaSize;
  const b = win.getBounds();
  win.setPosition(Math.floor((wa.width - b.width) / 2), Math.floor(wa.height * 0.18));
}

function hideUrge() {
  _urgeMode = '';
  if (W.urge && !W.urge.isDestroyed() && W.urge.isVisible()) W.urge.hide();
}

// 摩擦卡是「状态」而不是「一次性事件」（V3-11）。
// 旧实现只在 urge 动作触发时弹一次；用户回车 / 换页面 / 自己关掉之后，
// 只要还停在摸鱼页，卡片就再也不回来了 —— 等于提醒被用户自己按没了。
let _lastUrgeKey = '';
// V5-1：摩擦卡的两种用途
//   'distract' → 走神压力卡：只要还在走神就一直在（V3-11）
//   'declare'  → 「开始一个块」的声明卡：不是走神提醒，不能因为「当前前台是专注应用」
//                就被下面这条规则收掉。否则在休息窗口里点「开始一个块」，卡片会在
//                400ms 内被程序自己关掉，用户根本没机会写这一块要做什么。
let _urgeMode = '';

function syncUrgeCard(j) {
  if (!day || !day.supervising) { hideUrge(); return; }
  const st = day.getStatus(Date.now());

  // 声明卡自己管自己：只有「新块真的开起来了」才收起
  if (_urgeMode === 'declare') {
    if (st.block) hideUrge();
    return;
  }

  // V5-1：休息窗口 / 块内休息 / 静默期间，走神压力一律不出现
  if (st.onBreak || st.silenced) { hideUrge(); return; }

  // V8：切页/页面加载时扩展会短暂拿不到标签页（unknown）。
  // 这时保持现状，不要把卡片收起再弹一次 —— 旧实现会连走神计时一起清零。
  if (j && j.state === 'unknown') return;

  const distracting = j && j.state === 'distract' && !j.away;
  if (!distracting) { hideUrge(); _lastUrgeKey = ''; return; }

  const b = day.current;
  const site = b ? (b.distractSite || '') : (j.site || '');
  const distractMs = b ? (b.distractStart ? Date.now() - b.distractStart : 0) : st.nbDistractMs;
  const payload = {
    needIntent: !b,
    site,
    distractMs,
    intent: b ? b.intent : '',
    creditsMs: st.creditLeftMs,
    prefill: b ? '' : (CFG.lastIntent || ''),
  };

  const win = createUrgeWin();
  const visible = !win.isDestroyed() && win.isVisible();
  // 每 400ms 轮询，只在「秒数/站点/额度/模式」变化时才推，避免刷屏
  const key = [payload.needIntent, site, Math.floor(distractMs / 1000), Math.floor(payload.creditsMs / 60000)].join('|');
  if (visible && key === _lastUrgeKey) return;
  _lastUrgeKey = key;
  pushWhenReady(win, 'urge-data', payload);
  showCard(win);
}

/** 「回去继续」= 真的把我送回工作，而不是只把卡片关掉 */
async function returnToWork() {
  const b = day && day.current;
  // ① 有任务声明且目标也在浏览器 → 切回目标标签
  if (b && b.intent && lastTargetTabId && lastTargetPid === lastDistractPid) {
    if (await tryActivateTab(lastTargetTabId)) return true;
  }
  // ② 目标在别的程序 → 切过去
  if (lastTargetPid && lastDistractPid && lastTargetPid !== lastDistractPid) {
    if (await focusWindowByPid(lastTargetPid)) return true;
  }
  // ③ 没有可回的地方 → 把分心窗口收走
  if (lastDistractPid) {
    const n = await minimizeWindowsByPid(lastDistractPid);
    return n > 0;
  }
  return false;
}

// ---------- 持续走神提醒卡（沿用 v1）----------
function createReminderWin() {
  if (W.reminder && !W.reminder.isDestroyed()) return W.reminder;
  W.reminder = makeWin({
    width: 340, height: 200, frame: false, alwaysOnTop: true,
    transparent: true, skipTaskbar: true,
  });
  W.reminder.loadFile(path.join(__dirname, 'ui', 'reminder.html'));
  W.reminder.setAlwaysOnTop(true, 'screen-saver');
  attachReady(W.reminder);
  onClosedClear(W.reminder, 'reminder');
  return W.reminder;
}

let toastSeq = 0;

function showReminder(action) {
  // 真实走神提醒会作废所有「过 5 秒自动关」的 toast，避免 toast 把提醒关掉
  if ((action.distractMs || 0) > 0) toastSeq++;

  // 摩擦卡还在屏幕上：把压力显示进摩擦卡，不要再叠一张提醒卡
  // （叠上去会盖住输入框，用户根本没法写那句话）
  if ((action.distractMs || 0) > 0 && W.urge && !W.urge.isDestroyed() && W.urge.isVisible()) {
    const st = day.getStatus(Date.now());
    pushWhenReady(W.urge, 'urge-data', {
      needIntent: !st.block,
      declare: _urgeMode === 'declare',
      site: action.site || '',
      distractMs: action.distractMs,
      intent: st.block ? st.block.intent : '',
      creditsMs: st.creditsMs,
      level: action.level,
      pulse: true,
    });
    log(`[REMIND] L${action.level} 压力显示在摩擦卡内（走神 ${Math.round(action.distractMs / 1000)}s）`);
    return;
  }

  const win = createReminderWin();
  pushWhenReady(win, 'reminder-update', {
    distractMs: action.distractMs,
    site: action.site,
    level: action.level,
    // toast 自带文案优先，否则用配置里的提醒文案
    text: action.text || CFG.remindText || '你走神了，请及时回到',
    intent: action.intent || '',
    blocking: !!action.blocking,
  });
  showCard(win);
  log(`[REMIND] L${action.level} 已走神 ${Math.round((action.distractMs || 0) / 1000)}s${action.blocking ? '（阻止阶段）' : ''}`);
}

/** 一次性提示卡（到达目标时长 / 块满结算），几秒后自动关，不干扰后续提醒 */
function toast(text, intent, ms) {
  const my = ++toastSeq;
  showReminder({ distractMs: 0, site: '', level: 1, text, intent: intent || '', blocking: false });
  setTimeout(() => { if (toastSeq === my) hideReminder(); }, ms || 5000);
}

// ---------- V4-7：短时间来回切页面 ----------
// 只提醒 + 记录，不干预（用户明确要求）。抖动段本身由 Block.switchWatch 记进块小结。
function handleThrash(a) {
  const win = Math.round((a.windowMs || 0) / 1000);
  const avg = Math.round((a.avgDwellMs || 0) / 1000);
  const top = (a.sites || []).slice(0, 3)
    .map((s) => `${s.site} ×${s.n}`).join('  ');
  const msg = `⚠ ${win} 秒内切了 ${a.count} 次页面（平均每 ${avg} 秒一次）：${top}。两边都读不进去。`;

  log(`[THRASH] 本块第 ${a.n} 次频繁切换：${win}s 内 ${a.count} 次，平均停留 ${avg}s，站点 ${top}`);
  if (day) {
    day.log.push({
      t: Date.now(), type: 'thrash', count: a.count,
      windowMs: a.windowMs, avgDwellMs: a.avgDwellMs, sites: a.sites,
    });
  }
  toast(msg, day && day.current ? day.current.intent : '', 8000);
}

function hideReminder() {
  if (W.reminder && !W.reminder.isDestroyed() && W.reminder.isVisible()) W.reminder.hide();
}

// ---------- 休息倒计时窗 ----------
function createBreakWin() {
  if (W.breakWin && !W.breakWin.isDestroyed()) return W.breakWin;
  W.breakWin = makeWin({
    width: 300, height: 190, frame: false, alwaysOnTop: true,
    transparent: true, skipTaskbar: true,
  });
  W.breakWin.loadFile(path.join(__dirname, 'ui', 'break.html'));
  W.breakWin.setAlwaysOnTop(true, 'screen-saver');
  attachReady(W.breakWin);
  const wa = screen.getPrimaryDisplay().workAreaSize;
  W.breakWin.once('ready-to-show', () => {
    W.breakWin.setPosition(wa.width - 320, wa.height - 210);
    W.breakWin.showInactive();
  });
  onClosedClear(W.breakWin, 'breakWin');
  return W.breakWin;
}

/** 休息倒计时窗的载荷（V5-1：块内额度休息 / 块间休息窗口两种模式） */
function breakPayload(st) {
  return {
    leftMs: st.breakLeftMs,
    creditsMs: st.creditsMs,
    mode: st.restKind || 'block',
    totalMs: st.restKind === 'window' ? st.restTotalMs : st.creditTotalMs,
  };
}

// 倒计时窗每秒只需要一次刷新；但**必须**每秒刷一次 ——
// 旧实现只在「进入/离开休息」那一次调用 updateBreakWin()，窗口里的数字
// 永远停在刚弹出时的那一刻（用户看到的是一个不动的 14:00）。
let _lastBreakSec = -1;

function showBreakWin() {
  const win = createBreakWin();
  const st = day.getStatus(Date.now());
  const p = breakPayload(st);
  _lastBreakSec = Math.ceil(p.leftMs / 1000);
  pushWhenReady(win, 'break-update', p);
  if (win._pageReady && !win.isVisible()) win.showInactive();
}

function updateBreakWin() {
  if (!W.breakWin || W.breakWin.isDestroyed() || !W.breakWin.isVisible()) return;
  const st = day.getStatus(Date.now());
  const p = breakPayload(st);
  const sec = Math.ceil(p.leftMs / 1000);
  if (sec === _lastBreakSec) return;
  _lastBreakSec = sec;
  pushWhenReady(W.breakWin, 'break-update', p);
}

function hideBreakWin() {
  if (W.breakWin && !W.breakWin.isDestroyed() && W.breakWin.isVisible()) W.breakWin.hide();
}

// ---------- 休息回到工作的询问卡（V3-3）----------
function createRestWin() {
  if (W.restWin && !W.restWin.isDestroyed()) return W.restWin;
  W.restWin = makeWin({
    width: 400, height: 230, frame: false, alwaysOnTop: true,
    transparent: true, skipTaskbar: true, hasShadow: false,
  });
  W.restWin.loadFile(path.join(__dirname, 'ui', 'rest.html'));
  W.restWin.setAlwaysOnTop(true, 'screen-saver');
  attachReady(W.restWin);
  onClosedClear(W.restWin, 'restWin');
  return W.restWin;
}

function showRestPrompt(action) {
  const win = createRestWin();
  pushWhenReady(win, 'rest-data', {
    creditLeftMs: action.creditLeftMs || 0,
    intent: action.intent || '',
  });
  showCard(win);
  log(`[REST] 回到工作，还剩 ${Math.round((action.creditLeftMs || 0) / 60000)} 分钟额度，询问是否继续工作`);
}

function hideRestWin() {
  if (W.restWin && !W.restWin.isDestroyed() && W.restWin.isVisible()) W.restWin.hide();
}

// ---------- 摩擦确认窗 ----------
function createConfirmWin() {
  if (W.confirm && !W.confirm.isDestroyed()) {
    // 复用已有窗口时必须确保它「真的看得见」：
    // 只 focus() 一个隐藏/最小化/被压在后面的窗口 = 用户眼里什么都没发生。
    try {
      if (W.confirm.isMinimized()) W.confirm.restore();
      if (!W.confirm.isVisible()) W.confirm.show();
      W.confirm.setAlwaysOnTop(true, 'screen-saver');
      W.confirm.moveTop();
      W.confirm.focus();
    } catch (e) { log(`[FRICTION] 复用确认窗失败：${e.message}`); }
    return W.confirm;
  }
  W.confirm = makeWin({
    width: 460, height: 460, alwaysOnTop: true, skipTaskbar: true,
  });
  W.confirm.loadFile(path.join(__dirname, 'ui', 'confirm.html'));
  W.confirm.setAlwaysOnTop(true, 'screen-saver');
  attachReady(W.confirm);
  W.confirm.once('ready-to-show', () => {
    if (!W.confirm || W.confirm.isDestroyed()) return;
    W.confirm.center();
    W.confirm.show();
    W.confirm.moveTop();
    W.confirm.focus();
  });
  // 任何时候被压下去，重新置顶（避免用户以为「点了没反应」）
  W.confirm.on('show', () => { try { W.confirm.moveTop(); } catch (e) {} });
  onClosedClear(W.confirm, 'confirm');
  return W.confirm;
}

function pushConfirmData() {
  if (!friction) return;
  const now = Date.now();
  const leftMs = Math.max(0, friction.startedAt + friction.cooldownMs - now);
  const payload = {
    title: friction.title,
    desc: friction.desc,
    changes: friction.changes || [],
    phrase: PHRASES[friction.phraseKey] || '',
    leftMs,
    askReason: !!friction.askReason,
  };
  if (W.confirm && !W.confirm.isDestroyed()) {
    W.confirm.webContents.send('confirm-data', payload);
  }
}

function startFriction(spec) {
  const replaced = friction ? friction.kind : '';
  friction = Object.assign({
    cooldownMs: 60000,
    changes: [],
    askReason: false,
  }, spec);
  friction.startedAt = Date.now();
  log(`[FRICTION] 打开确认窗：${friction.kind}（冷却 ${Math.round(friction.cooldownMs / 1000)}s）`
    + (replaced && replaced !== friction.kind ? `，替换掉未完成的 ${replaced}` : ''));
  createConfirmWin();
  setTimeout(pushConfirmData, 300);
  if (cdTimer) clearInterval(cdTimer);
  cdTimer = setInterval(() => {
    if (!friction) { clearInterval(cdTimer); cdTimer = null; return; }
    const leftMs = Math.max(0, friction.startedAt + friction.cooldownMs - Date.now());
    if (W.confirm && !W.confirm.isDestroyed()) {
      W.confirm.webContents.send('confirm-tick', { leftMs });
    }
    if (leftMs === 0 && cdTimer) { clearInterval(cdTimer); cdTimer = null; }
  }, 500);
}

function cancelFriction() {
  friction = null;
  if (cdTimer) { clearInterval(cdTimer); cdTimer = null; }
  // 关键：先把引用清掉再关窗。
  // 旧写法 close() 之后靠 'closed' 事件把 W.confirm 置 null，
  // 这中间如果又开一次确认窗，会拿到一个正在销毁的窗口 → focus() 一个将死窗口 →
  // 什么都不显示，用户看到的就是「点退出没反应」。
  const w = W.confirm;
  W.confirm = null;
  if (w && !w.isDestroyed()) w.close();
}

// ---------- 小结窗 ----------
function createSummaryWin(summary, title) {
  if (W.summary && !W.summary.isDestroyed()) W.summary.close();
  W.summary = makeWin({ width: 440, height: 600, skipTaskbar: true });
  W.summary.loadFile(path.join(__dirname, 'ui', 'summary.html'));
  W.summary.once('ready-to-show', () => {
    W.summary.webContents.send('summary-data', summary);
    W.summary.webContents.send('summary-title', title || '块结算');
    W.summary.center();
    W.summary.show();
  });
  onClosedClear(W.summary, 'summary');
}

// ---------- 设置 / 历史 ----------
function createSettingsWin() {
  if (W.settings && !W.settings.isDestroyed()) { W.settings.focus(); return W.settings; }
  W.settings = makeWin({ width: 560, height: 780 });
  W.settings.loadFile(path.join(__dirname, 'ui', 'settings.html'));
  W.settings.once('ready-to-show', () => {
    W.settings.webContents.send('settings-data', CFG);
    W.settings.center();
    W.settings.show();
  });
  onClosedClear(W.settings, 'settings');
  return W.settings;
}

function createHistoryWin() {
  if (W.history && !W.history.isDestroyed()) { W.history.focus(); return W.history; }
  W.history = makeWin({ width: 520, height: 700 });
  W.history.loadFile(path.join(__dirname, 'ui', 'history.html'));
  W.history.once('ready-to-show', () => {
    const list = store ? store.recentDays(14) : [];
    W.history.webContents.send('history-data', list);
    W.history.center();
    W.history.show();
  });
  onClosedClear(W.history, 'history');
  return W.history;
}

// ---------- V8：永久白名单管理 ----------
function createWhitelistWin() {
  if (W.whitelist && !W.whitelist.isDestroyed()) { W.whitelist.focus(); return W.whitelist; }
  W.whitelist = makeWin({ width: 520, height: 640 });
  W.whitelist.loadFile(path.join(__dirname, 'ui', 'whitelist.html'));
  W.whitelist.once('ready-to-show', () => {
    pushWhitelistData();
    W.whitelist.center();
    W.whitelist.show();
  });
  onClosedClear(W.whitelist, 'whitelist');
  return W.whitelist;
}

function pushWhitelistData() {
  if (!W.whitelist || W.whitelist.isDestroyed()) return;
  W.whitelist.webContents.send('wl-data', {
    sites: (CFG.targetSites || []).slice(),
    currentDomain: (lastTab && lastTab.url) ? extractDomain(lastTab.url) : '',
  });
}

// ---------- 主控制界面 ----------
function createMainWin(show = true) {
  if (W.main && !W.main.isDestroyed()) {
    if (show) { W.main.show(); W.main.focus(); }
    return W.main;
  }
  W.main = makeWin({ width: 460, height: 560 });
  W.main.loadFile(path.join(__dirname, 'ui', 'main.html'));
  W.main.once('ready-to-show', () => {
    pushMainStatus();
    if (show) {
      W.main.center();
      W.main.show();
    }
  });
  W.main.on('close', (e) => {
    if (!W.main._reallyQuit) { e.preventDefault(); W.main.hide(); }
  });
  onClosedClear(W.main, 'main');
  return W.main;
}

function pushMainStatus() {
  if (!W.main || W.main.isDestroyed() || !day) return;
  const st = day.getStatus(Date.now());
  st.remote = remoteActive;
  st.remoteSince = remoteActive ? remoteStartedAt : 0;
  st.remotePaused = remotePaused;
  st.pendingAutoBlock = pendingAutoBlock;
  st.autoBlockWaitSince = autoBlockWaitSince;
  // V4-5：把扩展连接状态一起给界面，没连上时必须显眼
  st.ext = {
    connected: !!lastReportAt,
    lastReportAt,
    noTab: !!extNoTabSince,
    url: (lastTab && lastTab.url) ? lastTab.url : '',
  };
  W.main.webContents.send('main-status', st);
}

// ---------- 配置应用 ----------
function applyConfig(newCfg) {
  // 界面回传的配置可能丢了版本号，补上，避免下次启动误触发迁移
  newCfg.configVersion = CONFIG_VERSION;
  CFG = newCfg;
  saveConfig(cfgPath, newCfg);
  invalidateEffCfg();
  if (day) day.reconfigure(newCfg);
  if (!CFG.remotePause && remoteActive) endRemoteState(Date.now(), '设置关闭远程检测');
  if (W.whitelist && !W.whitelist.isDestroyed()) pushWhitelistData();
  syncAutostartIfNeeded();
  log('[CONFIG] 已保存并生效');
  updateTray();
  pushMainStatus();
}

let autostartCmd = '';
let autostartFailed = false;

/** 期望的计划任务登记结果（与 getScheduledTask 的返回格式一致） */
function expectedTaskLine(taskCmd) {
  const { exe, args } = splitCommand(taskCmd);
  return `ok|${exe}|${args}`;
}

/**
 * V7：计划任务同步（每天 00:05 补跑 / 登录 / 解锁）。
 * 用 config 里记的 autostartTaskApplied 走快速路径，避免每次启动都碰计划任务。
 */
async function syncTaskAutostart(want) {
  if (process.env.FG_DISABLE_AUTOSTART === '1') return;
  const taskCmd = buildTaskCommand(autostartCmd);
  if (want && CFG.autostartTaskApplied === taskCmd) {
    log('[AUTOSTART] 计划任务已是最新，跳过');
    return;
  }
  if (!want && !CFG.autostartTaskApplied) {
    log('[AUTOSTART] 计划任务未启用，跳过');
    return;
  }
  try {
    const ok = await setScheduledTask(want ? taskCmd : '');
    if (want) {
      const now = ok ? await getScheduledTask() : null;
      const landed = now === expectedTaskLine(taskCmd);
      if (landed) {
        log(`[AUTOSTART] 已写入计划任务（每天 ${TASK_TIME} / 登录 / 解锁）`);
      } else {
        log(`[AUTOSTART] ⚠ 计划任务写入失败：${now || '读回为空'}（可能被权限或安全软件拦截）`);
      }
      CFG.autostartTaskApplied = landed ? taskCmd : '';
    } else {
      log(ok ? '[AUTOSTART] 已移除计划任务' : '[AUTOSTART] ⚠ 计划任务移除失败');
      CFG.autostartTaskApplied = '';
    }
    saveConfig(cfgPath, CFG);
  } catch (e) {
    log(`[AUTOSTART] 计划任务同步失败：${e.message}`);
  }
}

async function syncAutostartIfNeeded() {
  // 测试/CI 环境禁止碰注册表（写 Run 项是不可逆的机器状态变更）
  if (process.env.FG_DISABLE_AUTOSTART === '1') {
    log('[AUTOSTART] 已由 FG_DISABLE_AUTOSTART 禁用，跳过');
    return;
  }
  const want = !!CFG.autostart;
  // ---- 注册表 Run 项 ----
  try {
    // ---- V4-2 快速路径：正常开机 0 次 PowerShell 调用 ----
    // 旧实现每次启动都要「读注册表 → 不一致就写 → 再读确认」，最多 3 次 spawn，
    // 而开机时 PowerShell 冷启动每次 1~3 秒，全压在窗口显示之前。
    // 现在用 config 里记的 autostartApplied 比对期望命令：一致就直接跳过。
    if (want && CFG.autostartApplied === autostartCmd) {
      log('[AUTOSTART] 已是最新，跳过注册表读取');
      autostartFailed = false;
    } else if (!want && !CFG.autostartApplied) {
      log('[AUTOSTART] 未启用，跳过注册表读取');
      autostartFailed = false;
    } else {
      const r = await syncAutostart(autostartCmd, want);
      if (r.changed) {
        log(`[AUTOSTART] ${want ? '已写入注册表 Run 项' : '已移除'}`);
      } else if (want && r.now !== autostartCmd) {
        // 想开但没写成：最常见原因是权限/安全软件拦截，必须让用户看见
        log('[AUTOSTART] ⚠ 写入失败：开机自启未生效（可能被权限或安全软件拦截）');
        autostartFailed = true;
      } else {
        autostartFailed = false;
      }
      // 记下「实际落盘的命令」，下次开机直接走快速路径
      const landed = want ? r.now : null;
      CFG.autostartApplied = (landed === autostartCmd) ? autostartCmd : '';
      saveConfig(cfgPath, CFG);
    }
  } catch (e) {
    log(`[AUTOSTART] 同步失败：${e.message}`);
    autostartFailed = true;
  }
  // ---- V7：计划任务（每天 00:05 / 登录 / 解锁） ----
  try {
    await syncTaskAutostart(want);
  } catch (e) {
    log(`[AUTOSTART] 计划任务同步失败：${e.message}`);
  }
}

// ---------- 白名单 ----------
function extractDomain(url) {
  try { return new URL(url).hostname; } catch (e) { return ''; }
}

// 判定用的配置：永久白名单（config）+ 本块临时放行（block.tempSites）。
// 缓存一份，块切换/配置变更时 invalidate，避免每 400ms 重建对象。
let _effCfg = null;
function invalidateEffCfg() { _effCfg = null; }
function effectiveCfg() {
  if (_effCfg) return _effCfg;
  const temp = (day && day.current) ? day.current.tempSites : null;
  if (!temp || !temp.length) { _effCfg = CFG; return _effCfg; }
  _effCfg = Object.assign({}, CFG, { targetSites: CFG.targetSites.concat(temp) });
  return _effCfg;
}

/**
 * 「这是工作，放行此站」（V4-4）。
 * 默认只对**当前块**生效，块结束自动失效；想永久放行请去设置面板（那里会走降级摩擦）。
 * 这样既不会卡住真的要用工作站的场景，也不会一键把 B 站永久拉白。
 * @param {string} [note] 为什么放行（进块小结，用于复盘）
 */
function whitelistCurrentSite(note) {
  if (!lastTab || !lastTab.url || !/^https?:/.test(lastTab.url)) {
    log('[WL] 当前无有效网页标签页');
    return { ok: false, reason: 'noTab' };
  }
  const domain = extractDomain(lastTab.url);
  if (!domain) return { ok: false, reason: 'noDomain' };

  if (CFG.targetSites.includes(domain)) {
    log(`[WL] ${domain} 已在永久白名单`);
    hideUrge();
    hideReminder();
    return { ok: true, scope: 'permanent' };
  }

  const b = day && day.current;
  if (!b) {
    // 没有块（刚收工/刚结束）→ 只能落到永久白名单
    CFG.targetSites.push(domain);
    saveConfig(cfgPath, CFG);
    if (day) day.reconfigure(CFG);
    invalidateEffCfg();
    log(`[WL] 没有进行中的块，已把 ${domain} 加入永久白名单`);
    hideUrge();
    hideReminder();
    return { ok: true, scope: 'permanent' };
  }

  b.allowSite(domain, note, Date.now());
  invalidateEffCfg();
  log(`[WL] 本块临时放行 ${domain}${note ? `（${note}）` : ''}（块结束后自动失效）`);

  // 立刻结束本段走神
  if (b.distractStart) day.tick(Date.now(), { state: 'focus', away: false });
  hideUrge();
  hideReminder();
  return { ok: true, scope: 'block' };
}

function unwhitelistSite(domain) {
  CFG.targetSites = CFG.targetSites.filter((s) => s !== domain);
  saveConfig(cfgPath, CFG);
  if (day) day.reconfigure(CFG);
  invalidateEffCfg();
  log(`[WL] 已从白名单移除 ${domain}`);
  updateTray();
}

// ---------- 扩展指令通道（修 F2）----------
function queueCommand(cmd) {
  cmd.id = cmdSeq++;
  cmd.ts = Date.now();
  pendingCmd = cmd;
  return cmd.id;
}

function nextCmd() {
  if (!pendingCmd) return null;
  if (Date.now() - pendingCmd.ts > 6000) { pendingCmd = null; return null; }
  const c = pendingCmd;
  pendingCmd = null;
  return c;
}

/** 让扩展切回目标标签；等 ack，超时返回 false */
function tryActivateTab(tabId, timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (!tabId) { resolve(false); return; }
    const id = queueCommand({ type: 'activateTab', tabId });
    const timer = setTimeout(() => {
      acks.delete(id);
      resolve(false);
    }, timeoutMs);
    const iv = setInterval(() => {
      const a = acks.get(id);
      if (!a) return;
      clearInterval(iv); clearTimeout(timer);
      acks.delete(id);
      resolve(!!a.ok);
    }, 120);
  });
}

// ---------- 动作处理 ----------
async function handleAction(a) {
  switch (a.type) {
    case 'urge':
      showUrge(a);
      break;

    case 'remind':
      showReminder(a);
      break;

    case 'returned':
      hideUrge();
      hideReminder();
      log(`[FOCUS] 回到专注（走神 ${Math.round(a.distractMs / 1000)}s）`);
      break;

    case 'away':
      log('[AWAY] 判定离开 PC，暂停计时');
      break;

    case 'back':
      log(`[AWAY] 回到 PC（离开 ${Math.round(a.awayMs / 1000)}s）`);
      break;

    case 'breakEnd':
      hideBreakWin();
      log('[BREAK] 休息结束，回到专注态');
      break;

    case 'restStart': {
      // 有额度 → 静默吸收，不提醒（V3-2）
      hideUrge();
      hideReminder();
      log(`[REST] 开始用额度休息，还剩 ${Math.round((a.creditLeftMs || 0) / 60000)} 分钟（期间不提醒）`);
      break;
    }

    case 'restEnd':
      hideBreakWin();
      log(`[REST] 额度用完${a.exhausted ? '（耗尽）' : `（释放 ${Math.round((a.releasedMs || 0) / 60000)} 分钟）`}`);
      break;

    // V5-1：块间休息窗口到点 → 提醒回来（这是「休息时间到了之后才提醒」的唯一入口）
    case 'restOver': {
      hideBreakWin();
      _wasOnBreak = false;
      const mins = Math.round((a.restMs || 0) / 60000);
      log(`[REST] 休息结束（${mins} 分钟），恢复判定与提醒`);
      toast(`休息结束（${mins} 分钟）。回来专注吧：点「开始一个块」写一句这一块要做什么。`,
        CFG.lastIntent || '', 9000);
      updateTray();
      pushMainStatus();
      break;
    }

    case 'restPrompt':
      showRestPrompt(a);
      break;

    case 'thrash':
      handleThrash(a);
      break;

    case 'silenceEnd':
      log('[SILENCE] 静默结束');
      break;

    case 'pauseRemind': {
      // V8：暂停监督期间定期提醒（默认 30 分钟），不催促、不强制
      const mins = Math.round((a.elapsedMs || 0) / 60000);
      const step = Math.round((a.stepMs || CFG.pauseRemindMs || 1800000) / 60000);
      log(`[PAUSE] 已暂停 ${mins} 分钟，提醒是否回到监管状态（每 ${step} 分钟一次）`);
      toast(`已暂停 ${mins} 分钟：要不要回到监管状态？点「继续监督」恢复（当前块接着计时）。`,
        CFG.lastIntent || '', 8000);
      break;
    }

    case 'targetReached':
      log(`[BLOCK] 到达目标时长 ${Math.round(a.focusMs / 60000)}min，可用休息额度 ${Math.round((a.creditTotalMs || 0) / 60000)}min`);
      toast(
        `到目标了：已专注 ${Math.round(a.focusMs / 60000)} 分钟，可用休息额度 ${Math.round((a.creditTotalMs || 0) / 60000)} 分钟`,
        day.current ? day.current.intent : ''
      );
      break;

    case 'block':
      await handleBlock(a);
      break;

    case 'blockSettled': {
      const s = a.summary;
      invalidateEffCfg();   // 块结束（自动/超时）：临时放行失效
      saveDay();
      log(`[BLOCK] 结算：专注 ${(s.focusMs / 60000).toFixed(1)}min，额度 ${Math.round((s.creditTotalMs || 0) / 60000)}min（已释放 ${Math.round((s.creditLeftMs || 0) / 60000)}min）(${s.reason})`);
      s.restHandedMs = handOverRest(s, s.reason);
      if (s.reason === 'manual') {
        createSummaryWin(s, '块结算');
      } else if (s.reason === 'max') {
        // 到最大时长：轻提示，不弹大窗
        toast(s.restHandedMs > 0
          ? `这一块已满 ${Math.round(day.cfg.blockMaxMs / 60000)} 分钟，已结算：现在开始休息 ${Math.round(s.restHandedMs / 60000)} 分钟`
          : `这一块已满 ${Math.round(day.cfg.blockMaxMs / 60000)} 分钟，已结算`,
          s.intent);
      }
      updateTray();
      pushMainStatus();
      break;
    }
  }
}

async function handleBlock(a) {
  if (a.stage === 2) {
    log('[BLOCK] ⚡ 锁屏强制冷静');
    hideUrge();
    hideReminder();
    await lockWorkstation();
    return;
  }
  if (a.stage !== 1) return;

  const noBlock = !!a.noBlock;
  log(`[BLOCK] ⚡ stage1${a.repeat ? '（再次强制）' : ''}${noBlock ? ' 无块' : ''} @ ${a.site}`);

  let ok = false;
  const browserPid = lastDistractPid;
  const targetPid = lastTargetPid;
  // 目标在「另一个程序」里（终端/编辑器），才值得切过去；
  // 目标就在浏览器里时，切进程等于没切，必须切标签。
  const targetInOtherApp = targetPid && browserPid && targetPid !== browserPid;

  // ① 有任务声明且目标也在浏览器 → 让扩展精确切回目标标签（修 F2）
  // 开启 blockWholeBrowser 后跳过这一步：目标在同一个 Edge 里时直接最小化整个浏览器。
  if (CFG.blockWholeBrowser && !targetInOtherApp) {
    log('[BLOCK] 已开启强制最小化：跳过切回目标标签');
  }
  if (!CFG.blockWholeBrowser && !noBlock && lastTargetTabId && !targetInOtherApp) {
    ok = await tryActivateTab(lastTargetTabId);
    log(ok
      ? `[BLOCK] 扩展已切回目标标签 tabId=${lastTargetTabId}`
      : `[BLOCK] 扩展切标签失败（tabId=${lastTargetTabId}），转下一招`);
  }

  // ② 目标在别的程序 → 切过去
  if (!ok && targetInOtherApp) {
    ok = await focusWindowByPid(targetPid);
    log(ok ? `[BLOCK] Win32 已切回目标程序 pid=${targetPid}` : '[BLOCK] Win32 切窗口失败，转下一招');
  }

  // ③ 没有可切的目标（或都失败了）→ 把分心窗口收走
  //    无块状态走的就是这一招：没有任务声明就没有「该回到哪」，只能收走。
  if (!ok && browserPid) {
    const n = await minimizeWindowsByPid(browserPid);
    log(`[BLOCK] 已最小化 ${n} 个分心窗口`);
    ok = n > 0;
  }

  // ④ 最后兜底：强制置顶提醒卡
  if (!ok) {
    forceReminderFront();
    log('[BLOCK] 所有强制方式失败，改用强制置顶提醒兜底');
  } else {
    hideReminder();
  }
  log(`[BLOCK] 强制结果：${ok ? '已把注意力拉走' : '只能靠置顶提醒（切标签/切窗口/最小化都失败）'}`
    + `  browserPid=${browserPid} targetPid=${targetPid} targetTab=${lastTargetTabId}`);
}

function forceReminderFront() {
  const win = createReminderWin();
  if (!win || win.isDestroyed()) return;
  const wa = screen.getPrimaryDisplay().workAreaSize;
  const b = win.getBounds();
  win.setPosition(Math.floor((wa.width - b.width) / 2), Math.floor((wa.height - b.height) / 2));
  win.setAlwaysOnTop(true, 'screen-saver');
  win.show();
  win.focus();
  win.flashFrame(true);
}

function isOwnWindowFocused() {
  for (const w of [W.urge, W.reminder, W.confirm, W.breakWin, W.restWin, W.summary, W.main, W.settings, W.history, W.whitelist]) {
    if (w && !w.isDestroyed() && w.isFocused()) return true;
  }
  return false;
}

// ---------- 落盘 ----------
function saveDay() {
  if (!day || !store) return;
  try {
    dayId = store.saveDay(day.getSummary(Date.now()), dayId || undefined);
    lastSavedAt = Date.now();
  } catch (e) {
    log(`[STORE] 保存失败：${e.message}`);
  }
}

// ---------- 轮询 ----------
/**
 * V4-5：扩展连接状态跟踪。
 * 连续 15 秒拿不到标签页就提示一次，之后每 5 分钟再提一次。
 * 必须让用户知道「现在监督是失效的」，否则他会以为程序在管事，实际什么都识别不了。
 */
function trackExtension(j) {
  if (!j || j.reason !== 'noTab') {
    extNoTabSince = 0;
    return;
  }
  const now = Date.now();
  if (!extNoTabSince) extNoTabSince = now;
  if (now - extNoTabSince < 15000) return;
  if (now - extWarnedAt < 5 * 60000) return;
  extWarnedAt = now;
  const msg = lastReportAt
    ? `扩展已断开（最后上报 ${Math.round((now - lastReportAt) / 1000)} 秒前）：识别不到当前网页，监督暂时失效`
    : '扩展从未连上：识别不到当前网页。请在 edge://extensions 加载 extension 文件夹并点刷新';
  log(`[EXT] ⚠ ${msg}`);
  toast(msg, day && day.current ? day.current.intent : '');
}

let pollRunning = false;
// 硬开关：无头测试里直接关掉，连已经排上的定时器也不再执行（见 _debug.setPolling）
let pollingEnabled = true;
let pollPending = false;
let pollDebounce = null;

/** 事件驱动：扩展上报新标签页时立刻判一次，不等下一个轮询周期 */
function schedulePoll(delay = 0) {
  if (pollDebounce) return;
  pollDebounce = setTimeout(() => { pollDebounce = null; poll(); }, delay);
}

async function poll() {
  if (!pollingEnabled) return;
  if (pollRunning) { pollPending = true; return; }
  pollRunning = true;
  try {
    await pollOnce();
  } catch (e) {
    log(`[POLL] 异常：${e && e.message}`);
  } finally {
    pollRunning = false;
    if (pollPending) { pollPending = false; schedulePoll(0); }
  }
}

async function pollOnce() {
  const now = Date.now();
  // V6：先处理睡眠/挂起造成的时间跳跃，再检查跨天（顺序不能反）
  handleTimeGap(now);
  lastPollAt = now;
  if (!day) return;
  rolloverDayIfNeeded(now);
  await checkRemote(now);
  if (remoteActive) {
    // 远程期间不判定、不计时：只刷新界面，等远程结束
    updateTray();
    pushMainStatus();
    return;
  }

  let fw = null;
  try { fw = await getForegroundWindow(); } catch (e) { /* 忽略 */ }
  if (!fw) {
    poll._misses = (poll._misses || 0) + 1;
    if (day) day.skipTo(now);
    return;
  }
  if (poll._misses) {
    poll._misses = 0;
    if (day) day.skipTo(now);
  }

  // V6：启动/跨天/唤醒后，等到「等待起点之后」的第一次键鼠输入才自动开块
  maybeAutoBlock(fw, now);

  // 自己的窗口在前台：沿用上次判定，避免自己弹窗被当成「回到专注」
  if (isOwnWindowFocused()) {
    const acts = day.tick(now, lastJudgment);
    for (const a of acts) await handleAction(a);
    syncUrgeCard(lastJudgment);
    trackExtension(lastJudgment);
    return;
  }

  const raw = judge(fw, lastTab, effectiveCfg());
  const j = applyIdle(raw, fw.idleMs, CFG);
  lastJudgment = j;
  trackExtension(j);

  const proc = (fw.process || '').toLowerCase();
  // 不要把「自己」当成目标窗口。
  // 之前 focus-guard 自己的窗口被判成「非浏览器 → 专注」，于是 lastTargetPid
  // 变成了自己的 pid；阻止时 Win32 就反复把焦点抢回自己身上，既没意义又干扰操作。
  const isSelf = (fw.pid === process.pid);
  if (j.state === 'focus' && fw.pid && !isSelf) {
    lastTargetPid = fw.pid;
    // 记录「目标标签」：只有前台确实是浏览器时才更新
    if (BROWSER_PROCESSES.has(proc) && lastTab && lastTab.tabId) {
      lastTargetTabId = lastTab.tabId;
    }
  } else if (j.state === 'distract' && fw.pid) {
    lastDistractPid = fw.pid;
  }

  const acts = day.tick(now, j);
  for (const a of acts) await handleAction(a);

  if (j.detail !== poll._last) {
    const stamp = new Date().toLocaleTimeString('zh-CN');
    const st = day.getStatus(Date.now());
    const tag = st.onBreak ? '(休息中) ' : '';
    log(`[${stamp}] ${tag}${j.state === 'distract' ? '走神' : '专注'}  —  ${j.detail}`);
    poll._last = j.detail;
  }

  if (st_onBreakChanged()) {
    // V5-1：休息窗口 / 块内休息两种模式都要能开、也能关
    if (day.getStatus(Date.now()).onBreak) showBreakWin();
    else hideBreakWin();
  }
  // 倒计时每秒刷新（updateBreakWin 内部按秒去重）——
  // 旧实现只在「进入/离开休息」那一次调用，窗口里的数字永远停在弹出那一刻。
  updateBreakWin();

  // 只要判定还是走神，摩擦卡必须在屏幕上（不管用户按过什么键、换过什么页）
  syncUrgeCard(j);

  updateTray();
  pushMainStatus();
}

let _wasOnBreak = false;
function st_onBreakChanged() {
  // 只有「显式休息」才弹倒计时窗：
  //   · 块内显式休息（V3-5）
  //   · 块间休息窗口（V5-1，结算后自动进入）
  // 被动吸收额度时不打扰用户（V3-2）。
  const st = day && day.getStatus(Date.now());
  const cur = !!(st && st.onBreak && (st.restKind === 'window' || (day.current && day.current.state === 'rest')));
  if (cur !== _wasOnBreak) { _wasOnBreak = cur; return true; }
  return false;
}

// ---------- HTTP（扩展上报 + 指令）----------
function startServer() {
  const basePort = CFG.port || 17651;
  let attempt = 0;

  const tryListen = (port) => {
    const server = http.createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

      if (req.url === '/ping' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true, name: 'focus-guard', v: 2,
          supervising: day ? day.supervising : false,
          paused: day ? !!day.paused : false,
          onBreak: day ? day.getStatus(Date.now()).onBreak : false,
          // V4-5：暴露扩展连接状态，便于外部自检
          lastReportAt: lastReportAt || 0,
          extNoTab: !!extNoTabSince,
          lastUrl: (lastTab && lastTab.url) ? lastTab.url : '',
          ts: Date.now(),
        }));
        return;
      }

      if (req.url === '/command' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, cmd: nextCmd() }));
        return;
      }

      if (req.url === '/ack' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          try {
            const j = JSON.parse(body);
            if (j && j.id) acks.set(j.id, { ok: !!j.ok, err: j.err || '', at: Date.now() });
          } catch (e) {}
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }

      if (req.url === '/report' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(body); } catch (e) {}
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'badBody', cmd: nextCmd() }));
            return;
          }
          const prev = lastTab;
          lastTab = parsed;
          const now = Date.now();
          const firstEver = !lastReportAt;
          lastReportAt = now;
          extNoTabSince = 0;   // 上报恢复 → 解除「扩展未连接」
          // 第一次连上、或距上次记录超过 1 分钟才打一行，避免刷屏
          if (firstEver || now - lastReportLogAt > 60000) {
            lastReportLogAt = now;
            log(`[EXT] 扩展上报：${lastTab && lastTab.url ? lastTab.url : '(无 url)'}`);
          }
          // 标签页变化 → 立刻判一次，不等下一个轮询周期
          if (!prev || prev.url !== lastTab.url || prev.tabId !== lastTab.tabId) {
            schedulePoll(0);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          // 顺路把待执行指令带回去
          res.end(JSON.stringify({ ok: true, cmd: nextCmd() }));
        });
        return;
      }

      res.writeHead(404); res.end();
    });

    server.on('error', (e) => {
      if (e.code === 'EADDRINUSE' && attempt < 9) {
        attempt++;
        log(`[HTTP] 端口 ${port} 被占用，尝试 ${basePort + attempt}...`);
        tryListen(basePort + attempt);
      } else {
        log(`[HTTP] 启动失败：${e.message}`);
      }
    });

    server.listen(port, '127.0.0.1', () => {
      activePort = port;
      log(`[HTTP] http://127.0.0.1:${port}（扩展会自动扫描发现）`);
    });
  };

  tryListen(basePort);
}

// ---------- 托盘 ----------
const ICON_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
function createTray() {
  const icon = nativeImage.createFromBuffer(Buffer.from(ICON_1PX, 'base64'));
  tray = new Tray(icon);
  tray.setToolTip('Focus Guard');
  updateTray();
}

function fmtMs(ms) {
  const s = Math.floor((ms || 0) / 1000);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function updateTray() {
  if (!tray || !day) return;
  const st = day.getStatus(Date.now());
  let statusLabel;
  if (remoteActive) statusLabel = '🛰 远程暂停中（不计专注）';
  else if (remotePaused) statusLabel = '⏸ 远程已结束（等你重新开始）';
  else if (st.paused) statusLabel = `⏸ 已暂停 ${fmtMs(st.pauseElapsedMs)}（每 ${Math.round((CFG.pauseRemindMs || 1800000) / 60000)} 分钟提醒一次）`;
  else if (!st.supervising) statusLabel = '○ 已收工（监督关闭）';
  else if (st.onBreak) statusLabel = `☕ 休息中 ${fmtMs(st.breakLeftMs)}`;
  else if (st.block && st.block.passiveRest) statusLabel = `☕ 额度休息中 ${fmtMs(st.creditLeftMs)} @ ${st.block.currentSite || '?'}`;
  else if (st.block && st.block.isDistracting) statusLabel = `● 走神中 ${fmtMs(st.block.distractMs)} @ ${st.block.currentSite || '?'}`;
  else if (st.block) statusLabel = `● 专注中 ${fmtMs(st.block.focusMs)} · 额度 ${Math.floor(st.creditLeftMs / 60000)}m`;
  else statusLabel = pendingAutoBlock ? '○ 等待键鼠活动后自动开块' : '○ 待声明块';

  // V4-5：扩展没连上时，托盘第一眼就要看出来「监督是失效的」
  if (extNoTabSince) statusLabel = `⚠ 扩展未连接 · ${statusLabel}`;

  const wlItems = CFG.targetSites && CFG.targetSites.length
    ? [
        { label: '── 白名单 ──', enabled: false },
        ...CFG.targetSites.map((s) => ({ label: `移除 ${s}`, click: () => unwhitelistSite(s) })),
        { type: 'separator' },
      ]
    : [{ label: '白名单为空（浏览器网页默认全判走神）', enabled: false }, { type: 'separator' }];

  const blockItems = [];
  if (st.supervising) {
    if (st.onBreak) {
      blockItems.push({ label: '提前结束休息（余额作废）', click: () => endRestNow() });
      // V5-1：休息窗口里想直接开工 → 剩余休息作废，不偷偷留到下一块
      if (st.restKind === 'window') {
        blockItems.push({ label: '开始一个块（放弃剩余休息）…', click: () => promptStartBlock() });
      }
    } else if (st.block) {
      blockItems.push({
        label: st.block.canSettle ? '结束这一块（结算）' : '结束这一块（未到最小时长）…',
        click: () => settleCurrent('manual'),
      });
    } else {
      blockItems.push({ label: '开始一个块…', click: () => promptStartBlock() });
    }
    if (!st.onBreak && st.creditLeftMs > 0) {
      blockItems.push({
        label: `开始休息（还剩 ${Math.floor(st.creditLeftMs / 60000)} 分钟）`,
        click: () => startRest(),
      });
    }
    blockItems.push({ type: 'separator' });
    blockItems.push({ label: '静默 15 分钟…', click: () => promptSilence() });
    blockItems.push({ label: '暂停监督（休息 / 临时任务）', click: () => pauseDay() });
    blockItems.push({
      label: st.workDone ? '收工（今天已达标，免抄写）…' : '收工（未达标，需抄写）…',
      click: () => requestDayEnd(),
    });
  } else {
    blockItems.push({ label: st.paused ? '继续监督' : '重新开始监督', click: () => resumeDay() });
  }

  tray.setContextMenu(Menu.buildFromTemplate([
    { label: statusLabel, enabled: false },
    { label: '显示主界面', click: () => createMainWin() },
    { type: 'separator' },
    ...blockItems,
    { type: 'separator' },
    {
      label: (day && day.current && day.current.tempSites.length)
        ? `本块已临时放行：${day.current.tempSites.join(', ')}`
        : '把当前标签页临时放行（本块有效）',
      click: () => whitelistCurrentSite(),
    },
    { label: '永久白名单管理…', click: () => createWhitelistWin() },
    { label: '设置...', click: () => createSettingsWin() },
    { label: '历史...', click: () => createHistoryWin() },
    { type: 'separator' },
    ...wlItems,
    { label: st.workDone ? '退出（今天已达标，免抄写）' : '退出（需抄写确认）', click: () => requestQuit() },
  ]));
  tray.setToolTip(statusLabel);
}

// ---------- V6：跨天 / 自动开块 / 远程会话 ----------

/** 当前本地日期 key（日切点见 CFG.dayBoundaryHour，默认 0 = 本地时间 00:00） */
function dayKeyOf(now) {
  return clockDayKeyOf(now, CFG.dayBoundaryHour);
}

/** 最近一次日切点的时间戳（旧日结束 / 新日开始用） */
function dayBoundaryAt(now) {
  return clockDayBoundaryAt(now, CFG.dayBoundaryHour);
}

/**
 * 睡眠/挂起造成的时间跳跃：gap 不计入任何活动计时。
 * 正常轮询间隔是 400ms，超过 60 秒的间隔一律视为挂起/时间跳变。
 */
function handleTimeGap(now) {
  if (!day) return;
  const base = frozenAt || lastPollAt;
  if (!base) return;
  const gap = now - base;
  if (gap < 60000) return;
  log(`[GAP] 检测到时间跳跃 ${Math.round(gap / 1000)} 秒，跳过这段计时`);
  day.shiftTime(now, gap);
  frozenAt = 0;
  if (pendingAutoBlock) autoBlockWaitSince = now;
}

/**
 * 跨天：自动结束旧日并保存历史，再开新日。
 * 新日不自动开块（除非关掉了「检测到键鼠活动才开块」），等键鼠活动触发。
 */
function rolloverDayIfNeeded(now) {
  const key = dayKeyOf(now);
  if (!currentDayKey) { currentDayKey = key; return false; }
  if (key === currentDayKey) return false;
  const boundary = dayBoundaryAt(now);
  try {
    day.end(boundary, '跨天自动收工');
    saveDay();
    invalidateEffCfg();
  } catch (e) {
    log(`[DAY] 跨天保存失败：${e && e.message}`);
  }
  log(`[DAY] 跨天：旧日已保存（${currentDayKey}），开始新的一天 ${key}`);
  dayId = 0;
  day = new Day(CFG);
  currentDayKey = key;
  if (CFG.superviseOnBoot && !remoteActive) day.start(boundary);
  remotePaused = false;
  pendingAutoBlock = !remoteActive && !!CFG.superviseOnBoot && !!CFG.autoStartBlock
    && !!CFG.autoBlockRequireActivity && process.env.FG_NO_BOOT_BLOCK !== '1';
  autoBlockWaitSince = now;
  hideUrge();
  hideReminder();
  hideBreakWin();
  hideRestWin();
  updateTray();
  pushMainStatus();
  return true;
}

/** V6：入站远程桌面检测（节流 2 秒）。远程中暂停监督，时间记成 remote 段、不计专注 */
async function checkRemote(now) {
  if (!CFG.remotePause) {
    if (remoteActive) endRemoteState(now, '设置已关闭远程检测');
    return;
  }
  if (now - remoteLastCheckAt < 2000) return;
  remoteLastCheckAt = now;
  const rs = await detectRemote();
  if (!rs) {
    remoteFailCount++;
    // 连续失败：退避 30 秒再试，别每 2 秒重启一次 PowerShell
    if (remoteFailCount >= 3) remoteLastCheckAt = now + 30000;
    if (remoteFailCount >= 3 && now - remoteFailWarnedAt > 10 * 60000) {
      remoteFailWarnedAt = now;
      log('[REMOTE] ⚠ WTS 会话检测不可用，远程检测暂时失效');
      toast('远程会话检测不可用（WTS API 失败）：远程期间可能仍会计时', '', 8000);
    }
    return;
  }
  remoteFailCount = 0;
  if (rs.remote && !remoteActive) beginRemoteState(now, rs);
  else if (!rs.remote && remoteActive) endRemoteState(now, '远程会话结束');
}

function beginRemoteState(now, rs) {
  remoteActive = true;
  remotePaused = false;
  remoteWasSupervising = !!day.supervising;
  remoteStartedAt = now;
  day.beginRemote(now);
  if (day.supervising) day.pause(now, '远程会话');
  pendingAutoBlock = false;
  hideUrge();
  hideReminder();
  hideBreakWin();
  hideRestWin();
  const names = ((rs && rs.sessions) || [])
    .filter((s) => s.state === 0).map((s) => s.name).join(', ');
  log(`[REMOTE] 检测到入站远程会话（${names || 'RDP'}）：暂停监督，这段时间不计专注`);
  toast('远程会话中：监督已暂停，这段时间不计专注', CFG.lastIntent || '', 6000);
  updateTray();
  pushMainStatus();
}

function endRemoteState(now, reason) {
  if (!remoteActive) return;
  remoteActive = false;
  remotePaused = remoteWasSupervising;
  remoteWasSupervising = false;
  remoteStartedAt = 0;
  const seg = day.endRemote(now);
  if (seg) {
    log(`[REMOTE] ${reason}：本次远程 ${Math.round(seg.durationMs / 60000)} 分钟（不计专注），保持暂停`);
  } else {
    log(`[REMOTE] ${reason}：保持暂停`);
  }
  toast('远程会话结束：监督保持暂停，点「重新开始监督」', '', 6000);
  updateTray();
  pushMainStatus();
}

/** V6：等待起点之后出现过键鼠输入 → 自动开块（复用上次任务，没有则弹声明卡） */
function maybeAutoBlock(fw, now) {
  if (!pendingAutoBlock || !day || !day.supervising || day.current) return;
  const st = day.getStatus(now);
  if (st.onBreak) return;
  if (!fw) return;
  const ready = shouldAutoBlock({
    pending: pendingAutoBlock,
    waitSince: autoBlockWaitSince,
    now,
    idleMs: fw.idleMs,
    hasBlock: !!day.current,
    onBreak: st.onBreak,
  });
  if (!ready) return;   // 还没有新的输入
  pendingAutoBlock = false;
  if (CFG.lastIntent) {
    const r = startBlock(CFG.lastIntent);
    if (r.ok) {
      log(`[DAY] 检测到键鼠活动，自动开块（复用上次任务）：「${CFG.lastIntent}」`);
      toast(`已用上次任务开块：${CFG.lastIntent}`, CFG.lastIntent, 4000);
    }
  } else {
    log('[DAY] 检测到键鼠活动，但没有上次任务，弹出声明卡');
    setTimeout(() => promptStartBlock(), 300);
  }
}

// ---------- 会话操作 ----------
function startBlock(intent) {
  if (!day) return { ok: false, reason: 'noDay' };
  const r = day.beginBlock(Date.now(), intent || '');
  if (r.ok) {
    pendingAutoBlock = false;
    // V5-1：休息窗口期间开新块 → 剩余休息作废（与块内额度同一套语义，绝不继承）
    const rel = day.endRestWindow(Date.now());
    if (rel && rel.releasedMs > 0) {
      hideBreakWin();
      log(`[REST] 开新块，剩余休息 ${Math.round(rel.releasedMs / 60000)} 分钟作废`);
      toast(`新块已开始，剩余 ${Math.round(rel.releasedMs / 60000)} 分钟休息作废`,
        String(intent || '').trim(), 5000);
    }
    invalidateEffCfg();   // 新块：临时放行列表从空开始
    // 记住这次的任务：下次开机自动开块时直接复用，省掉一次输入
    const clean = String(intent || '').trim();
    if (clean && CFG.lastIntent !== clean) {
      CFG.lastIntent = clean;
      saveConfig(cfgPath, CFG);
    }
    hideUrge();
    hideReminder();
    log(`[BLOCK] 开始：「${r.block.intent || '(空声明)'}」`);
    updateTray();
    pushMainStatus();
  }
  return r;
}

function promptStartBlock() {
  // 复用摩擦卡：needIntent 模式，并预填上次的任务
  showUrge({
    needIntent: true, site: '', distractMs: 0,
    prefill: CFG.lastIntent || '', mode: 'declare',
  });
}

/**
 * 结束当前块。
 * V3-4：不到最小时长不许正常结束 —— 走摩擦流程（写理由 + 冷却 + 抄写）。
 * @returns {object|null} summary 或 null（被拒 / 走摩擦）
 */
function settleCurrent(reason = 'manual', force = false, silent = false) {
  if (!day || !day.current) return null;
  const s = day.settleBlock(Date.now(), reason, force);
  if (!s) {
    const info = day.settleBlockInfo(Date.now());
    if (info) {
      log(`[BLOCK] 拒绝结束：已专注 ${Math.round(info.focusMs / 60000)} 分钟，未到最小时长 ${Math.round(info.minMs / 60000)} 分钟`);
      startFriction({
        kind: 'settle',
        title: '这一块还不到最小时长',
        desc: `已专注 ${Math.round(info.focusMs / 60000)} 分钟，最少要 ${Math.round(info.minMs / 60000)} 分钟。`
          + `现在结束会作废这一块：不计入有效专注，休息额度一并释放。`,
        phraseKey: 'end',
        cooldownMs: CFG.endCooldownMs,
      });
    }
    return null;
  }
  hideRestWin();
  hideBreakWin();
  invalidateEffCfg();   // 块结束：本块的临时放行一并失效
  saveDay();
  // V5-1：结算 = 开始休息。把这一块挣到的休息真正发下去，
  // 否则「结束这一块去休息」会把人直接丢进无块状态的升级阶梯里。
  s.restHandedMs = handOverRest(s, reason);
  if (!silent) createSummaryWin(s, '块结算');
  updateTray();
  pushMainStatus();
  return s;
}

/**
 * V5-1：把结算时挣到、还没花掉的休息转成「块间休息窗口」。
 *
 * 旧行为：额度随块一起被释放 —— 结算后既没有块（无块状态立即升级）、
 * 也没有任何休息时间，用户看到「14 分钟休息额度」却一秒都不能用。
 * 新行为：额度原封不动变成休息窗口，窗口内完全不判定、不提醒；
 * 窗口结束才恢复提醒（用户要求「应该是 14 分钟到了之后才冒出来」）。
 *
 * 不发放的情形：作废块（discarded）、从休息回去工作（restToWork）、收工（dayEnd）。
 * @returns {number} 实际发放的休息毫秒数（0 = 没发放）
 */
function handOverRest(s, reason) {
  if (!day || !s) return 0;
  if (reason === 'discarded' || reason === 'restToWork' || reason === 'dayEnd') return 0;
  const ms = Math.max(0, Math.round(s.creditLeftMs || 0));
  if (ms <= 0) return 0;
  const r = day.startRestWindow(Date.now(), ms, 'settle');
  if (!r.ok) return 0;
  hideUrge();
  hideReminder();
  showBreakWin();
  updateBreakWin();
  log(`[REST] 结算 → 开始休息 ${Math.round(r.restMs / 60000)} 分钟`
    + `（期间完全不判定、不提醒；到点才恢复）`);
  return r.restMs;
}

/** 进入休息（额度按墙钟消耗，期间完全不提醒） */
function startRest() {
  const r = day.startRest(Date.now());
  if (r.ok) {
    hideUrge();
    hideReminder();
    hideRestWin();
    showBreakWin();
    saveDay();
    updateTray();
    pushMainStatus();
    log(`[REST] 进入休息，剩 ${Math.round(r.creditLeftMs / 60000)} 分钟`);
  } else {
    log(`[REST] 无法进入休息：${r.reason}`);
  }
  return r;
}

/** 提前结束休息：余额释放，不继承 */
function endRestNow() {
  // V5-1：块间休息窗口
  const rw = day.endRestWindow(Date.now());
  if (rw) {
    hideBreakWin();
    log(`[REST] 提前结束休息，作废 ${Math.round((rw.releasedMs || 0) / 60000)} 分钟`);
    updateTray();
    pushMainStatus();
    return rw;
  }
  const r = day.endRest(Date.now());
  if (r) {
    hideBreakWin();
    log(`[REST] 提前结束休息，释放 ${Math.round((r.releasedMs || 0) / 60000)} 分钟`);
    updateTray();
    pushMainStatus();
  }
}

function promptSilence() {
  // 直接静默 + 记理由（复用摩擦窗不划算，静默本身无害）
  day.silence(Date.now(), CFG.silenceMs, '托盘静默');
  log(`[SILENCE] 静默 ${CFG.silenceMs / 60000} 分钟`);
  updateTray();
}

// 收工（暂停监督）——V2-4：未开启是例外，需理由 + 冷却
function requestDayEnd() {
  if (!day || !day.supervising) return;
  // V5-2：摩擦分级 —— 今天已达标就免冷却免抄写，只留一句理由。
  // 3 分钟 + 抄写是给「还没到 25 分钟就想关」的人准备的半提醒半惩罚，
  // 不该让干了一整天的人在关电脑前再受一次。
  const done = day.workDoneToday();
  startFriction(closingSpec('dayEnd', done, CFG));
  log(`[FRICTION] 收工档位：${done ? '今天已达标 → 免冷却、免抄写' : '今天未达标 → 冷却 + 抄写'}`);
}

function doDayEnd(reason) {
  pendingAutoBlock = false;
  remotePaused = false;
  const sum = day.end(Date.now(), reason || '(未填)');
  saveDay();
  invalidateEffCfg();
  log(`[DAY] 收工，理由：${reason || '(未填)'}`);
  hideUrge();
  hideReminder();
  hideBreakWin();
  createSummaryWin(sum, '当日小结');
  updateTray();
  pushMainStatus();
}

/**
 * V8：暂停监督（用户主动，不是收工）。
 * 与「收工」的区别：不结束这一天、不结算当前块，只是冻结判定与计时；
 * 恢复后当前块接着计时。暂停期间完全不判定、不提醒，只每隔 pauseRemindMs
 * 提醒一次「已暂停多久，是否回到监管状态」。
 */
function pauseDay(reason = '手动暂停') {
  if (!day || !day.supervising || day.paused) return;
  pendingAutoBlock = false;
  day.pause(Date.now(), reason);
  hideUrge();
  hideReminder();
  hideBreakWin();
  hideRestWin();
  log(`[DAY] 暂停监督：${reason}（块与计时保留，恢复后接着算）`);
  updateTray();
  pushMainStatus();
}

function resumeDay() {
  if (remoteActive) {
    toast('远程会话中，暂不能恢复监督', '', 4000);
    return;
  }
  const wasPaused = !!(day && day.paused);
  remotePaused = false;
  pendingAutoBlock = false;
  day.resume(Date.now());
  invalidateEffCfg();
  log(`[DAY] 重新开始监督${wasPaused ? '（从暂停恢复，块接着计时）' : ''}`);
  updateTray();
  pushMainStatus();
}

function requestQuit() {
  log('[QUIT] 收到退出请求，打开抄写确认窗');
  // V5-2：同上 —— 达标后的退出不该再等 3 分钟抄写。
  const done = day ? day.workDoneToday() : false;
  startFriction(closingSpec('quit', done, CFG));
  log(`[FRICTION] 退出档位：${done ? '今天已达标 → 免冷却、免抄写' : '今天未达标 → 冷却 + 抄写'}`);
}

function doQuit() {
  log('[QUIT] 抄写通过，开始退出');
  try {
    if (day) { day.end(Date.now(), '(关闭程序)'); saveDay(); }
  } catch (e) {
    // 收尾失败绝不能影响退出本身
    log(`[QUIT] 退出前保存失败（不影响退出）：${e && e.message}`);
  }
  if (W.main) W.main._reallyQuit = true;
  // 兜底：万一某个窗口的 close 钩子把 quit 卡住，3 秒后强制结束进程。
  // 退出是用户明确要求的动作，不能被摩擦机制反过来锁死。
  setTimeout(() => {
    log('[QUIT] app.quit() 3 秒内未生效，强制结束进程');
    app.exit(0);
  }, 3000);
  app.quit();
}

// ---------- IPC ----------
// 渲染进程就绪握手：补投一次，兜住 did-finish-load 竞态
ipcMain.on('urge-ready', () => { if (W.urge && !W.urge.isDestroyed()) markWinReady(W.urge); });
ipcMain.on('reminder-ready', () => { if (W.reminder && !W.reminder.isDestroyed()) markWinReady(W.reminder); });
ipcMain.on('break-ready', () => {
  if (W.breakWin && !W.breakWin.isDestroyed()) markWinReady(W.breakWin);
  updateBreakWin();
});
ipcMain.on('confirm-ready', () => {
  if (W.confirm && !W.confirm.isDestroyed()) markWinReady(W.confirm);
  pushConfirmData();
});

ipcMain.on('urge-submit', (e, d) => {
  if (day && d && d.note) day.setUrge(d.note);
});

ipcMain.on('urge-back', async () => {
  // 真的切回工作，而不是只把卡片关掉；切不回去就留着卡（下一拍 syncUrgeCard 会补）
  const ok = await returnToWork();
  log(`[URGE] 选择回去继续：${ok ? '已切回工作窗口/标签' : '没有可切的目标，卡片保持显示'}`);
  if (ok) hideUrge();
});

ipcMain.on('urge-start-block', (e, d) => {
  const r = startBlock(d && d.intent);
  if (!r.ok) log(`[URGE] 开始块失败：${r.reason}`);
});

ipcMain.on('urge-dayend', () => {
  // 从摩擦卡「收工」：走同一套摩擦（写理由 + 冷却 + 抄写），不能一键关
  hideUrge();
  requestDayEnd();
});

// V5-1：只有「用户自己点开始一个块」的声明卡可以取消；
// 无块走神时的声明卡不许关（V3-11：没有「按一下就消失」的路径）。
ipcMain.on('urge-cancel', () => {
  if (_urgeMode !== 'declare') return;
  hideUrge();
  log('[URGE] 取消声明块（卡片收起）');
});

ipcMain.on('break-end', () => endRestNow());

// 休息中回到工作（V3-3）
ipcMain.on('rest-work', () => {
  hideRestWin();
  const r = day.endRest(Date.now());
  const released = r ? r.releasedMs : 0;
  // 释放当前块，开新块；任务声明要重新问
  settleCurrent('restToWork', true, true);
  log(`[REST] 选择继续工作：释放剩余额度 ${Math.round(released / 60000)} 分钟，准备开新块`);
  setTimeout(() => promptStartBlock(), 200);
});

ipcMain.on('rest-continue', () => {
  hideRestWin();
  const r = startRest();
  if (!r.ok) log(`[REST] 继续休息失败：${r.reason}`);
});

ipcMain.on('confirm-ok', (e, d) => {
  if (!friction) return;
  const kind = friction.kind;
  const reason = (d && d.reason) || '';
  cancelFriction();
  if (kind === 'dayEnd' || kind === 'dayEndOk') doDayEnd(reason);
  else if (kind === 'quit' || kind === 'quitOk') doQuit();
  else if (kind === 'settle') {
    // 不到最小时长却坚持结束：块作废，额度释放（V3-4）
    log('[BLOCK] 用户确认作废当前块（未到最小时长）');
    settleCurrent('discarded', true);
  }
  else if (kind === 'config') {
    const next = pendingConfig;
    pendingConfig = null;
    if (next) {
      applyConfig(next);
      log('[CONFIG] 降级已确认并生效');
      // 让还开着的设置窗知道已经生效
      if (W.settings && !W.settings.isDestroyed()) {
        W.settings.webContents.send('settings-saved', { pending: false });
      }
      // 白名单管理窗同理
      if (W.whitelist && !W.whitelist.isDestroyed()) {
        W.whitelist.webContents.send('wl-saved', { pending: false, sites: (CFG.targetSites || []).slice() });
      }
    }
  }
});

ipcMain.on('confirm-cancel', () => {
  const kind = friction ? friction.kind : '';
  cancelFriction();
  pendingConfig = null;
  log(`[FRICTION] 取消（${kind}）`);
});

ipcMain.on('reminder-whitelist', () => whitelistCurrentSite());
ipcMain.on('urge-whitelist', (e, d) => {
  const r = whitelistCurrentSite(d && d.note);
  log(`[URGE] 「这是工作，放行此站」→ ${r.ok ? (r.scope === 'block' ? '本块临时放行' : '永久白名单') : r.reason}`);
  // V4-5：失败必须回显到卡片上，否则用户只会觉得「按了没反应」
  if (!r.ok && W.urge && !W.urge.isDestroyed()) {
    W.urge.webContents.send('urge-result', { ok: false, msg: whitelistFailMsg(r.reason) });
  }
});

function whitelistFailMsg(reason) {
  if (reason === 'noTab') {
    return lastReportAt
      ? '扩展已断开，识别不到当前网页 —— 请先修好扩展再放行'
      : '扩展从未连上，识别不到当前网页 —— 先在 edge://extensions 加载 extension 文件夹';
  }
  if (reason === 'noDomain') return '这个页面没有有效域名（可能是内部页），无法放行';
  return `放行失败：${reason}`;
}

ipcMain.on('settings-save', (e, newCfg) => {
  const changes = diffConfig(CFG, newCfg);
  if (isWeakening(changes)) {
    pendingConfig = newCfg;
    startFriction({
      kind: 'config',
      title: '确认降低专注强度？',
      desc: '下面这些改动会让程序更松。确认后需要抄写一句话才生效。',
      phraseKey: 'config',
      cooldownMs: CFG.configCooldownMs,
      changes,
    });
    if (W.settings && !W.settings.isDestroyed()) {
      W.settings.webContents.send('settings-saved', { pending: true });
    }
  } else {
    applyConfig(newCfg);
    if (W.settings && !W.settings.isDestroyed()) {
      W.settings.webContents.send('settings-saved', { pending: false });
    }
  }
});

ipcMain.on('settings-close', () => {
  if (W.settings && !W.settings.isDestroyed()) W.settings.close();
});
// V8：永久白名单管理窗
ipcMain.on('wl-open', () => { createWhitelistWin(); });
ipcMain.on('wl-data-req', () => { pushWhitelistData(); });
ipcMain.on('wl-close', () => { if (W.whitelist && !W.whitelist.isDestroyed()) W.whitelist.close(); });
ipcMain.on('wl-current', () => {
  const domain = (lastTab && lastTab.url) ? extractDomain(lastTab.url) : '';
  if (W.whitelist && !W.whitelist.isDestroyed()) W.whitelist.webContents.send('wl-domain', { domain });
});
ipcMain.on('wl-save', (e, payload) => {
  const sites = normalizeSiteList(payload && payload.sites);
  const nextCfg = Object.assign({}, CFG, { targetSites: sites });
  const changes = diffConfig(CFG, nextCfg);
  if (isWeakening(changes)) {
    pendingConfig = nextCfg;
    startFriction({
      kind: 'config',
      title: '确认放宽永久白名单？',
      desc: '把站点加入永久白名单会让它一直算专注。确认后需要抄写一句话才生效。',
      phraseKey: 'config',
      cooldownMs: CFG.configCooldownMs,
      changes,
    });
    if (W.whitelist && !W.whitelist.isDestroyed()) {
      W.whitelist.webContents.send('wl-saved', { pending: true, sites: (CFG.targetSites || []).slice() });
    }
  } else {
    applyConfig(nextCfg);
    if (W.whitelist && !W.whitelist.isDestroyed()) {
      W.whitelist.webContents.send('wl-saved', { pending: false, sites: (CFG.targetSites || []).slice() });
    }
  }
});
ipcMain.on('history-close', () => {
  if (W.history && !W.history.isDestroyed()) W.history.close();
});
ipcMain.on('summary-close', () => {
  if (W.summary && !W.summary.isDestroyed()) W.summary.close();
});

// 主界面
ipcMain.on('main-ready', () => { pushMainStatus(); });
ipcMain.on('main-start-block', () => { promptStartBlock(); });
ipcMain.on('main-settle', () => { settleCurrent('manual'); });
ipcMain.on('main-break', () => { startRest(); });
ipcMain.on('main-break-end', () => { endRestNow(); });
ipcMain.on('main-silence', () => { promptSilence(); });
ipcMain.on('main-dayend', () => { requestDayEnd(); });
ipcMain.on('main-resume', () => { resumeDay(); });
ipcMain.on('main-pause', () => { pauseDay(); });
ipcMain.on('main-settings', () => { createSettingsWin(); });
ipcMain.on('main-history', () => { createHistoryWin(); });
ipcMain.on('main-tray', () => { if (W.main && !W.main.isDestroyed()) W.main.hide(); });
ipcMain.on('main-quit', () => { requestQuit(); });

// ---------- 单实例锁 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
app.on('second-instance', (event, argv) => {
  // V7：计划任务/自启触发的静默启动（带 --auto-start）已有实例在跑时，
  // 直接静默退出，不弹主窗口、不抢焦点。
  if (hasAutoStartFlag(argv)) return;
  if (W.main && !W.main.isDestroyed()) { W.main.show(); W.main.focus(); }
  else createMainWin();
});
}

// ---------- 生命周期 ----------
app.whenReady().then(async () => {
  // V7：没拿到单实例锁（已有实例在跑）→ 什么都不做，直接退出。
  // 计划任务每天 00:05 触发时程序通常已经在跑，这一步避免第二个实例
  // 重复创建托盘/窗口/服务器，也避免日志里出现两次启动记录。
  if (!gotLock) return;
  const t0 = Date.now();
  // 启动耗时打点：慢的话直接看日志，哪一步吃了时间一目了然
  const mark = (label) => log(`[BOOT] ${label} +${Date.now() - t0}ms`);

  log('=== Focus Guard v2 ===');
  log(`[APP] Electron ${process.versions.electron}`);
  if (AUTO_START) log('[BOOT] 静默启动（--auto-start）：只驻留托盘，不显示主窗口');

  cfgPath = path.join(dataDir(), 'config.json');
  const loaded = loadConfig(cfgPath);
  CFG = loaded.cfg;
  mark('配置加载');
  if (loaded.migrations.length) {
    log(`[CONFIG] ⚙ 已迁移到 v${CFG.configVersion}：${loaded.migrations.join('；')}`);
  } else {
    log(`[CONFIG] v${CFG.configVersion}（无需迁移）`);
  }
  if (loaded.customized.length) {
    log(`[CONFIG] 自定义项：${loaded.customized.join(', ')}`);
  }
  log(`[CONFIG] 块 ${CFG.blockMinMs / 60000}-${CFG.blockMaxMs / 60000}min（目标 ${CFG.blockTargetMs / 60000}），额度上限 ${CFG.creditsCapMs / 60000}min，宽限 ${CFG.urgeGraceMs / 1000}s`);

  try {
    store = new Store(path.join(dataDir(), 'focus-guard.json'));
    mark('存储就绪');
    log('[STORE] 数据文件就绪');
  } catch (e) {
    log(`[STORE] 初始化失败：${e.message}`);
    store = new Store(':memory:');
  }

  day = new Day(CFG);
  currentDayKey = dayKeyOf(Date.now());
  if (CFG.superviseOnBoot) {
    day.start(Date.now());
    log('[DAY] 常开监督已启动');
  } else {
    log('[DAY] 配置要求不常开，等待手动开始');
  }

  // argv[1] 在开发态是应用目录，可能是相对路径；注册表里必须用绝对路径
  const appArg = process.argv[1] ? path.resolve(process.argv[1]) : '';
  // V4-3：自启必须和 start.bat 用同一个 user-data-dir，否则两边读写的是两套数据
  const devUserData = (!app.isPackaged && appArg) ? path.join(appArg, '.user-data') : '';
  const userDataForCmd = (devUserData && fs.existsSync(devUserData))
    ? devUserData
    : app.getPath('userData');
  autostartCmd = buildCommand(process.execPath, appArg, app.isPackaged, userDataForCmd);
  log(`[AUTOSTART] 目标命令：${autostartCmd}`);

  // V4-2：先把界面放出来，再在后台同步自启。
  // 旧实现 `await syncAutostartIfNeeded()` 卡在这里，最多 3 次 PowerShell 冷启动，
  // 开机时能让窗口晚出来 3~9 秒 —— 这就是「开机自启很慢」的全部原因。
  createTray();
  startServer();
  createMainWin(!AUTO_START);
  mark('界面已显示');

  pollTimer = setInterval(poll, POLL_MS);
  saveTimer = setInterval(saveDay, SAVE_EVERY_MS);
  lastPollAt = Date.now();

  log(`[POLL] 每 ${POLL_MS}ms 轮询`);

  // V4-1：开机即开块。V6：默认改为「检测到键鼠活动才开块」，
  // 避免「刚开机还什么都没做，块就已经在计时」。
  // 测试环境不自动开块，避免干扰用例（真实运行没有这个变量）
  if (CFG.superviseOnBoot && CFG.autoStartBlock && process.env.FG_NO_BOOT_BLOCK !== '1') {
    if (CFG.autoBlockRequireActivity) {
      pendingAutoBlock = true;
      autoBlockWaitSince = Date.now();
      log('[DAY] 等待键鼠活动后自动开块（V6）');
      if (!AUTO_START) {
        setTimeout(() => {
          if (pendingAutoBlock && day && day.supervising && !day.current) {
            toast('动一下鼠标或键盘，就自动开始这一块', CFG.lastIntent || '', 6000);
          }
        }, 3000);
      }
    } else if (CFG.lastIntent) {
      const r = startBlock(CFG.lastIntent);
      if (r.ok) {
        log(`[DAY] 开机自动开块（复用上次任务）：「${CFG.lastIntent}」`);
        if (!AUTO_START) {
          setTimeout(() => toast(`已用上次任务开块：${CFG.lastIntent}`, CFG.lastIntent), 2000);
        }
      }
    } else if (!AUTO_START) {
      log('[DAY] 没有上次任务，弹出声明卡');
      setTimeout(() => promptStartBlock(), 600);
    } else {
      log('[DAY] 静默启动，没有上次任务：不弹声明卡');
    }
  }

  // V6：睡眠/挂起 → 冻结计时；唤醒 → 跳过睡眠时间、检查跨天、等待键鼠活动
  try {
    powerMonitor.on('suspend', () => {
      frozenAt = Date.now();
      log('[POWER] 系统挂起，冻结计时');
    });
    powerMonitor.on('resume', () => {
      const now = Date.now();
      log('[POWER] 系统唤醒');
      handleTimeGap(now);
      lastPollAt = now;
      rolloverDayIfNeeded(now);
      if (!remoteActive && day && day.supervising && CFG.autoStartBlock
          && CFG.autoBlockRequireActivity) {
        pendingAutoBlock = true;
        autoBlockWaitSince = now;
        log('[DAY] 唤醒后等待键鼠活动开块');
      }
      updateTray();
      pushMainStatus();
    });
    powerMonitor.on('unlock-screen', () => {
      // 解锁动作本身不算「开始干活」：等待起点顺延到解锁时刻
      if (pendingAutoBlock) autoBlockWaitSince = Date.now();
    });
  } catch (e) {
    log(`[POWER] powerMonitor 不可用：${e && e.message}`);
  }

  // 自启同步放最后且不 await：界面已经可见，这里慢一点也不影响体感
  syncAutostartIfNeeded().then(() => mark('自启同步完成'));

  log('=== 就绪 ===');
});

app.on('window-all-closed', () => { /* 托盘常驻 */ });

app.on('before-quit', () => {
  log('[QUIT] before-quit 触发，开始收尾');
  if (pollTimer) clearInterval(pollTimer);
  if (saveTimer) clearInterval(saveTimer);
  if (cdTimer) clearInterval(cdTimer);
  if (pollDebounce) clearTimeout(pollDebounce);
  try { stopPsWorker(); } catch (e) {}   // 别留孤儿 PowerShell
  try { stopSessionWorker(); } catch (e) {}
  if (day && day.supervising) {
    try { day.end(Date.now(), '(直接退出未填理由)'); saveDay(); } catch (e) {}
  }
  if (store) store.close();
});

// 供无头集成测试（test/smoke.js）访问内部状态；正常运行时无人调用
module.exports = {
  startBlock, settleCurrent, startRest, endRestNow, poll, pauseDay, resumeDay,
  _debug: {
    getDay: () => day,
    getCfg: () => CFG,
    getPort: () => activePort,
    getLastTab: () => lastTab,
    setLastTab: (t) => { lastTab = t; },
    getTargetTabId: () => lastTargetTabId,
    setTargetTabId: (v) => { lastTargetTabId = v; },
    setPids: (target, distract) => { lastTargetPid = target; lastDistractPid = distract; },
    getFriction: () => friction,
    getEffCfg: () => effectiveCfg(),
    getWindows: () => W,
    showReminder,
    queueCmd: (cmd) => queueCommand(cmd),
    tryActivateTab,
    /** 用指定时间戳喂一次判定并跑完动作（无头测试用） */
    feedJudgment: async (judgment, at) => {
      const t = at || Date.now();
      const acts = day.tick(t, judgment);
      for (const a of acts) await handleAction(a);
      syncUrgeCard(judgment);
      return acts;
    },
    /**
     * 开关真实轮询（无头测试用）。
     * 测试会注入合成时间戳，而真实轮询每 400ms 用 Date.now() 打一次 tick，
     * 两者交错会让「走神 streak」被意外重置 —— 表现为偶发失败。
     */
    setPolling: (on) => {
      pollingEnabled = on;
      if (on) {
        if (!pollTimer) pollTimer = setInterval(poll, POLL_MS);
      } else if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      return !!pollTimer;
    },
    saveDay,
    pause: () => pauseDay(),
    resume: () => resumeDay(),
    getWhitelist: () => (CFG.targetSites || []).slice(),
    createWhitelistWin,
    getRemote: () => ({ active: remoteActive, startedAt: remoteStartedAt }),
    getPendingAutoBlock: () => ({ pending: pendingAutoBlock, since: autoBlockWaitSince }),
    getDayKey: () => currentDayKey,
    dayKeyOf,
    dayBoundaryAt,
    rolloverDayIfNeeded,
    maybeAutoBlock,
    /** 测试用：模拟远程状态切换（不经过 WTS） */
    setRemote: (on, at) => {
      const t = at || Date.now();
      if (on && !remoteActive) beginRemoteState(t, { sessions: [{ state: 0, name: 'RDP-Tcp#test' }] });
      else if (!on && remoteActive) endRemoteState(t, '测试');
      return remoteActive;
    },
    setPendingAutoBlock: (on, at) => {
      pendingAutoBlock = !!on;
      autoBlockWaitSince = at || Date.now();
      return pendingAutoBlock;
    },
    isAutoStart: () => AUTO_START,
  },
};
