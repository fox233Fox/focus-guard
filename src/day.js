// 日层（V2-7 / V2-9 / V2-14 / V3-1 ~ V3-5）
//
// 日层 = 一个「工作日」容器：监督开关、块列表、当日日志。
// 生命周期 = 程序运行期间。
//
// ⚠ v3：日层不再持有休息额度账本（V3-1）。
//   用户实测纠正：「关闭这一次的块，时间不应该继承到下一次，应该释放掉」。
//   所以额度改为**块内派生**（见 block.js 的 creditTotalMs / creditLeftMs），
//   块一结束自然归零，日层只负责串联与统计。

const { Block } = require('./block');
const { Escalation } = require('./escalation');

const DEFAULTS = {
  blockMinMs: 25 * 60000,
  blockMaxMs: 90 * 60000,
  restStartMs: 25 * 60000,
  urgeGraceMs: 500,
  silenceMs: 15 * 60000,
};

class Day {
  constructor(cfg = {}) {
    this.cfg = Object.assign({}, DEFAULTS, cfg);
    this.startedAt = 0;
    this.endedAt = 0;
    this.supervising = false;
    this.endReason = '';

    this.blocks = [];             // 已结算块
    this.current = null;          // 当前块（Block）

    this.silenceUntil = 0;
    this.silenceReason = '';

    this.nbDistractStart = 0;     // 无块时走神计时
    this.nbUrged = false;
    this.nbEsc = new Escalation(this.cfg);
    this.log = [];

    this._nextBlockId = 1;
  }

  start(now) {
    this.startedAt = now;
    this.supervising = true;
    this.log.push({ t: now, type: 'dayStart' });
  }

  end(now, reason = '') {
    if (this.current) {
      const s = this.current.settle(now, 'dayEnd');
      this._onSettled(now, s);
    }
    this.supervising = false;
    this.endedAt = now;
    this.endReason = reason;
    this.log.push({ t: now, type: 'dayEnd', reason });
    return this.getSummary(now);
  }

  beginBlock(now, intent = '') {
    if (!this.supervising) return { ok: false, reason: 'notSupervising' };
    if (this.current) return { ok: false, reason: 'blockRunning' };
    const b = new Block(this.cfg, { intent, now, id: this._nextBlockId++ });
    this.current = b;
    this.log.push({ t: now, type: 'blockStart', id: b.id, intent: b.intent });
    return { ok: true, block: b };
  }

  setUrge(text) {
    if (this.current) this.current.setUrge(text);
  }

  setIntent(intent) {
    if (this.current) this.current.setIntent(intent);
  }

  /** 能不能正常结束当前块（V3-4） */
  canSettle() {
    return !!(this.current && this.current.canSettle());
  }

  /**
   * 结算当前块。
   * V3-4：不到最小时长且非强制 → 拒绝，返回 null，由上层走摩擦流程。
   * @param {number} now
   * @param {string} reason manual | max | awayBreak | dayEnd | discarded
   * @param {boolean} [force] 走完摩擦后强制结算
   * @returns {object|null} summary 或 null（被拒绝）
   */
  settleBlock(now, reason = 'manual', force = false) {
    if (!this.current) return null;
    if (!force && reason === 'manual' && !this.current.canSettle()) return null;
    const s = this.current.settle(now, reason);
    this._onSettled(now, s);
    return s;
  }

  /** 被拒绝时告诉上层还差多少 */
  settleBlockInfo(now) {
    if (!this.current) return null;
    return {
      canSettle: this.current.canSettle(),
      focusMs: this.current.focusMs,
      minMs: this.cfg.blockMinMs,
      remainMs: Math.max(0, this.cfg.blockMinMs - this.current.focusMs),
    };
  }

  // ---------- 休息（V3-2 / V3-3 / V3-5）----------

  /** 进入显式休息（额度按墙钟消耗） */
  startRest(now) {
    if (!this.current) return { ok: false, reason: 'noBlock' };
    if (!this.current.beginRest(now)) {
      return { ok: false, reason: 'noCredit', creditLeftMs: this.current.creditLeftMs() };
    }
    this.log.push({ t: now, type: 'restStart', id: this.current.id });
    return { ok: true, creditLeftMs: this.current.creditLeftMs() };
  }

  /** 提前结束休息：剩余额度释放，不继承 */
  endRest(now) {
    if (!this.current) return null;
    const r = this.current.endRest(now);
    if (r) this.log.push({ t: now, type: 'restEnd', releasedMs: r.releasedMs });
    return r;
  }

  tick(now, judgment) {
    if (!this.supervising) return [];
    const acts = [];

    // ---- 静默（开会/共享屏幕）----
    if (this.silenceUntil) {
      if (now < this.silenceUntil) return acts;
      this.silenceUntil = 0;
      this.silenceReason = '';
      acts.push({ type: 'silenceEnd' });
      this.log.push({ t: now, type: 'silenceEnd' });
    }

    // ---- 有块：交给块层 ----
    if (this.current) {
      const inner = this.current.tick(now, judgment);
      for (const a of inner) {
        if (a.type === 'settle') {
          this._onSettled(now, a.summary);
          acts.push({ type: 'blockSettled', summary: a.summary });
        } else {
          if (a.type === 'restStart' || a.type === 'restEnd') {
            this.log.push({ t: now, type: a.type, creditLeftMs: a.creditLeftMs });
          }
          acts.push(a);
        }
      }
      return acts;
    }

    // ---- 无块：同样走完整升级阶梯（v2 修正 B1）----
    if (judgment.state === 'distract' && !judgment.away) {
      const site = judgment.site || '';
      if (!this.nbDistractStart) {
        this.nbDistractStart = now;
        this.nbUrged = false;
        this.nbEsc.reset();
      }
      if (!this.nbUrged) {
        if (now - this.nbDistractStart >= this.cfg.urgeGraceMs) {
          this.nbUrged = true;
          this.nbEsc.begin(now, site);
          acts.push({
            type: 'urge', needIntent: true, site,
            distractMs: now - this.nbDistractStart,
          });
        }
      } else {
        for (const a of this.nbEsc.tick(now, site)) {
          acts.push(Object.assign({ noBlock: true }, a));
        }
      }
    } else if (this.nbDistractStart) {
      this.nbDistractStart = 0;
      this.nbUrged = false;
      this.nbEsc.reset();
    }
    return acts;
  }

