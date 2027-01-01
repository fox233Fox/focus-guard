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

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/\.+$/, ''); } catch (e) { return ''; }
}

function normalizeDomain(domain) {
  return String(domain || '').trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
}

/** 域名后缀匹配：example.com 命中自身与子域，但不命中 notexample.com */
function hostMatches(host, domain) {
  const h = String(host || '').toLowerCase().replace(/\.+$/, '');
  const d = normalizeDomain(domain);
  if (!h || !d) return false;
  return h === d || h.endsWith('.' + d);
}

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
 * @returns {{state:'focus'|'distract'|'unknown', site:string, detail:string, reason?:string}}
 */
function _judgeCore(foreground, tab, cfg) {
  const distractSites = (cfg && cfg.distractSites) ? cfg.distractSites : DEFAULT_DISTRACT_SITES;
  const targetSites = (cfg && cfg.targetSites) ? cfg.targetSites : DEFAULT_TARGET_SITES;

  const proc = (foreground && foreground.process ? foreground.process : '').toLowerCase();

  // 非浏览器 → 默认放行（D5，用户明确决定）
  if (!BROWSER_PROCESSES.has(proc)) {
    return { state: 'focus', site: '', detail: `非浏览器应用 ${proc || '?'} → 默认放行` };
  }

  // ===== 浏览器：白名单制，默认拒绝 =====
  const url = (tab && tab.url ? tab.url : '').toLowerCase();

  // 拿不到标签页 → 第三态 unknown（V4-5）
  //
  // 旧实现在这里是 fail-closed：判成走神。设计意图是「宁可误报也不放过」，
  // 但实测代价极大 —— 扩展一旦没连上，**每一个网页都被判成走神**，
  // 用户会被无差别收走浏览器、点「放行此站」还会因为没有域名而失效。
  // 现在改成 unknown：不算走神、不算专注、不升级，由上层显式提示「扩展未连接」。
  // 理由：看不见的时候惩罚用户，比看不见的时候明确告诉他，糟糕得多。
  if (!url) {
    return {
      state: 'unknown', site: '(未知)', reason: 'noTab',
      detail: `前台 ${proc}，扩展未上报标签页 → 无法判定（需检查扩展是否已加载）`,
    };
  }
  if (!/^https?:/.test(url)) {
    // edge:// / about: 等内部页 → 放行（不是真分心）
    return { state: 'focus', site: '', detail: `前台 ${proc}，浏览器内部页 → 专注` };
  }

  const host = hostOf(url);

  // 目标站优先（明确白名单）：按域名后缀匹配，避免 notexample.com 命中 example.com
  const hitTarget = targetSites.find((s) => hostMatches(host, s));
  if (hitTarget) {
    return { state: 'focus', site: hitTarget, detail: `前台 ${proc} → 目标站 ${hitTarget}` };
  }

  // 内部页/新标签页（http 形式的空白新标签）→ 放行
  if (isInternalOrNewTab(url)) {
    return { state: 'focus', site: '', detail: `前台 ${proc}，新标签页/内部页 → 专注` };
  }

  // 其它一切网页 → 走神（默认拒绝，白名单核心）
  // 命中已知分心站则标注站名，否则标注为「未在白名单」
  const hitDistract = distractSites.find((s) => hostMatches(host, s));
  const siteLabel = hitDistract || '(未在白名单)';
  return { state: 'distract', site: siteLabel, detail: `前台 ${proc} → 走神 ${siteLabel}` };
}

/**
 * 判定当前是否走神（对外入口）。附带 away=false，由 applyIdle 覆盖。
 */
function judge(foreground, tab, cfg) {
  const j = _judgeCore(foreground, tab, cfg);
  j.away = false;
  // V4-7：把 URL 一起带出去，供「频繁切页面」检测使用。
  // 非浏览器或没有标签页时为空串。
  j.url = (tab && tab.url) ? String(tab.url) : '';
  return j;
}

/**
 * 叠加「离开 PC」判定（v2 V2-18）。
 * 规则：键鼠空闲够久 **且** 前台不是分心站 → 视为离开（可能在别处干活）。
 * 若前台就是分心站，空闲再久也算走神——人在看视频，不是离开。
 * @param {{state:string, site?:string}} j judge() 的结果
 * @param {number} idleMs 全局键鼠空闲毫秒数
 * @param {object} [cfg] 需要 idleAwayMs
 */
function applyIdle(j, idleMs, cfg) {
  const threshold = (cfg && cfg.idleAwayMs) || 5 * 60000;
  const away = (Number(idleMs) || 0) >= threshold && j.state !== 'distract';
  return Object.assign({}, j, { away });
}

module.exports = {
  judge, applyIdle,
  hostOf, hostMatches,
  BROWSER_PROCESSES, DEFAULT_DISTRACT_SITES, DEFAULT_TARGET_SITES,
};
