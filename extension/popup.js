// popup.js - 显示连接状态和当前标签页
// 端口动态发现（与 background.js 一致）：主程序端口可能因占用往后挪
const PORT_BASE = 17651;
const PORT_RANGE = 10;

async function findMainPort() {
  for (let i = 0; i < PORT_RANGE; i++) {
    const port = PORT_BASE + i;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/ping`, { method: 'GET' });
      if (res.ok) {
        const j = await res.json();
        if (j && j.name === 'focus-guard') return port;
      }
    } catch (e) { /* 试下一个 */ }
  }
  return null;
}

async function refresh() {
  const connEl = document.getElementById('conn');
  const urlEl = document.getElementById('url');

  // 当前标签页
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    urlEl.textContent = tab ? (tab.url || '(无 URL)') : '(无活动标签)';
  } catch (e) {
    urlEl.textContent = '(读取失败)';
  }

  // 主程序连通性（扫描发现端口）
  const port = await findMainPort();
  if (port) {
    connEl.textContent = `已连接 (端口 ${port})`;
    connEl.className = 'ok';
  } else {
    connEl.textContent = '未连接（主程序未运行？）';
    connEl.className = 'bad';
  }
}

refresh();