  _onSettled(now, summary) {
    this.blocks.push(summary);
    this.current = null;
    this.nbDistractStart = 0;
    this.nbUrged = false;
    this.nbEsc.reset();
    this.log.push({
      t: now, type: 'blockSettled', id: summary.id,
      creditTotalMs: summary.creditTotalMs,
      creditLeftMs: summary.creditLeftMs,
    });
  }

  /** 静默（开会/共享屏幕）——必须带理由，进日志 */
  silence(now, ms, reason) {
    const use = (ms && ms > 0) ? ms : this.cfg.silenceMs;
    this.silenceUntil = now + use;
    this.silenceReason = String(reason || '').trim();
    this.log.push({ t: now, type: 'silence', ms: use, reason: this.silenceReason });
    return { ok: true, until: this.silenceUntil };
  }

  pause(now, reason) {
    this.supervising = false;
    this.log.push({ t: now, type: 'pause', reason: String(reason || '') });
  }

  reconfigure(cfg) {
    this.cfg = Object.assign({}, this.cfg, cfg);
    if (this.current) {
      this.current.cfg = Object.assign({}, this.current.cfg, cfg);
      this.current.esc.cfg = Object.assign({}, this.current.esc.cfg, cfg);
    }
    this.nbEsc.cfg = Object.assign({}, this.nbEsc.cfg, cfg);
  }

  resume(now) {
    this.supervising = true;
    this.log.push({ t: now, type: 'resume' });
  }

  getStatus(now) {
    const t = now || Date.now();
    const b = this.current;
    const creditLeftMs = b ? b.creditLeftMs() : 0;
    const onBreak = !!(b && (b.state === 'rest' || b.consumingRest));
    return {
      supervising: this.supervising,
      dayStart: this.startedAt,
      onBreak,
      breakLeftMs: onBreak ? creditLeftMs : 0,
      creditLeftMs,
      creditTotalMs: b ? b.creditTotalMs() : 0,
      restStartMs: this.cfg.restStartMs,
      silenced: !!this.silenceUntil && t < this.silenceUntil,
      // 无块状态下的走神计时（摩擦卡要用它显示时长）
      nbDistractMs: this.nbDistractStart ? (t - this.nbDistractStart) : 0,
      // 兼容旧字段
      creditsMs: creditLeftMs,
      earnedMs: b ? b.creditTotalMs() : 0,
      spentMs: b ? b.restUsedMs : 0,
      block: b ? {
        id: b.id,
        intent: b.intent,
        focusMs: b.focusMs,
        distractMs: b.distractMs,
        awayMs: b.awayMs,
        isDistracting: !!b.distractStart,
        currentSite: b.distractSite || b.restSite || '',
        restSite: b.restSite || '',
        state: b.state,
        minOk: b.isMinOk(),
        canSettle: b.canSettle(),
        remainToMinMs: Math.max(0, this.cfg.blockMinMs - b.focusMs),
        minMs: this.cfg.blockMinMs,
        maxMs: b.cfg.blockMaxMs,
        creditLeftMs,
        creditTotalMs: b.creditTotalMs(),
        // V4-7：当前统计窗口内的页面切换次数（主界面展示）
        switchRecent: b.switchWatch.recentCount(t),
        switchThreshold: this.cfg.switchThreshold || 8,
        switchWindowMs: this.cfg.switchWindowMs || 120000,
      } : null,
      blockCount: this.blocks.length,
    };
  }

  getSummary(now) {
    const end = this.endedAt || now || Date.now();
    const blocks = this.blocks.slice();
    if (this.current) blocks.push(this.current.summary(end));
    const focusMs = blocks.reduce((s, b) => s + (b.focusMs || 0), 0);
    const distractMs = blocks.reduce((s, b) => s + (b.distractMs || 0), 0);
    const awayMs = blocks.reduce((s, b) => s + (b.awayMs || 0), 0);
    const creditTotalMs = blocks.reduce((s, b) => s + (b.creditTotalMs || 0), 0);
    const creditUsedMs = blocks.reduce((s, b) => s + (b.creditUsedMs || 0), 0);
    const episodes = [];
    for (const b of blocks) {
      for (const ep of (b.episodes || [])) {
        episodes.push(Object.assign({ blockIntent: b.intent, blockId: b.id }, ep));
      }
    }
    return {
      startedAt: this.startedAt,
      endedAt: end,
      durationMs: Math.max(0, end - this.startedAt),
      focusMs,
      distractMs,
      awayMs,
      blocks,
      episodes,
      blockCount: blocks.length,
      creditTotalMs,
      creditUsedMs,
      // 兼容旧字段
      earnedMs: creditTotalMs,
      spentMs: creditUsedMs,
      creditsMs: 0,
      endReason: this.endReason,
      log: this.log.slice(),
    };
  }
}

module.exports = { Day, DEFAULTS };
