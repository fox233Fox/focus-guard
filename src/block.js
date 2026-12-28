// 块层状态机（V2-7 / V2-8 / V2-10 / V2-12 / V3-1 ~ V3-5）
//
// 一个「块」= 日层内的一段专注单元：一句任务声明 + 最短/最长时长 + 一次结算。
// 纯逻辑，时间用注入的 now()，便于无头测试。
//
// ⚠ v3 重做「休息额度」语义（用户实测纠正）：
//   旧实现把额度攒在日层、按比例连续发放、还要点按钮兑换。结果是
//   专注 10 分钟就能攒 4 分钟、关块能继承、休息要手动点 —— 全错。
//   新语义（V3-1 ~ V3-5）：
//     · 额度是**块内**的，块结束即释放，绝不继承
//     · 专注不到 restStartMs（默认 25 分钟）额度恒为 0
//     · 额度 = 打开分心网页时**被动吸收**的时间，不再需要点按钮
//     · 额度耗尽 → 回到常规升级阶梯（提醒 → 阻止）
//     · 休息中回到工作 → 提示剩余额度，选继续工作就开新块（额度清零、重问任务）
//
// tick 返回动作数组，由 main.js 渲染：
//   urge        首次走神（进入摩擦卡）
//   remind      持续走神（带 level/distractMs）
//   block       阻止（stage 1 切回目标 / stage 2 锁屏）
//   returned    回到专注
//   restStart   开始用额度休息（静默，不提醒）
//   restEnd     额度用完，休息结束
//   restPrompt  休息中回到工作 → 问是否继续工作
//   targetReached 到达目标时长（温和提示）
//   away / back 离开 / 回到 PC
//   settle      块结算（带 summary）

const { breakMs } = require('./breakfn');
const { Escalation } = require('./escalation');
const { SwitchWatcher } = require('./switching');

const DEFAULTS = {
  blockMinMs: 25 * 60000,     // 块最小：不到这个时长不能正常结束
  blockMaxMs: 90 * 60000,     // 块最大：到点强制结算
  blockTargetMs: 45 * 60000,  // 块目标：到点给一次温和提示
  // 额度起征点与块最小时长**故意对齐**（V3-8）：
  // 让「有效块」和「有休息额度」是同一条线，不出现「块有效但一分额度都没有」的空窗。
  restStartMs: 25 * 60000,    // 专注超过这么久才开始有休息额度
  urgeGraceMs: 500,           // 首次走神宽限
  remindIntervalMs: 4000,
  remindMaxLevel: 4,
  blockAfterReminds: 3,
  blockAfterMs: 8000,         // V3-10：走神 8 秒就强制收走（十秒内退出）
  blockStage2Ms: 20000,
  blockStage3Ms: 20000,
  blockRepeatMs: 10000,
  lockEnabled: false,
  awayBreakMs: 30 * 60000,
  // V4-7 短时间来回切页面
  switchWindowMs: 120000,
  switchThreshold: 8,
  switchCooldownMs: 180000,
  breakFn: null,              // 休息函数参数（V2-19）
};

class Block {
  /**
   * @param {object} cfg
   * @param {{intent?:string, id?:number, now?:number}} [opts]
   */
  constructor(cfg = {}, opts = {}) {
    this.cfg = Object.assign({}, DEFAULTS, cfg);
    this.id = opts.id || 0;
    this.intent = opts.intent || '';
    this.startedAt = opts.now || 0;
    this.lastTickAt = this.startedAt;

    this.focusMs = 0;
    this.distractMs = 0;
    this.awayMs = 0;
    // V6：远程会话（入站 RDP）期间冻结块内计时，单独记入 remoteMs
    this.remoteMs = 0;
    this.remoteStartAt = 0;
    this.episodes = [];       // {site, startAt, durationMs, urge, restMs}
    // V4-4：本块临时放行的站点（「这是工作，放行此站」）。
    // 只对这一块有效，块结束即失效 —— 避免一键把 B 站永久拉白，同时又不耽误
    // 真的要用某个没提前加白名单的工作站。
    this.tempSites = [];
    this.tempAllowLog = [];   // {site, at, note} 记录为什么放行，进小结

    this.state = 'focus';     // focus | rest | paused | done
    this.done = false;
    this.settleReason = '';
    this.endedAt = 0;

    // 休息额度：块内，块结束即释放（V3-1）
    this.restUsedMs = 0;      // 已被「打开分心网页」吸收掉的额度
    this.consumingRest = false;  // 当前是否正在被动吸收
    this.restStartedAt = 0;   // 显式休息（选「继续休息」）的起点
    this.restSite = '';       // 休息时所在的站点（仅显示用）

    // 当前走神 streak
    this.distractStart = 0;
    this.distractSite = '';
    this.urgePrompted = false;
    this.urgeText = '';
    this.esc = new Escalation(this.cfg);
    // V4-7：短时间来回切页面（块内统计，块结束随 summary 带走）
    this.switchWatch = new SwitchWatcher({
      windowMs: this.cfg.switchWindowMs,
      threshold: this.cfg.switchThreshold,
      cooldownMs: this.cfg.switchCooldownMs,
    });

    // 离开 PC
    this.away = false;
    this.awaySince = 0;
    this.targetNudged = false;
  }

