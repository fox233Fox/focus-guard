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
  restReturnGraceMs: 60000,
  pauseRemindMs: 30 * 60000,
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

    // V5-1：块间休息窗口。结算一个块时，把它挣到的休息**真正发下去**。
    // 旧实现里额度只活在块内，一结算就释放 —— 于是「结束这一块去休息」这个
    // 最自然的动作，恰好把刚挣到的休息丢掉了，人还站在分心网页上就被无块
    // 状态的升级阶梯按 8 秒强制收走。用户实测原话：「我结束一个专注时间想
    // 打开一个网页休息，我还有 14 分钟休息时间，应该是能看的」。
    this.restUntil = 0;
    this.restMs = 0;
    this.restStartedAt = 0;
    this.restSource = '';

    // V6：远程会话（入站 RDP）期间不计专注，单独记为 remote 段
    this.remoteMs = 0;
    this.remoteSegments = [];
    this.remoteStartAt = 0;

    this.nbDistractStart = 0;     // 无块时走神计时
    this.nbUrged = false;
    // V5-1：休息窗口刚结束时给一段「回来」宽限。
    // 提醒照常立刻出现（用户要的就是「到点才提醒」），但升级阶梯（强制收走）
    // 要等这段宽限过去 —— 否则休息计时归零的那一秒，人可能刚点开网页就被切走。
    this.nbHoldUntil = 0;
    this.nbEsc = new Escalation(this.cfg);
    this.log = [];

    // V8：用户主动暂停监督（不是收工）。块保留、时间冻结、完全不判定，
    // 只每隔 pauseRemindMs 提醒一次「已暂停多久，是否回到监管状态」。
    this.paused = false;
    this.pauseStartedAt = 0;
    this.pauseReason = '';
    this.pauseRemindAt = 0;
    // 无块走神计时的「上一拍」时间（unknown 冻结用，块层自己维护 lastTickAt）
    this._lastTickAt = 0;

    this._nextBlockId = 1;
  }

  start(now) {
    this.startedAt = now;
    this.supervising = true;
    this.paused = false;
    this.pauseStartedAt = 0;
    this.pauseReason = '';
    this.pauseRemindAt = 0;
    this.log.push({ t: now, type: 'dayStart' });
  }

  end(now, reason = '') {
    if (this.remoteStartAt) this.endRemote(now);
    if (this.current) {
      const s = this.current.settle(now, 'dayEnd');
      this._onSettled(now, s);
    }
    this.restUntil = 0;
    this.restMs = 0;
    this.restStartedAt = 0;
    this.restSource = '';
    this.supervising = false;
    this.paused = false;
    this.pauseStartedAt = 0;
    this.pauseReason = '';
    this.pauseRemindAt = 0;
    this.endedAt = now;
    this.endReason = reason;
    this.silenceUntil = 0;
    this.silenceReason = '';
    this.nbDistractStart = 0;
    this.nbUrged = false;
    this.nbHoldUntil = 0;
    this.nbEsc.reset();
    this.log.push({ t: now, type: 'dayEnd', reason });
    return this.getSummary(now);
  }

  // ---------- V6：远程会话 / 时间跳跃 ----------

  beginRemote(now) {
    if (this.remoteStartAt) return { ok: false, reason: 'remoteRunning' };
    this.remoteStartAt = now;
    if (this.current) this.current.beginRemote(now);
    this.nbDistractStart = 0;
    this.nbUrged = false;
    this.nbHoldUntil = 0;
    this.nbEsc.reset();
    this.log.push({ t: now, type: 'remoteStart' });
    return { ok: true };
  }

  endRemote(now) {
    if (!this.remoteStartAt) return null;
    const seg = {
      startAt: this.remoteStartAt,
      endAt: now,
      durationMs: Math.max(0, now - this.remoteStartAt),
    };
    this.remoteStartAt = 0;
    this.remoteMs += seg.durationMs;
    this.remoteSegments.push(seg);
    if (this.current) this.current.endRemote(now);
    this.nbDistractStart = 0;
    this.nbUrged = false;
    this.nbHoldUntil = 0;
    this.nbEsc.reset();
    this.log.push({ t: now, type: 'remoteEnd', durationMs: seg.durationMs });
    return seg;
  }

  /** 睡眠/挂起导致的时间跳跃：gap 不计入任何活动计时（休息/静默按墙钟自然过期） */
  shiftTime(now, gap) {
    if (!(gap > 0)) return;
    if (this.current) this.current.shiftTime(now, gap);
    if (this.remoteStartAt) this.remoteStartAt += gap;
    this._lastTickAt = now;
    this.nbDistractStart = 0;
    this.nbUrged = false;
    this.nbHoldUntil = 0;
    this.nbEsc.reset();
  }

  /**
   * 把距上次块计时基准的间隔整段跳过（静默 / 暂停 / 前台检测失败）。
   * 不计入专注、走神或离开，并重置无块走神阶梯。
   */
  skipTo(now) {
    let gap = 0;
    if (this.current) {
      gap = Math.max(0, now - this.current.lastTickAt);
      if (gap > 0) this.current.shiftTime(now, gap);
      else this.current.lastTickAt = now;
    }
    if (gap > 0 && this.remoteStartAt) this.remoteStartAt += gap;
    this._lastTickAt = now;
    this.nbDistractStart = 0;
    this.nbUrged = false;
    this.nbHoldUntil = 0;
    this.nbEsc.reset();
  }

  // ---------- 块间休息窗口（V5-1）----------

  /** 休息窗口还剩多少毫秒 */
  restWindowLeftMs(now) {
    if (!this.restUntil) return 0;
    return Math.max(0, this.restUntil - now);
  }

  /** 现在是否在休息窗口内（不判定、不提醒） */
  inRestWindow(now) {
    return !!this.restUntil && now < this.restUntil;
  }

  /**
   * 开一个休息窗口。
   * @param {number} now
   * @param {number} ms 休息时长（通常 = 结算块时剩余额度）
   * @param {string} [source] settle | manual
   */
  startRestWindow(now, ms, source = 'settle') {
    if (!this.supervising) return { ok: false, reason: 'notSupervising' };
    const use = Math.max(0, Math.round(Number(ms) || 0));
    if (!use) return { ok: false, reason: 'noMs' };
    this.restUntil = now + use;
    this.restMs = use;
    this.restStartedAt = now;
    this.restSource = source;
    this.log.push({ t: now, type: 'restWindowStart', ms: use, source });
    return { ok: true, restMs: use, until: this.restUntil };
  }

  /** 提前结束休息窗口：余额作废（与块内额度同一套语义，绝不继承） */
  endRestWindow(now) {
    if (!this.restUntil) return null;
    const left = this.restWindowLeftMs(now);
    const total = this.restMs;
    this.restUntil = 0;
    this.restMs = 0;
    this.restStartedAt = 0;
    this.restSource = '';
    this.log.push({ t: now, type: 'restWindowEnd', releasedMs: left, totalMs: total });
    return { releasedMs: left, totalMs: total };
  }

  /**
   * 今天算不算「已经干够活了」（V5-2）。
   * 判据：① 已有任一有效块（minOk）；② 或当前块已过最小时长；③ 或当日累计专注 ≥ blockMinMs。
   * 用途：收工 / 退出的摩擦分级 —— 达标的人不该再被 3 分钟 + 抄写拦住，
   * 那套摩擦是给「还没到 25 分钟就想关」的人准备的半提醒半惩罚。
   */
  workDoneToday() {
    if (this.current && this.current.isMinOk()) return true;
    let focus = 0;
    let anyOk = false;
    for (const b of this.blocks) {
      focus += (b.focusMs || 0);
      if (b.minOk) anyOk = true;
    }
    if (anyOk) return true;
    if (this.current) focus += this.current.focusMs;
    return focus >= this.cfg.blockMinMs;
  }

  beginBlock(now, intent = '') {
    if (!this.supervising) return { ok: false, reason: 'notSupervising' };
    if (this.current) return { ok: false, reason: 'blockRunning' };
    const b = new Block(this.cfg, { intent, now, id: this._nextBlockId++ });
    this.current = b;
    this.nbHoldUntil = 0;   // 开新块 → 上一次「休息回来」的宽限作废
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
    const acts = [];
    const prevTickAt = this._lastTickAt || now;
    this._lastTickAt = now;

    // ---- V8：暂停监督（用户主动）----
    // 暂停 = 完全不判定、不计时、不提醒；只每隔 pauseRemindMs 提醒一次
    // 「已暂停多久，是否回到监管状态」。块保留、时间冻结，恢复后接着算。
    if (this.paused) {
      if (now >= this.pauseRemindAt) {
        const step = this.cfg.pauseRemindMs || 30 * 60000;
        this.pauseRemindAt = now + step;
        acts.push({
          type: 'pauseRemind',
          elapsedMs: Math.max(0, now - this.pauseStartedAt),
          stepMs: step,
        });
        this.log.push({ t: now, type: 'pauseRemind', elapsedMs: now - this.pauseStartedAt });
      }
      return acts;
    }
    if (!this.supervising) return acts;

    // ---- 静默（开会/共享屏幕）----
    if (this.silenceUntil) {
      if (now < this.silenceUntil) return acts;
      this.silenceUntil = 0;
      this.silenceReason = '';
      this.skipTo(now);
      acts.push({ type: 'silenceEnd' });
      this.log.push({ t: now, type: 'silenceEnd' });
    }

    // ---- 块间休息窗口（V5-1）：完全不判定，到点才提醒回来 ----
    if (this.restUntil) {
      if (now < this.restUntil) return acts;
      const total = this.restMs;
      this.restUntil = 0;
      this.restMs = 0;
      this.restStartedAt = 0;
      this.restSource = '';
      this.log.push({ t: now, type: 'restWindowEnd', releasedMs: 0, totalMs: total });
      acts.push({ type: 'restOver', restMs: total });
      const grace = this.cfg.restReturnGraceMs || 0;
      if (grace > 0) this.nbHoldUntil = now + grace;
      return acts;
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
          // 休息刚结束 → 阶梯起点往后挪（宽限内只提醒、不升级）
          const hold = this.nbHoldUntil > now ? (this.nbHoldUntil - now) : 0;
          this.nbHoldUntil = 0;
          this.nbEsc.begin(now + hold, site);
          this.nbEsc.lastRemindAt = now + hold;
          this.nbEsc.lastBlockAt = now + hold;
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
      // 暂时拿不到判定（切标签页/扩展刷新时短暂 unknown）：不判走神，
      // 但也别把已有走神段清掉，否则走神计时与阻止倒计时会从 0 重新开始。
      if (judgment.state === 'unknown') {
        const dt = Math.max(0, now - prevTickAt);
        this.nbDistractStart += dt;
        this.nbEsc.shift(dt);
        return acts;
      }
      this.nbDistractStart = 0;
      this.nbUrged = false;
      this.nbHoldUntil = 0;
      this.nbEsc.reset();
    }
    return acts;
  }

  _onSettled(now, summary) {
    this.blocks.push(summary);
    this.current = null;
    this.nbDistractStart = 0;
    this.nbUrged = false;
    this.nbHoldUntil = 0;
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
    this.skipTo(now);
    this.supervising = false;
    this.paused = true;
    this.pauseStartedAt = now;
    this.pauseReason = String(reason || '');
    this.pauseRemindAt = now + (this.cfg.pauseRemindMs || 30 * 60000);
    this.log.push({ t: now, type: 'pause', reason: this.pauseReason });
  }

  reconfigure(cfg) {
    this.cfg = Object.assign({}, this.cfg, cfg);
    if (this.current) {
      this.current.cfg = Object.assign({}, this.current.cfg, cfg);
      this.current.esc.cfg = Object.assign({}, this.current.esc.cfg, cfg);
      if (this.current.switchWatch) {
        this.current.switchWatch.reconfigure({
          windowMs: this.cfg.switchWindowMs,
          threshold: this.cfg.switchThreshold,
          cooldownMs: this.cfg.switchCooldownMs,
        });
      }
    }
    this.nbEsc.cfg = Object.assign({}, this.nbEsc.cfg, cfg);
  }

  resume(now) {
    this.skipTo(now);
    this.silenceUntil = 0;
    this.silenceReason = '';
    this.endedAt = 0;
    this.endReason = '';
    this.supervising = true;
    this.paused = false;
    this.pauseStartedAt = 0;
    this.pauseReason = '';
    this.pauseRemindAt = 0;
    this.log.push({ t: now, type: 'resume' });
  }

  getStatus(now) {
    const t = now || Date.now();
    const b = this.current;
    const creditLeftMs = b ? b.creditLeftMs() : 0;
    const restLeftMs = this.restWindowLeftMs(t);
    const onBlockRest = !!(b && (b.state === 'rest' || b.consumingRest));
    const onBreak = onBlockRest || restLeftMs > 0;
    const restKind = restLeftMs > 0 ? 'window' : (onBlockRest ? 'block' : '');
    return {
      supervising: this.supervising,
      dayStart: this.startedAt,
      paused: this.paused,
      pauseStartedAt: this.pauseStartedAt,
      pauseElapsedMs: this.paused ? Math.max(0, t - this.pauseStartedAt) : 0,
      pauseReason: this.pauseReason,
      pauseRemindMs: this.cfg.pauseRemindMs || 30 * 60000,
      onBreak,
      breakLeftMs: restKind === 'window' ? restLeftMs : (restKind === 'block' ? creditLeftMs : 0),
      restKind,
      restLeftMs,
      restTotalMs: this.restMs,
      // V5-2：今天是否已达标（收工/退出的摩擦分级用）
      workDone: this.workDoneToday(),
      creditLeftMs,
      creditTotalMs: b ? b.creditTotalMs() : 0,
      restStartMs: this.cfg.restStartMs,
      silenced: !!this.silenceUntil && t < this.silenceUntil,
      // 无块状态下的走神计时（摩擦卡要用它显示时长）
      nbDistractMs: this.nbDistractStart ? (t - this.nbDistractStart) : 0,
      // 兼容旧字段
      creditsMs: creditLeftMs,
      earnedMs: b ? b.creditTotalMs() : 0,
      block: b ? {
        id: b.id,
        intent: b.intent,
        focusMs: b.focusMs,
        distractMs: b.distractMs,
        awayMs: b.awayMs,
        isDistracting: !!b.distractStart,
        passiveRest: !!b.consumingRest,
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
      remoteMs: this.remoteMs + (this.remoteStartAt
        ? Math.max(0, end - this.remoteStartAt) : 0),
      remoteSegments: this.remoteSegments.slice(),
      blocks,
      episodes,
      blockCount: blocks.length,
      creditTotalMs,
      creditUsedMs,
      // 兼容旧字段
      earnedMs: creditTotalMs,
      creditsMs: 0,
      endReason: this.endReason,
      log: this.log.slice(),
    };
  }
}

module.exports = { Day, DEFAULTS };
