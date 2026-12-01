// Focus Guard Connector - service worker
// 职责：把「当前活动标签页」的 URL 实时上报给本地主程序。
// 主程序端口可能因占用往后挪（17651~17660），所以启动时扫描 /ping 自动发现，并缓存。
// 触发时机：标签页激活/切换/更新/窗口聚焦变化 + 兜底定时器
// 设计对齐 free-er / Focuser：扩展只负责「读并上报」，判定逻辑全在主程序。

const PORT_BASE = 17651;
const PORT_RANGE = 10;            // 扫描 17651~17660
const FALLBACK_INTERVAL_MIN = 1;  // MV3 alarms 最小 1 分钟；主通道是事件监听

let mainPort = null;              // 发现的主程序端口（null=未发现）
let lastReported = '';
let connected = false;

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

/** 上报当前活动标签页给主程序 */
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

    await fetch(`http://127.0.0.1:${mainPort}/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    setConnected(true);
  } catch (e) {
    // 连接断开：清空缓存端口，下次重新扫描
    mainPort = null;
    setConnected(false);
  }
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

// 事件：活动标签页变化 / 窗口聚焦变化 / 标签页更新
chrome.tabs.onActivated.addListener(() => reportActiveTab('activated'));
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.url || info.title) reportActiveTab('updated');
});
chrome.windows.onFocusChanged.addListener(() => reportActiveTab('focus'));
chrome.windows.onRemoved.addListener(() => reportActiveTab('winremoved'));

// 兜底定时轮询（MV3 service worker 可能休眠，用 alarm 兜底唤醒；主通道是事件监听）
chrome.alarms.create('fallback-report', { periodInMinutes: FALLBACK_INTERVAL_MIN });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'fallback-report') reportActiveTab('fallback');
});

// 启动时先报一次
reportActiveTab('boot');