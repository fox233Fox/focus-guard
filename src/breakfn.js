// 休息时长函数（V2-19）—— 非线性：固定离座开销 + 疲劳超线性项
//
// break(T) = BASE + T^EXP / DIV        （T = 块专注分钟，结果 = 休息分钟）
//
// 为什么不是线性比例（如「专注 1 小时换 5 分钟」）：
//   ① 疲劳累积是超线性的（努力-恢复模型）：块越长，单位时间产出疲劳越多，
//      所以休息分钟数必须比线性增长得更快。
//   ② 休息本身有固定开销（离座、倒水、看远处），与块长无关 → BASE。
//   ③ 证据：Albulescu et al. 2022 meta（22 项实验，N=2335）发现休息越长、
//      绩效提升越大，且高耗竭任务需要超过 10 分钟的休息。
//
// 锚点：25→5（番茄）／45→10（本项目基线）／90→25（上界）
// 必须说明：没有任何研究直接给出 f(T)。这是按三个锚点拟合的可解释函数，
//   参数（BASE/EXP/DIV/MIN/MAX）全部可调，跑两周后用用户自己的数据校准。

const DEFAULTS = {
  base: 2,      // 固定离座开销（分钟）
  exp: 1.5,     // 疲劳超线性指数
  div: 37,      // 缩放因子（使 45 分钟块 ≈ 10 分钟、90 分钟块顶到 25 分钟上限）
  minMin: 4,    // 休息下限（分钟）
  maxMin: 25,   // 休息上限（分钟）
};

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * 由块专注时长算休息时长（分钟，带小数）。
 * @param {number} blockMinutes 块专注分钟数
 * @param {object} [cfg] 可覆盖 DEFAULTS 的任意项
 * @returns {number} 休息分钟数
 */
function breakMinutes(blockMinutes, cfg) {
  const c = Object.assign({}, DEFAULTS, cfg || {});
  const t = Math.max(0, Number(blockMinutes) || 0);
  const raw = c.base + Math.pow(t, c.exp) / c.div;
  return clamp(raw, c.minMin, c.maxMin);
}

/**
 * 由块专注毫秒数算休息毫秒数（取整到分钟）。
 * 只用 focusMs 作为基数：走神时间不赚休息。
 * @param {number} blockMs
 * @param {object} [cfg]
 * @returns {number} 休息毫秒数
 */
function breakMs(blockMs, cfg) {
  const mins = breakMinutes((Number(blockMs) || 0) / 60000, cfg);
  return Math.round(mins) * 60000;
}

module.exports = { breakMinutes, breakMs, DEFAULTS };
