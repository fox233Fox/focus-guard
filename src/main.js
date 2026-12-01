// Focus Guard - 主程序（MVP 集成层）
// 串联：扩展上报(HTTP) + 前台检测(PowerShell) + 判定(judge) + 状态机(session) + 落库(store) + UI 窗口
// 对齐决策：D9-D14, D17-D19

const { app, Tray, Menu, nativeImage, BrowserWindow, ipcMain, shell } = require('electron');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { getForegroundWindow } = require('./foreground');
const { judge } = require('./judge');
const { FocusSession } = require('./session');
const { Store } = require('./store');
const { focusWindowByPid, minimizeWindowsByPid, lockWorkstation } = require('./win32');
const { loadConfig, saveConfig } = require('./config');

const PORT = 17651;
const POLL_MS = 1000;
let activePort = PORT;         // 实际监听的端口（被占时会往后试）
let cfgPath = '';              // config.json 路径（启动时设置）

// ---- 运行时状态 ----
let tray = null;
let pollTimer = null;
let store = null;
let lastTab = null;            // 扩展上报的当前活动标签页
let lastTargetPid = 0;         // 最近一个「专注」窗口的 pid（阻止时切回它）
let lastDistractPid = 0;       // 最近一个「走神」窗口的 pid（阻止时最小化它）
let reminderWin = null, reasonWin = null, summaryWin = null, settingsWin = null, historyWin = null, mainWin = null;
let pendingEndSource = '';     // 记录触发结束的来源（tray / promptEnd）
let CFG = {};                  // 用户配置（config.json）
let session = new FocusSession();

// ---- 数据目录 ----
function dataDir() {
  const d = path.join(app.getPath('userData'), 'data');
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  return d;
}
function log(msg) { console.log(msg); }

