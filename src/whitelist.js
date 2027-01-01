// 永久白名单的输入归一化（纯函数，便于无头测试）
//
// 用户手动提交时可能给的是：裸域名、带协议的整条 URL、带路径的地址、
// 或者一次粘贴一串（逗号/空格/换行分隔）。统一归一化成 judge.js 认识的域名，
// 白名单判定本身是「域名后缀匹配」，所以 www 前缀原样保留即可。

/**
 * 单个输入 → 域名（不合法返回 ''）
 * @param {string} raw
 * @returns {string}
 */
function normalizeDomainInput(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s.includes('://')) {
    try { s = new URL(s).hostname; } catch (e) { return ''; }
  } else if (s.includes('/')) {
    s = s.split('/')[0];
  }
  s = s.replace(/^\*\./, '').replace(/^\.+/, '').replace(/\.+$/, '');
  if (!s) return '';
  if (s === 'localhost') return s;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s)) return '';
  return s;
}

/**
 * 一段文本 → 去重后的域名数组（支持逗号/空格/分号/换行批量粘贴）
 * @param {string} text
 * @returns {string[]}
 */
function parseDomainList(text) {
  const out = [];
  for (const part of String(text || '').split(/[\s,;，；、]+/)) {
    const d = normalizeDomainInput(part);
    if (d && !out.includes(d)) out.push(d);
  }
  return out;
}

/**
 * 数组 → 归一化去重后的数组（保存时用）
 * @param {string[]} list
 * @returns {string[]}
 */
function normalizeSiteList(list) {
  const out = [];
  for (const item of (Array.isArray(list) ? list : [])) {
    const d = normalizeDomainInput(item);
    if (d && !out.includes(d)) out.push(d);
  }
  return out;
}

module.exports = { normalizeDomainInput, parseDomainList, normalizeSiteList };
