// 专注 session 状态机 —— 纯逻辑，时间用注入的 now()，便于无头测试
// 对齐决策：D10 提醒分级 / D11 触发阻止 / D12 阻止逐次升级 / D13 手动 session
//
// 用法：每秒 tick(now, judgment) 一次，返回动作数组 [{type, ...}]，由 main.js 渲染。
//   动作类型：remind（提醒，带 level/distractMs）| block（阻止，带 stage）| promptEnd（引导结束填理由）

class FocusSession {
  /**
   * @param {object} cfg
   * @param {number} cfg.remindIntervalMs  提醒重复间隔（D10：3000~5000，默认 4000）
   * @param {number} cfg.remindMaxLevel    提醒升级上限（声音/视觉分级数）
   * @param {number} cfg.blockAfterReminds 连续提醒多少次后进入阻止（D11：10）
   * @param {number} cfg.blockAfterMs      走神累计多久后进入阻止（D11：90s≈1.5min）
   * @param {boolean} cfg.lockEnabled      锁屏是否启用（D-T3：默认关）
   * @param {number} cfg.blockStage2Ms     阻止 stage1 后多久升级 stage2（默认 20s）
   * @param {number} cfg.blockStage3Ms     stage2 后多久引导结束（默认 20s）
   */
  constructor(cfg = {}) {
    this.cfg = Object.assign({
      remindIntervalMs: 4000,
      remindMaxLevel: 4,
      blockAfterReminds: 10,
      blockAfterMs: 90000,
      lockEnabled: false,
      blockStage2Ms: 20000,
      blockStage3Ms: 20000,
    }, cfg);

    this.active = false;
    this.startedAt = 0;
    this.endedAt = 0;
    this.endReason = '';

    // 当前走神 streak
    this.distractStart = 0;   // 本次走神开始时间（0=未走神）
    this.distractSite = '';
    this.remindCount = 0;     // 本次走神已提醒次数
    this.lastRemindAt = 0;
    this.blockStage = 0;      // 0=未阻止 1=切窗口 2=锁屏/引导 3=已引导结束
    this.lastBlockAt = 0;

    // 累计统计（整个 session）
    this.totalDistractMs = 0;
    this.distractEpisodes = []; // {site, startAt, durationMs}
    this.lastTickAt = 0;
  }

  start(now) {
    this.active = true;
    this.startedAt = now;
    this.endedAt = 0;
    this.endReason = '';
    this._resetStreak();
    this.totalDistractMs = 0;
    this.distractEpisodes = [];
    this.lastTickAt = now;
  }

  _resetStreak() {
    this.distractStart = 0;
    this.distractSite = '';
    this.remindCount = 0;
    this.lastRemindAt = 0;
    this.blockStage = 0;
    this.lastBlockAt = 0;
  }

  /** 结束 session，返回小结 */
  end(now, reason = '') {
    // 若结束时正在走神，把最后一段也算进去
    if (this.active && this.distractStart) {
      this._closeEpisode(now);
    }
    this.active = false;
    this.endedAt = now;
    this.endReason = reason;
    return this.getSummary();
  }

  _closeEpisode(now) {
    const dur = now - this.distractStart;
    this.totalDistractMs += dur;
    this.distractEpisodes.push({
      site: this.distractSite,
      startAt: this.distractStart,
      durationMs: dur,
    });
  }

