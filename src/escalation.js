// 走神升级阶梯 —— 纯逻辑，块层与「无块状态」共用
//
// 为什么单独抽出来（v2 修正）：原实现里「没声明块」时只弹一次卡片，
// 之后既不提醒也不阻止 → 打开浏览器摸鱼完全没人管，强制力归零。
// 用户实测：等 30 秒，程序不仅没强制退出，连提醒都停了。
// 现在块层与无块状态走同一条阶梯，差别只在于有没有任务声明。
//
// 阶梯：进入摩擦（1 次） → 持续提醒（每 remindIntervalMs，逐级升压）
//       → 阻止 stage1（切回目标/最小化分心窗口） → [锁屏] → 引导结束

const DEFAULTS = {
  remindIntervalMs: 4000,
  remindMaxLevel: 4,
  blockAfterReminds: 3,
  // V3-10：走神满 8 秒就强制收走页面（用户要求「十秒内直接退出」）。
  // 加上 0.5s 宽限 + 0.4s 轮询粒度，实际约 8.5~9 秒。
  blockAfterMs: 8000,
  blockStage2Ms: 20000,
  blockRepeatMs: 10000,   // 阻止后仍走神：每这么久再强制一次（用户还原窗口就再收走）
  lockEnabled: false,
};

class Escalation {
  constructor(cfg = {}) {
    this.cfg = Object.assign({}, DEFAULTS, cfg);
    this.reset();
  }

  reset() {
    this.startAt = 0;
    this.site = '';
    this.remindCount = 0;
    this.lastRemindAt = 0;
    this.stage = 0;
    this.lastBlockAt = 0;
  }

  /**
   * 冻结计时：把内部时间戳整体平移。
   * 用于「暂时拿不到判定」（切标签页/页面加载时扩展会短暂上报空 url → unknown）：
   * 这段时间不推进升级阶梯，但也不能把已有的走神段清零 ——
   * 否则「已走神 N 秒」和阻止倒计时每切一次页就重新从 0 开始。
   */
  shift(dt) {
    if (!this.startAt || !(dt > 0)) return;
    this.startAt += dt;
    this.lastRemindAt += dt;
    if (this.lastBlockAt) this.lastBlockAt += dt;
  }

  get active() {
    return this.startAt > 0;
  }

  /**
   * 开始一段走神。firstRemindDelayMs：首条提醒相对现在的延迟，
   * 让「进入摩擦卡」和「第一条提醒」不要同一秒一起弹。
   */
  begin(now, site) {
    this.startAt = now;
    this.site = site || '';
    this.remindCount = 0;
    this.lastRemindAt = now;
    this.stage = 0;
    this.lastBlockAt = 0;
  }

  /**
   * 每秒推进一次。
   * @param {number} now
   * @param {string} [site] 当前站点（换站仍算连续走神，只更新显示）
   * @returns {Array<object>} remind / block 动作
   */
  tick(now, site) {
    const acts = [];
    if (!this.startAt) return acts;
    if (site) this.site = site;

    const distractMs = now - this.startAt;
    const shouldBlock = this.remindCount >= this.cfg.blockAfterReminds
      || distractMs >= this.cfg.blockAfterMs;

    if (shouldBlock) {
      const sinceLast = now - this.lastBlockAt;
      if (this.stage === 0) {
        this.stage = 1;
        this.lastBlockAt = now;
        acts.push({ type: 'block', stage: 1, site: this.site, distractMs });
      } else if (this.stage === 1) {
        // 配置了锁屏且已到升级时间 → 锁屏
        if (this.cfg.lockEnabled && sinceLast >= this.cfg.blockStage2Ms) {
          this.stage = 2;
          this.lastBlockAt = now;
          acts.push({ type: 'block', stage: 2, site: this.site, distractMs });
        } else if (sinceLast >= this.cfg.blockRepeatMs) {
          // 还没到锁屏时间：每 blockRepeatMs 再强制一次
          // 关键：用户手动还原窗口后，10 秒内会再被收走 —— 只切一次等于没有强制
          this.lastBlockAt = now;
          acts.push({ type: 'block', stage: 1, site: this.site, distractMs, repeat: true });
        }
      } else if (this.stage === 2 && sinceLast >= this.cfg.blockRepeatMs) {
        // 锁屏后还在走神 → 回到切窗口循环，继续收走
        this.stage = 1;
        this.lastBlockAt = now;
        acts.push({ type: 'block', stage: 1, site: this.site, distractMs, repeat: true });
      }
    }

    if ((now - this.lastRemindAt) >= this.cfg.remindIntervalMs) {
      this.remindCount++;
      this.lastRemindAt = now;
      acts.push({
        type: 'remind',
        level: Math.min(this.remindCount, this.cfg.remindMaxLevel),
        distractMs,
        site: this.site,
        blocking: shouldBlock,
      });
    }
    return acts;
  }
}

module.exports = { Escalation, DEFAULTS };
