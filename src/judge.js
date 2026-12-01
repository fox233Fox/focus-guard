// 判定模块 —— 纯函数，便于无头测试
// 规则（白名单制，对齐 D3/D4/D5/D17）：
//   前台窗口不是浏览器 → 专注（非浏览器默认放行，D5）
//   前台是浏览器 → 看活动标签页 URL：
//     命中目标站(targetSites) → 专注（明确白名单）
//     浏览器内部页/新标签页(edge://, about:, 新标签) → 专注（不是真分心）
//     其它一切 http/https 网页 → 走神（默认拒绝！白名单核心）
//     无标签页信息/扩展未上报 → 走神（fail-closed，宁可误报也不放过）
// 分心站列表(distractSites)仅用于「标记是哪个已知分心站」，不再决定放行与否。

// 浏览器进程名（小写、不含 .exe）
const BROWSER_PROCESSES = new Set(['msedge', 'chrome', 'firefox']);

// 已知分心站（仅用于 detail 标注，命中显示站名；未命中也照样走神）
const DEFAULT_DISTRACT_SITES = [
  'bilibili.com', 'b23.tv',
  'xiaohongshu.com', 'xhslink.com',
  'zhihu.com',
  'weibo.com', 'weibo.cn',
  'douyin.com', 'iesdouyin.com',
  'youtube.com', 'youtu.be',
  'tieba.baidu.com',
  'douyu.com', 'huya.com',
  'toutiao.com',
];
const DEFAULT_TARGET_SITES = [];

// 浏览器内部页/新标签页前缀（这些不是真分心，放行）
const INTERNAL_PREFIXES = [
  'edge://', 'about:', 'chrome://', 'view-source:',
  'https://www.bing.com/?form=', // Edge 默认新标签页（部分版本）
];
// 新标签页特征（URL 命中即视为空白新标签）
const NEW_TAB_MARKERS = ['newtab', 'new-tab', '/ntp', 'bing.com/?form'];

function isInternalOrNewTab(url) {
  if (INTERNAL_PREFIXES.some((p) => url.startsWith(p))) return true;
  if (NEW_TAB_MARKERS.some((m) => url.includes(m))) return true;
  return false;
}

/**
 * 判定当前是否走神。
 * @param {{process:string, title:string}} foreground 前台窗口信息（process 小写、不含 .exe）
 * @param {{url:string, title:string}|null} tab 当前活动标签页（浏览器才有）
 * @param {{distractSites?:string[], targetSites?:string[]}} [cfg] 可选配置
 * @returns {{state:'focus'|'distract', site:string, detail:string}}
 */
function judge(foreground, tab, cfg) {
  const distractSites = (cfg && cfg.distractSites) ? cfg.distractSites : DEFAULT_DISTRACT_SITES;
  const targetSites = (cfg && cfg.targetSites) ? cfg.targetSites : DEFAULT_TARGET_SITES;

  const proc = (foreground && foreground.process ? foreground.process : '').toLowerCase();

  // 非浏览器 → 默认放行（D5，用户明确决定）
  if (!BROWSER_PROCESSES.has(proc)) {
    return { state: 'focus', site: '', detail: `非浏览器应用 ${proc || '?'} → 默认放行` };
  }

  // ===== 浏览器：白名单制，默认拒绝 =====
  const url = (tab && tab.url ? tab.url : '').toLowerCase();

  // 无 URL / 非网页协议：区分「内部页(放行)」和「真不知(走神)」
  if (!url) {
    return { state: 'distract', site: '(未知)', detail: `前台 ${proc}，无标签页信息 → 默认走神(fail-closed)` };
  }
  if (!/^https?:/.test(url)) {
    // edge:// / about: 等内部页 → 放行（不是真分心）
    return { state: 'focus', site: '', detail: `前台 ${proc}，浏览器内部页 → 专注` };
  }

  // 目标站优先（明确白名单）
  const hitTarget = targetSites.find((s) => url.includes(s));
  if (hitTarget) {
    return { state: 'focus', site: hitTarget, detail: `前台 ${proc} → 目标站 ${hitTarget}` };
  }

  // 内部页/新标签页（http 形式的空白新标签）→ 放行
  if (isInternalOrNewTab(url)) {
    return { state: 'focus', site: '', detail: `前台 ${proc}，新标签页/内部页 → 专注` };
  }

  // 其它一切网页 → 走神（默认拒绝，白名单核心）
  // 命中已知分心站则标注站名，否则标注为「未在白名单」
  const hitDistract = distractSites.find((s) => url.includes(s));
  const siteLabel = hitDistract || '(未在白名单)';
  return { state: 'distract', site: siteLabel, detail: `前台 ${proc} → 走神 ${siteLabel}` };
}

module.exports = { judge, BROWSER_PROCESSES, DEFAULT_DISTRACT_SITES, DEFAULT_TARGET_SITES };