  /**
   * 每秒调用。judgment = {state:'focus'|'distract', site, detail}
   * @returns {Array<object>} 动作列表
   */
  tick(now, judgment) {
    if (!this.active) return [];
    const actions = [];
    const dt = this.lastTickAt ? (now - this.lastTickAt) : 0;
    this.lastTickAt = now;

    if (judgment.state === 'distract') {
      // 开始新一段走神
      if (!this.distractStart) {
        this.distractStart = now;
        this.distractSite = judgment.site || '';
        this.remindCount = 0;
        this.blockStage = 0;
      } else if (judgment.site && judgment.site !== this.distractSite) {
        // 换了分心站仍是走神：保持计时累加（连续走神），只更新当前站点显示
        this.distractSite = judgment.site;
      }

      const distractMs = now - this.distractStart;

      // 进入阻止阶段判定（D11）
      const shouldBlock = (this.remindCount >= this.cfg.blockAfterReminds) ||
                          (distractMs >= this.cfg.blockAfterMs);

      if (shouldBlock) {
        // 阻止逐次升级（D12）
        if (this.blockStage === 0) {
          this.blockStage = 1;
          this.lastBlockAt = now;
          actions.push({ type: 'block', stage: 1, site: this.distractSite, distractMs });
        } else if (this.blockStage === 1 && (now - this.lastBlockAt) >= this.cfg.blockStage2Ms) {
          this.blockStage = this.cfg.lockEnabled ? 2 : 3;
          this.lastBlockAt = now;
          if (this.cfg.lockEnabled) {
            actions.push({ type: 'block', stage: 2, site: this.distractSite, distractMs });
          } else {
            actions.push({ type: 'promptEnd', site: this.distractSite, distractMs });
          }
        } else if (this.blockStage === 2 && (now - this.lastBlockAt) >= this.cfg.blockStage3Ms) {
          this.blockStage = 3;
          this.lastBlockAt = now;
          actions.push({ type: 'promptEnd', site: this.distractSite, distractMs });
        }
        // 阻止阶段仍持续提醒（但频率不变），保证「直到回到应用」
        if ((now - this.lastRemindAt) >= this.cfg.remindIntervalMs) {
          this.remindCount++;
          this.lastRemindAt = now;
          actions.push({ type: 'remind', level: this._remindLevel(), distractMs, site: this.distractSite, blocking: true });
        }
      } else {
        // 提醒阶段（D10）
        const isFirst = this.remindCount === 0;
        const due = (now - this.lastRemindAt) >= this.cfg.remindIntervalMs;
        if (isFirst || due) {
          this.remindCount++;
          this.lastRemindAt = now;
          actions.push({ type: 'remind', level: this._remindLevel(), distractMs, site: this.distractSite, blocking: false });
        }
      }
    } else {
      // 回到专注：结束本段走神
      if (this.distractStart) {
        this._closeEpisode(now);
        actions.push({ type: 'returned', distractMs: now - this.distractStart, site: this.distractSite });
        this._resetStreak();
      }
    }

    return actions;
  }

  _remindLevel() {
    return Math.min(this.remindCount, this.cfg.remindMaxLevel);
  }

  // 当前状态摘要（托盘动态显示用）
  getStatus(now) {
    const t = now || Date.now();
    const isDistracting = !!(this.active && this.distractStart);
    const distractMs = isDistracting ? (t - this.distractStart) : 0;
    const focusMs = this.active ? Math.max(0, t - this.startedAt - this.totalDistractMs) : 0;
    return {
      active: this.active,
      isDistracting,
      currentSite: this.distractSite || '',
      distractMs,
      focusMs,
    };
  }

  getSummary() {
    const end = this.endedAt || this.lastTickAt;
    const durationMs = Math.max(0, end - this.startedAt);
    // 补上「正在进行、尚未结算」的走神段，避免中途看小结漏算（bug 修复）
    const openDistractMs = (this.active && this.distractStart)
      ? Math.max(0, end - this.distractStart) : 0;
    const totalDistractMs = this.totalDistractMs + openDistractMs;
    return {
      startedAt: this.startedAt,
      endedAt: end,
      durationMs,
      totalDistractMs,
      focusMs: Math.max(0, durationMs - totalDistractMs),
      distractEpisodes: this.distractEpisodes.slice(),
      distractCount: this.distractEpisodes.length + (openDistractMs > 0 ? 1 : 0),
      endReason: this.endReason,
    };
  }
}

module.exports = { FocusSession };