  /** 兼容旧字段（外部只读） */
  get remindCount() { return this.esc.remindCount; }
  get blockStage() { return this.esc.stage; }
  /** V4-7：本块已经记录过多少次「频繁切换页面」 */
  get thrashCount() { return this.switchWatch.episodes.length; }

  // ---------- 休息额度（V3-1 / V3-2）----------

  /** 本块总共挣到多少休息额度（不到 restStartMs 恒为 0） */
  creditTotalMs() {
    if (!this.cfg.restStartMs || this.focusMs < this.cfg.restStartMs) return 0;
    const raw = breakMs(this.focusMs, this.cfg.breakFn);
    const cap = this.cfg.creditsCapMs || Infinity;
    return Math.min(raw, cap);
  }

  /** 还剩多少可用（额度是块内派生的，块结束自然归零） */
  creditLeftMs() {
    return Math.max(0, this.creditTotalMs() - this.restUsedMs);
  }

  /** 能不能结束这个块（V3-4：不到最小时长不许正常结束） */
  canSettle() {
    return this.done || this.focusMs >= this.cfg.blockMinMs;
  }

  /** 用户写下的「为什么想去」 */
  setUrge(text) {
    this.urgeText = String(text || '').trim();
    if (this.distractStart) {
      const ep = this.episodes[this.episodes.length - 1];
      if (ep && !ep.durationMs) ep.urge = this.urgeText;
    }
  }

  /**
   * 本块临时放行一个站点（V4-4）。块结束自动失效，不会写进 config。
   * @returns {boolean} 是否新增成功
   */
  allowSite(domain, note, now) {
    const d = String(domain || '').trim().toLowerCase();
    if (!d) return false;
    if (!this.tempSites.includes(d)) this.tempSites.push(d);
    this.tempAllowLog.push({ site: d, at: now || Date.now(), note: String(note || '') });
    return true;
  }

  setIntent(intent) {
    this.intent = String(intent || '').trim();
  }

  pause() {
    if (this.done) return;
    this.state = 'paused';
    this.pauseAt = Date.now();
  }

  resume(now) {
    if (this.done) return;
    this.state = 'focus';
    this.lastTickAt = now;
  }

  /** 显式休息：额度按墙钟消耗（用户选「继续休息」后进入） */
  beginRest(now) {
    if (this.done || this.creditLeftMs() <= 0) return false;
    this.state = 'rest';
    this.restStartedAt = now;
    this.consumingRest = true;
    return true;
  }

  /** 提前结束休息，余额作废（V3-3：释放，不继承） */
  endRest(now) {
    if (this.state !== 'rest') return null;
    const left = this.creditLeftMs();
    this.state = 'focus';
    this.consumingRest = false;
    this.restSite = '';
    this.restStartedAt = 0;
    this.lastTickAt = now;
    return { releasedMs: left };
  }

  isMinOk() {
    return this.focusMs >= this.cfg.blockMinMs;
  }

  // ---------- V6：远程会话 / 时间跳跃 ----------

  /** 远程会话开始：冻结块内计时（不把远程时间算进专注/走神/离开） */
  beginRemote(now) {
    if (this.done) return;
    this.remoteStartAt = now;
    if (this.distractStart) this._closeEpisode(now);
    this.esc.reset();
    this.lastTickAt = now;
  }

