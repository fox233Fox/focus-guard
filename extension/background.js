// Focus Guard Connector - service worker
// 职责：① 把「当前活动标签页」的 URL 实时上报给本地主程序
//       ② 接收主程序的指令（v2 新增：切回目标标签，修 F2）
//
// 主程序端口可能因占用往后挪（17651~17660），启动时扫描 /ping 自动发现并缓存。
// 设计对齐 free-er / Focuser：扩展只负责「读并上报 + 执行指令」，判定逻辑全在主程序。
//
// v2 指令通道（修 F2）：
//   旧方案「最小化整个 Edge + 按 pid 切窗口」在目标站也在 Edge 里时是空操作
//   （最小化 Edge 再恢复同一个 Edge = 把分心页原样弹回）。
//   新方案：主程序记住「上一个目标标签」的 tabId，需要拽回时下发
//   {type:'activateTab', tabId, windowId}，扩展调 tabs.update 精确切回那个标签。
//   指令来源有两条：/report 的响应体（顺路带回）+ 每 2 秒轮询 /command（主动拉）。

const PORT_BASE = 17651;
const PORT_RANGE = 10;            // 扫描 17651~17660
const FALLBACK_INTERVAL_MIN = 1;  // MV3 alarms 最小 1 分钟
const POLL_MS = 2000;             // service worker 存活期间的主动拉取间隔

let mainPort = null;              // 发现的主程序端口（null=未发现）
let lastReported = '';
let connected = false;
let pollTimer = null;

/** 探测某端口是否是主程序（/ping 返回 focus-guard 即命中） */
async function probePort(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/ping`, { method: 'GET' });
    if (!res.ok) return false;
    const j = await res.json();
    return j && j.name === 'focus-guard';
  } catch (e) {
    return false;
  }
}

/** 扫描端口范围，找到主程序端口 */
async function discoverPort() {
  for (let i = 0; i < PORT_RANGE; i++) {
    const port = PORT_BASE + i;
    if (await probePort(port)) {
      mainPort = port;
      return true;
    }
  }
  mainPort = null;
  return false;
}

/** 确保有可用端口（没有就扫描发现） */
async function ensurePort() {
  if (mainPort && await probePort(mainPort)) return true;
  return await discoverPort();
}

/** 上报当前活动标签页给主程序，顺路把响应里的指令带回来 */
async function reportActiveTab(reason = 'event') {
  try {
    if (!(await ensurePort())) {
      setConnected(false);
      return;
    }
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab) return;

    const payload = {
      url: tab.url || '',
      title: tab.title || '',
      tabId: tab.id,
      windowId: tab.windowId,
      reason,
      ts: Date.now(),
    };
    const key = `${payload.windowId}:${payload.url}`;
    if (key === lastReported && reason === 'event') return; // 事件去重
    lastReported = key;

    const res = await fetch(`http://127.0.0.1:${mainPort}/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    setConnected(true);
    try {
      const j = await res.json();
      if (j && j.cmd) await runCommand(j.cmd);
    } catch (e) { /* 响应体不是 JSON 也无所谓 */ }
  } catch (e) {
    // 连接断开：清空缓存端口，下次重新扫描
    mainPort = null;
    setConnected(false);
  }
}

/** 主动拉取待执行指令 */
async function pollCommand() {
  try {
    if (!(await ensurePort())) { setConnected(false); return; }
    const res = await fetch(`http://127.0.0.1:${mainPort}/command`, { method: 'GET' });
    if (!res.ok) return;
    const j = await res.json();
    if (j && j.cmd) await runCommand(j.cmd);
    setConnected(true);
  } catch (e) {
    mainPort = null;
    setConnected(false);
  }
}

/** 执行主程序下发的指令 */
async function runCommand(cmd) {
  try {
    switch (cmd.type) {
      case 'activateTab': {
        // 修 F2：精确切回目标标签，而不是最小化整个浏览器
        if (!cmd.tabId) break;
        const tab = await chrome.tabs.get(cmd.tabId);
        if (!tab) break;
        await chrome.tabs.update(cmd.tabId, { active: true });
        if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
        await ack(cmd.id, true);
        lastReported = '';   // 强制下一次上报刷新
        await reportActiveTab('afterActivate');
        return;
      }
      case 'ping':
        await ack(cmd.id, true);
        return;
      default:
        await ack(cmd.id, false, 'unknown type');
    }
  } catch (e) {
    await ack(cmd.id, false, String(e && e.message || e));
  }
}

async function ack(id, ok, err) {
  if (!id || !mainPort) return;
  try {
    await fetch(`http://127.0.0.1:${mainPort}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, ok, err: err || '' }),
    });
  } catch (e) { /* 忽略 */ }
}

function setConnected(v) {
  if (v !== connected) {
    connected = v;
    updateBadge();
  }
}

function updateBadge() {
  chrome.action.setBadgeText({ text: connected ? 'ON' : 'OFF' });
  chrome.action.setBadgeBackgroundColor({ color: connected ? '#1a7f37' : '#888' });
}

/** 起一个短轮询；service worker 被杀后靠 alarm 复活 */
function startPoll() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(pollCommand, POLL_MS);
}

// 事件：活动标签页变化 / 窗口聚焦变化 / 标签页更新
chrome.tabs.onActivated.addListener(() => reportActiveTab('activated'));
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.url || info.title) reportActiveTab('updated');
});
chrome.windows.onFocusChanged.addListener(() => reportActiveTab('focus'));
chrome.windows.onRemoved.addListener(() => reportActiveTab('winremoved'));

// 兜底定时轮询（MV3 service worker 可能休眠，用 alarm 兜底唤醒）
chrome.alarms.create('fallback-report', { periodInMinutes: FALLBACK_INTERVAL_MIN });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'fallback-report') {
    pollCommand();
    reportActiveTab('fallback');
  }
});

// 启动时先报一次 + 起轮询
startPoll();
reportActiveTab('boot');