// ---------- UI 窗口 ----------
function createReminderWin() {
  if (reminderWin && !reminderWin.isDestroyed()) return reminderWin;
  reminderWin = new BrowserWindow({
    width: 340, height: 200, frame: false, resizable: false,
    alwaysOnTop: true, skipTaskbar: false, show: false,
    transparent: true, webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  reminderWin.loadFile(path.join(__dirname, 'ui', 'reminder.html'));
  reminderWin.setAlwaysOnTop(true, 'screen-saver');
  return reminderWin;
}

function showReminder(action) {
  const win = createReminderWin();
  if (!win.isVisible()) {
    // 居中偏上显示；用 showInactive 不抢前台焦点，避免自己弹窗重置走神计时
    const { screen } = require('electron');
    const wa = screen.getPrimaryDisplay().workAreaSize;
    const b = win.getBounds();
    win.setPosition(Math.floor((wa.width - b.width) / 2), 40);
    win.showInactive();
  }
  win.webContents.send('reminder-update', {
    distractMs: action.distractMs, site: action.site, level: action.level,
    text: CFG.remindText || '你走神了，请及时回到',
  });
}

function hideReminder() {
  if (reminderWin && !reminderWin.isDestroyed() && reminderWin.isVisible()) {
    reminderWin.hide();
  }
}

function createReasonWin() {
  if (reasonWin && !reasonWin.isDestroyed()) { reasonWin.focus(); return reasonWin; }
  reasonWin = new BrowserWindow({
    width: 440, height: 380, resizable: false, show: false, modal: false,
    alwaysOnTop: true, webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  reasonWin.loadFile(path.join(__dirname, 'ui', 'reason.html'));
  reasonWin.setAlwaysOnTop(true, 'screen-saver');
  reasonWin.center();
  reasonWin.show();
  return reasonWin;
}

function createSummaryWin(summary) {
  if (summaryWin && !summaryWin.isDestroyed()) summaryWin.close();
  summaryWin = new BrowserWindow({
    width: 420, height: 560, resizable: false, show: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  summaryWin.loadFile(path.join(__dirname, 'ui', 'summary.html'));
  summaryWin.once('ready-to-show', () => {
    summaryWin.webContents.send('summary-data', summary);
    summaryWin.center();
    summaryWin.show();
  });
}

// ---------- 设置面板 ----------
function createSettingsWin() {
  if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.focus(); return settingsWin; }
  settingsWin = new BrowserWindow({
    width: 520, height: 720, resizable: false, show: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  settingsWin.loadFile(path.join(__dirname, 'ui', 'settings.html'));
  settingsWin.once('ready-to-show', () => {
    settingsWin.webContents.send('settings-data', CFG);
    settingsWin.center();
    settingsWin.show();
  });
  settingsWin.on('closed', () => { settingsWin = null; });
  return settingsWin;
}

// ---------- 历史窗口 ----------
function createHistoryWin() {
  if (historyWin && !historyWin.isDestroyed()) { historyWin.focus(); return historyWin; }
  historyWin = new BrowserWindow({
    width: 460, height: 640, resizable: false, show: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  historyWin.loadFile(path.join(__dirname, 'ui', 'history.html'));
  historyWin.once('ready-to-show', () => {
    const list = (store && store.recentSessions) ? store.recentSessions(10) : [];
    historyWin.webContents.send('history-data', list);
    historyWin.center();
    historyWin.show();
  });
  historyWin.on('closed', () => { historyWin = null; });
  return historyWin;
}

// ---------- 主控制界面 ----------
function createMainWin() {
  if (mainWin && !mainWin.isDestroyed()) { mainWin.show(); mainWin.focus(); return mainWin; }
  mainWin = new BrowserWindow({
    width: 440, height: 500, resizable: false, show: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  mainWin.loadFile(path.join(__dirname, 'ui', 'main.html'));
  mainWin.once('ready-to-show', () => {
    pushMainStatus();
    mainWin.center();
    mainWin.show();
  });
  // 点关闭 → 最小化到托盘（常驻，不退出）
  mainWin.on('close', (e) => {
    if (!mainWin._reallyQuit) {
      e.preventDefault();
      mainWin.hide();
    }
  });
  mainWin.on('closed', () => { mainWin = null; });
  return mainWin;
}

// 把当前 session 状态推给主界面
function pushMainStatus() {
  if (!mainWin || mainWin.isDestroyed()) return;
  const st = session.getStatus ? session.getStatus() : { active: session.active, isDistracting: false };
  // 补一个 total 走神累计（含已结算段），主界面「专注中」展示用
  st.distractTotalMs = (session.totalDistractMs || 0) + (st.isDistracting ? st.distractMs : 0);
  mainWin.webContents.send('main-status', st);
}

// 应用新配置：保存文件 + 重建 session（保留 active 状态）+ 刷新托盘
function applyConfig(newCfg) {
  const wasActive = session.active;
  const saved = saveConfig(cfgPath, newCfg);
  CFG = newCfg;
  // 重建 session 用新阈值（若在专注中，保留已累计状态会较复杂，直接重建会话）
  session = new FocusSession(CFG);
  if (wasActive) {
    session.start(Date.now());
    log('[CONFIG] 已应用新配置，专注会话已按新阈值重建');
  }
  log(`[CONFIG] 已保存并生效（${saved ? '已写入 config.json' : '保存失败'}）`);
  updateTray();
}

// ---------- session 流程 ----------
function startSession() {
  if (session.active) { log('[SESSION] 已在进行中'); return; }
  session = new FocusSession(CFG);
  session.start(Date.now());
  hideReminder();
  log(`[SESSION] 开始专注 ${new Date().toLocaleTimeString('zh-CN')}`);
  updateTray();
  pushMainStatus();
}

// 请求结束：先弹理由窗口（D14 必填理由）
function requestEnd(source) {
  if (!session.active) return;
  pendingEndSource = source || 'tray';
  hideReminder();
  createReasonWin();
}

// 真正结束（拿到理由后）
function finishSession(reason) {
  if (!session.active) return;
  const summary = session.end(Date.now(), reason);
  try { store.saveSession(summary); } catch (e) { log(`[STORE] 保存失败: ${e.message}`); }
  closeReasonWin();
  hideReminder();
  log(`[SESSION] 结束，理由: ${reason || '(无)'}，专注 ${Math.round(summary.focusMs / 1000)}s`);
  createSummaryWin(summary);
  updateTray();
  pushMainStatus();
}

function closeReasonWin() {
  if (reasonWin && !reasonWin.isDestroyed()) reasonWin.close();
  reasonWin = null;
}

// ---------- 白名单（D18 当场加白名单） ----------
// 从 URL 提取域名（hostname），供「当前站点加入白名单」
function extractDomain(url) {
  try { return new URL(url).hostname; } catch (e) { return ''; }
}

// 把当前活动标签页的站点加入白名单，保存配置，判定即时生效
function whitelistCurrentSite() {
  if (!lastTab || !lastTab.url || !/^https?:/.test(lastTab.url)) {
    log('[WL] 当前无有效网页标签页，无法加白名单');
    return false;
  }
  const domain = extractDomain(lastTab.url);
  if (!domain) return false;
  if (!CFG.targetSites.includes(domain)) {
    CFG.targetSites.push(domain);
  }
  const saved = saveConfig(cfgPath, CFG);
  log(`[WL] 已把 ${domain} 加入白名单（${saved ? '已保存' : '保存失败'}），判定即时生效`);
  // 若当前正因这个站走神，立即结束本段走神
  if (session.active && session.distractStart) {
    const now = Date.now();
    session.tick(now, { state: 'focus' });
    hideReminder();
  }
  return true;
}

// 从白名单移除某站点（可选：托盘菜单）
function unwhitelistSite(domain) {
  CFG.targetSites = CFG.targetSites.filter((s) => s !== domain);
  saveConfig(cfgPath, CFG);
  log(`[WL] 已从白名单移除 ${domain}`);
}

// ---------- 动作处理 ----------
async function handleAction(a) {
  switch (a.type) {
    case 'remind':
      showReminder(a);
      break;
    case 'returned':
      hideReminder();
      log(`[FOCUS] 回到专注（走神 ${Math.round(a.distractMs / 1000)}s @ ${a.site}）`);
      break;
    case 'block':
      if (a.stage === 1) {
        log(`[BLOCK] ⚡ 阻止触发：最小化分心窗口 + 切回目标窗口 @ ${a.site}`);
        // ① 最小化分心窗口（Edge），把分心站从眼前收走
        let minimized = 0;
        if (lastDistractPid) minimized = await minimizeWindowsByPid(lastDistractPid);
        // ② 激活目标窗口（枚举顶层窗口 + SwitchToThisWindow，绕过前台锁）
        let ok = false;
        if (lastTargetPid) ok = await focusWindowByPid(lastTargetPid);
        if (!ok) {
          // 仍失败：强制置顶提醒卡兜底，确保可感知
          log(`[BLOCK] 切窗口未完全生效（最小化 ${minimized} 个窗口），改用强制提醒兜底`);
          forceReminderFront();
        } else {
          log(`[BLOCK] 已最小化 ${minimized} 个分心窗口并切回目标窗口`);
        }
      } else if (a.stage === 2) {
        log(`[BLOCK] ⚡ 锁屏强制冷静 @ ${a.site}`);
        hideReminder();
        await lockWorkstation();
      }
      break;
    case 'promptEnd':
      log(`[BLOCK] 引导结束 @ ${a.site}`);
      if (!reasonWin || (reasonWin && reasonWin.isDestroyed())) {
        requestEnd('promptEnd');
      }
      break;
  }
}

// 阻止兜底：把提醒卡置顶到最前 + 置于屏幕中央，确保可感知
function forceReminderFront() {
  if (!reminderWin || reminderWin.isDestroyed()) return;
  const { screen } = require('electron');
  const wa = screen.getPrimaryDisplay().workAreaSize;
  const b = reminderWin.getBounds();
  reminderWin.setPosition(Math.floor((wa.width - b.width) / 2), Math.floor((wa.height - b.height) / 2));
  reminderWin.setAlwaysOnTop(true, 'screen-saver');
  reminderWin.show();
  reminderWin.focus();
  reminderWin.flashFrame(true);
}

// 判断前台是否是 Focus Guard 自己的窗口（提醒/理由/小结）。
// 自己的窗口抢到前台时，不能算「回到专注」，否则会自己重置走神计时（自相矛盾）。
function isOwnWindowFocused() {
  for (const w of [reminderWin, reasonWin, summaryWin]) {
    if (w && !w.isDestroyed() && w.isFocused()) return true;
  }
  return false;
}

// ---------- 轮询 ----------
async function poll() {
  let fw = null;
  try { fw = await getForegroundWindow(); } catch (e) { /* 忽略 */ }
  if (!fw) return;

  // 自己的窗口在前台：维持当前走神状态，不判定为「回到专注」
  if (isOwnWindowFocused()) {
    if (session.active && session.distractStart) {
      const actions = session.tick(Date.now(), { state: 'distract', site: session.distractSite || 'unknown' });
      for (const a of actions) await handleAction(a);
    }
    return;
  }

  const judgment = judge(fw, lastTab, CFG);

  // 记录最近一个「专注」窗口 pid（阻止时切回它）、「走神」窗口 pid（阻止时最小化它）
  if (judgment.state === 'focus' && fw.pid) {
    lastTargetPid = fw.pid;
  } else if (judgment.state === 'distract' && fw.pid) {
    lastDistractPid = fw.pid;
  }

  if (session.active) {
    const actions = session.tick(Date.now(), judgment);
    for (const a of actions) {
      await handleAction(a);
    }
  } else {
    // 未开启 session：只打印判定，不做干预（D13 手动开关）
  }

  // 控制台打印状态变化（调试用）
  if (judgment.detail !== poll._last) {
    const stamp = new Date().toLocaleTimeString('zh-CN');
    const tag = session.active ? '' : '(未开启) ';
    log(`[${stamp}] ${tag}${judgment.state === 'distract' ? '走神' : '专注'}  —  ${judgment.detail}`);
    poll._last = judgment.detail;
  }

  // 专注中每轮刷新托盘状态行（走神时长动态显示）
  if (session.active) { updateTray(); pushMainStatus(); }
}

// ---------- HTTP 接收扩展上报 ----------
// 端口被占（上次没退干净）时自动往后试备用端口，避免「HTTP 启动失败→扩展连不上→没有提醒」
function startServer() {
  const basePort = CFG.port || 17651;
  const maxTry = 10;
  let attempt = 0;

  const tryListen = (port) => {
    const server = http.createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      if (req.url === '/ping' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, name: 'focus-guard', active: session.active, ts: Date.now() }));
        return;
      }
      if (req.url === '/report' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          try { lastTab = JSON.parse(body); } catch (e) {}
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      res.writeHead(404); res.end();
    });

    server.on('error', (e) => {
      if (e.code === 'EADDRINUSE' && attempt < maxTry - 1) {
        attempt++;
        log(`[HTTP] 端口 ${port} 被占用（可能有旧实例未退出），尝试 ${basePort + attempt}...`);
        tryListen(basePort + attempt);
      } else {
        log(`[HTTP] 启动失败: ${e.message}（若 EADDRINUSE，请先结束旧的 Focus Guard 进程）`);
      }
    });

    server.listen(port, '127.0.0.1', () => {
      activePort = port;
      log(`[HTTP] http://127.0.0.1:${port}（扩展需连此端口）`);
      if (port !== basePort) {
        log(`[HTTP] ⚠ 注意：端口已从默认 ${basePort} 变为 ${port}，扩展会自动扫描发现。`);
      }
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
  if (!tray) return;
  const active = session.active;
  const st = session.getStatus ? session.getStatus() : { isDistracting: false };
  // 动态状态行：专注中/走神中(时长)/未开启
  const statusLabel = !active
    ? '○ 未开启'
    : (st.isDistracting ? `● 走神中 ${fmtMs(st.distractMs)} @ ${st.currentSite || '?'}` : '● 专注中');
  const wlItems = CFG.targetSites && CFG.targetSites.length
    ? [
        { label: '── 白名单 ──', enabled: false },
        ...CFG.targetSites.map((s) => ({
          label: `移除 ${s}`,
          click: () => unwhitelistSite(s),
        })),
        { type: 'separator' },
      ]
    : [{ label: '白名单为空（浏览器网页默认全判走神）', enabled: false }, { type: 'separator' }];

  tray.setContextMenu(Menu.buildFromTemplate([
    { label: statusLabel, enabled: false },
    { label: '显示主界面', click: () => createMainWin() },
    { type: 'separator' },
    { label: '把当前标签页加入白名单', click: () => whitelistCurrentSite() },
    { label: '设置...', click: () => createSettingsWin() },
    { label: '历史...', click: () => createHistoryWin() },
    active
      ? { label: '结束专注（填理由）', click: () => requestEnd('tray') }
      : { label: '开始专注', click: () => startSession() },
    { type: 'separator' },
    ...wlItems,
    { label: '退出', click: () => app.quit() },
  ]));
  tray.setToolTip(statusLabel);
}

// ---------- IPC ----------
ipcMain.on('reminder-ready', () => {});
ipcMain.on('reminder-whitelist', () => {
  // 提醒卡「这是工作，放行此站」
  const ok = whitelistCurrentSite();
  log(`[WL] 提醒卡一键放行：${ok ? '已加入白名单' : '失败（无有效网页）'}`);
  updateTray();
});
ipcMain.on('settings-save', (e, newCfg) => {
  applyConfig(newCfg);
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('settings-saved');
});
ipcMain.on('settings-close', () => {
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.close();
});
ipcMain.on('history-close', () => {
  if (historyWin && !historyWin.isDestroyed()) historyWin.close();
});
// ---------- 主控制界面 IPC ----------
ipcMain.on('main-ready', () => { pushMainStatus(); });
ipcMain.on('main-start', () => { startSession(); pushMainStatus(); });
ipcMain.on('main-end', () => { requestEnd('main'); });
ipcMain.on('main-settings', () => { createSettingsWin(); });
ipcMain.on('main-history', () => { createHistoryWin(); });
ipcMain.on('main-tray', () => { if (mainWin && !mainWin.isDestroyed()) mainWin.hide(); });
ipcMain.on('main-quit', () => { if (mainWin) mainWin._reallyQuit = true; app.quit(); });
ipcMain.on('reason-cancel', () => {
  closeReasonWin();
  // 返回继续专注：什么都不做，session 继续
  log('[SESSION] 取消结束，继续专注');
});
ipcMain.on('reason-submit', (e, reason) => {
  finishSession(reason);
});
ipcMain.on('summary-close', () => {
  if (summaryWin && !summaryWin.isDestroyed()) summaryWin.close();
});

// ---------- 单实例锁：二次启动唤起已有主窗口 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // 已有实例在跑：直接退出（该实例会收到 second-instance 并唤起主窗口）
  app.quit();
} else {
  app.on('second-instance', () => {
    // 用户双击桌面快捷方式再次启动 → 唤起主界面
    if (mainWin && !mainWin.isDestroyed()) { mainWin.show(); mainWin.focus(); }
    else createMainWin();
  });
}

// ---------- 生命周期 ----------
app.whenReady().then(() => {
  log('=== Focus Guard MVP ===');
  log(`[APP] Electron ${process.versions.electron}`);

  // 加载用户配置（config.json，首次自动生成默认值）
  cfgPath = path.join(dataDir(), 'config.json');
  CFG = loadConfig(cfgPath);
  log(`[CONFIG] 已加载 config.json：提醒间隔=${CFG.remindIntervalMs}ms，阻止阈值=${CFG.blockAfterReminds}次/${Math.round(CFG.blockAfterMs / 1000)}s，锁屏=${CFG.lockEnabled ? '开' : '关'}，分心站=${CFG.distractSites.length}个`);

  try { store = new Store(path.join(dataDir(), 'focus-guard.json')); log('[STORE] 数据文件就绪'); }
  catch (e) { log(`[STORE] 初始化失败: ${e.message}`); store = new Store(':memory:'); }

  // 用配置初始化 session
  session = new FocusSession(CFG);

  createTray();
  startServer();
  createMainWin();   // 启动即显示主控制界面（双击后直接点开始）
  pollTimer = setInterval(poll, POLL_MS);
  log(`[POLL] 每 ${POLL_MS}ms 轮询。主界面或托盘「开始专注」启动监督。`);
  log('=== 就绪 ===');
});

app.on('window-all-closed', (e) => { /* 托盘常驻 */ });
app.on('before-quit', () => {
  if (pollTimer) clearInterval(pollTimer);
  // 若 session 进行中直接退出，尽力保存一条（无理由）
  if (session && session.active) {
    try { const s = session.end(Date.now(), '(直接退出未填理由)'); store.saveSession(s); } catch (e) {}
  }
  if (store) store.close();
});

module.exports = { startSession, requestEnd, finishSession, poll };