  /** 远程会话结束：累加远程时长，重新对齐计时基准（远程期间不计任何活动） */
  endRemote(now) {
    if (this.done) return;
    if (this.remoteStartAt) {
      this.remoteMs += Math.max(0, now - this.remoteStartAt);
      this.remoteStartAt = 0;
    }
    this.lastTickAt = now;
    if (this.away) this.awaySince = now;
  }

  /**
   * 睡眠/挂起导致的时间跳跃：把内部时间戳整体平移，gap 不计入任何活动计时。
   * @param {number} now
   * @param {number} gap 需要跳过的毫秒数
   */
  shiftTime(now, gap) {
    if (this.done || !(gap > 0)) return;
    this.lastTickAt = now;
    if (this.awaySince) this.awaySince += gap;
    if (this.distractStart) {
      this.distractStart += gap;
      const ep = this.episodes[this.episodes.length - 1];
      if (ep) ep.startAt += gap;
    }
    this.esc.reset();
  }

  /**
   * 每次轮询调用。
   * @param {number} now
   * @param {{state:'focus'|'distract', site?:string, away?:boolean}} judgment
   */
  tick(now, judgment) {
    if (this.done) return [];
    const acts = [];
    const dt = Math.max(0, now - this.lastTickAt);
    this.lastTickAt = now;

    if (this.state === 'paused') {
      this.switchWatch.observe(now, { state: 'idle' });
      return acts;
    }

    // ---- 显式休息：不判定，额度按墙钟消耗 ----
    if (this.state === 'rest') {
      this.restUsedMs += dt;
      if (this.creditLeftMs() <= 0) {
        this.state = 'focus';
        this.consumingRest = false;
        this.restStartedAt = 0;
        acts.push({ type: 'restEnd', releasedMs: 0, exhausted: true });
      }
      this.switchWatch.observe(now, { state: 'idle' });
      return acts;
    }

    // ---- 离开 PC ----
    if (judgment.away) {
      if (!this.away) {
        this.away = true;
        this.awaySince = now;
        acts.push({ type: 'away' });
      }
      this.awayMs += dt;
      if (now - this.awaySince >= this.cfg.awayBreakMs) {
        acts.push({ type: 'settle', summary: this.settle(now, 'awayBreak') });
      }
      this.switchWatch.observe(now, { state: 'idle' });
      return acts;
    }
    if (this.away) {
      this.away = false;
      acts.push({ type: 'back', awayMs: now - this.awaySince });
    }

    // V4-5：拿不到标签页 → 不判走神、不升级、也不虚增专注时长。
    // 上层会另外弹「扩展未连接」提示，这里只负责不误伤。
    if (judgment.state === 'unknown') {
      if (this.distractStart) {
        acts.push({ type: 'returned', distractMs: now - this.distractStart, site: this.distractSite });
        this._closeEpisode(now);
      }
      this.switchWatch.observe(now, { state: 'idle' });
      return acts;
    }

    if (judgment.state === 'distract') {
      const site = judgment.site || '';
      // 走神会断开页面切换的连续性（V4-7）
      this.switchWatch.observe(now, { state: 'distract' });

      // V3-2：有额度就静默吸收，完全不提醒，也**不计入走神时长**
      if (this.creditLeftMs() > 0) {
        this.restSite = site;
        const wasConsuming = this.consumingRest;
        this.restUsedMs += dt;
        this.consumingRest = true;
        if (!wasConsuming) {
          acts.push({ type: 'restStart', creditLeftMs: this.creditLeftMs(), site });
        }
        if (this.creditLeftMs() <= 0) {
          // 额度正好用尽：本拍不再提醒，下一拍开始升级
          this.consumingRest = false;
          acts.push({ type: 'restEnd', releasedMs: 0, exhausted: true });
        }
        return acts;
      }

      // 没额度 → 常规升级阶梯
      if (this.consumingRest) this.consumingRest = false;
      this.restSite = '';
      this._enterDistract(now, site);
      this.distractMs += dt;
      this._distractTick(now, acts);
      return acts;
    }

    // ---- 专注 ----
    this.focusMs += dt;
    // V4-7：只在专注态统计「页面来回切」
    acts.push(...this.switchWatch.observe(now, {
      state: 'focus',
      url: judgment.url,
      site: judgment.site,
    }));

    if (this.distractStart) {
      acts.push({ type: 'returned', distractMs: now - this.distractStart, site: this.distractSite });
      this._closeEpisode(now);
    }

    // V3-3：休息中回到工作 → 问是否继续工作（额度不继承到下一块）
    if (this.consumingRest) {
      this.consumingRest = false;
      this.restSite = '';
      acts.push({
        type: 'restPrompt',
        creditLeftMs: this.creditLeftMs(),
        intent: this.intent,
      });
    }

    if (!this.targetNudged && this.cfg.blockTargetMs && this.focusMs >= this.cfg.blockTargetMs) {
      this.targetNudged = true;
      acts.push({
        type: 'targetReached', focusMs: this.focusMs,
        creditTotalMs: this.creditTotalMs(),
      });
    }
    if (this.focusMs >= this.cfg.blockMaxMs) {
      acts.push({ type: 'settle', summary: this.settle(now, 'max') });
    }
    return acts;
  }

