// 时间口径工具（V6）—— 纯函数，便于无头测试
//
// 这里放三件与「什么时候算新的一天 / 什么时候自动开块」相关的判断，
// main.js 只负责调用，不自己算，避免 GUI 集成层里藏着不可测的逻辑。
//
//   dayKeyOf      当前本地日期 key（日切点默认 0 = 00:00）
//   dayBoundaryAt 最近一次日切点的时间戳（旧日结束 / 新日开始用）
//   shouldAutoBlock 启动/跨天/唤醒后，是否已经出现「等待起点之后」的键鼠输入

/**
 * 当前本地日期 key。
 * @param {number} now
 * @param {number} [boundaryHour] 日切点（0 = 本地时间 00:00）
 * @returns {string} YYYY-MM-DD
 */
function dayKeyOf(now, boundaryHour = 0) {
  const h = Number(boundaryHour) || 0;
  const d = new Date(now - h * 3600000);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
    + '-' + String(d.getDate()).padStart(2, '0');
}

/**
 * 最近一次日切点的时间戳。
 * @param {number} now
 * @param {number} [boundaryHour]
 * @returns {number}
 */
function dayBoundaryAt(now, boundaryHour = 0) {
  const h = Number(boundaryHour) || 0;
  const d = new Date(now);
  d.setHours(h, 0, 0, 0);
  if (d.getTime() > now) d.setDate(d.getDate() - 1);
  return d.getTime();
}

/**
 * 是否应该「检测到键鼠活动后自动开块」。
 *
 * 关键点：不能只看 idleMs 小 —— 刚开机时 GetLastInputInfo 的时间戳可能就在
 * 开机那一刻，idleMs 很小，会被误判成「用户已经在操作」。所以要求输入时间
 * 晚于等待起点（waitSince），也就是「等待开始之后真的动过键鼠」。
 *
 * @param {{pending:boolean, waitSince:number, now:number, idleMs:number,
 *          hasBlock:boolean, onBreak:boolean}} s
 * @returns {boolean}
 */
function shouldAutoBlock(s) {
  if (!s || !s.pending) return false;
  if (s.hasBlock || s.onBreak) return false;
  const lastInputAt = Number(s.now) - (Number(s.idleMs) || 0);
  return lastInputAt >= Number(s.waitSince);
}

module.exports = { dayKeyOf, dayBoundaryAt, shouldAutoBlock };