  _enterDistract(now, site) {
    if (!this.distractStart) {
      this.distractStart = now;
      this.distractSite = site;
      this.urgePrompted = false;
      this.episodes.push({ site, startAt: now, durationMs: 0, urge: '', restMs: 0 });
    } else if (site && site !== this.distractSite) {
      this.distractSite = site;
      const ep = this.episodes[this.episodes.length - 1];
      if (ep) ep.site = site;
    }
  }

  _closeEpisode(now) {
    const ep = this.episodes[this.episodes.length - 1];
    if (ep && !ep.durationMs) {
      ep.durationMs = now - ep.startAt;
      if (!ep.urge) ep.urge = this.urgeText;
    }
    this.distractStart = 0;
    this.distractSite = '';
    this.urgePrompted = false;
    this.urgeText = '';
    this.esc.reset();
  }

  _distractTick(now, acts) {
    const distractMs = now - this.distractStart;

    if (!this.urgePrompted) {
      if (distractMs >= this.cfg.urgeGraceMs) {
        this.urgePrompted = true;
        this.esc.begin(now, this.distractSite);
        acts.push({
          type: 'urge', level: 1, site: this.distractSite,
          distractMs, intent: this.intent,
        });
      }
      return;
    }

    for (const a of this.esc.tick(now, this.distractSite)) {
      if (a.type === 'remind') {
        acts.push({
          type: 'remind', level: a.level, distractMs: a.distractMs,
          site: a.site, intent: this.intent, blocking: a.blocking,
        });
      } else {
        acts.push(a);
      }
    }
  }

  /** 结算块，返回 summary（可重复调用，幂等） */
  settle(now, reason) {
    if (this.done) return this.summary(now);
    if (this.distractStart) this._closeEpisode(now);
    this.done = true;
    this.state = 'done';
    this.endedAt = now;
    this.settleReason = reason || 'manual';
    return this.summary(now);
  }

  summary(now) {
    const end = this.endedAt || now || this.lastTickAt;
    const durationMs = Math.max(0, end - this.startedAt);
    return {
      id: this.id,
      intent: this.intent,
      startedAt: this.startedAt,
      endedAt: end,
      durationMs,
      focusMs: this.focusMs,
      distractMs: this.distractMs,
      awayMs: this.awayMs,
      remoteMs: this.remoteMs + (this.remoteStartAt
        ? Math.max(0, end - this.remoteStartAt) : 0),
      episodes: this.episodes.slice(),
      urgeText: this.urgeText,
      tempSites: this.tempSites.slice(),
      tempAllowLog: this.tempAllowLog.slice(),
      thrashEpisodes: this.switchWatch.episodes.slice(),
      thrashCount: this.switchWatch.episodes.length,
      creditTotalMs: this.creditTotalMs(),
      creditUsedMs: this.restUsedMs,
      creditLeftMs: this.creditLeftMs(),
      earnedBreakMs: this.creditTotalMs(),   // 兼容旧字段
      minOk: this.isMinOk(),
      reason: this.settleReason,
    };
  }
}

module.exports = { Block, DEFAULTS };
