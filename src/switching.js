// 短时间来回切页面检测（V4-7）
//
// 要解决的问题：在白名单内快速 A→B→A→B 切换时，判定上始终是「专注」，
// 但每次切换都留下注意残留（Leroy 2009），实际哪个页面都没读进去。
//
// 判定口径：
//   · 一次「切换」= 专注态下浏览器当前 URL 变了（A→B）
//     切到本地程序再切回来不算（tab 没变，URL 没变）
//   · 滑动窗口 windowMs 内累计切换次数 >= threshold → 判定为「频繁切换」
//   · 触发后 cooldownMs 内不再重复提醒，但计数继续累计
//
// 阈值依据（windowMs=120s, threshold=8）：
//   正常查阅是「读几分钟 → 切一次」，两分钟内 0~2 次。
//   研究型查阅可能 40 秒内连点 5~6 个结果页，但那是一次性爆发，之后会沉下来。
//   8 次 / 120 秒意味着平均每 15 秒切一次、且持续两分钟 —— 此时没有任何一页
//   被真正读过。取这个值刚好卡在「一次性爆发」和「持续抖动」之间。
//
// 纯逻辑，时间用注入的 now()，便于无头测试。

const DEFAULTS = {
  windowMs: 120000,      // 统计窗口：2 分钟
  threshold: 8,          // 窗口内切换次数达到即判定
  cooldownMs: 180000,    // 提醒冷却：3 分钟
};

function hostOf(url) {
  try { return new URL(url).hostname; } catch (e) { return ''; }
}

class SwitchWatcher {
  constructor(cfg = {}) {
    this.cfg = Object.assign({}, DEFAULTS, cfg);
    this.reset();
  }

  /** 配置热更新：设置里改了窗口/阈值/冷却后，对当前块立即生效 */
  reconfigure(cfg = {}) {
    const next = {};
    for (const k of Object.keys(cfg)) {
      if (cfg[k] !== undefined) next[k] = cfg[k];
    }
    this.cfg = Object.assign({}, this.cfg, next);
  }

  /** 清空一切（换块时调用） */
  reset() {
    this.events = [];        // {at, from, to, dwellMs, site}
    this.lastUrl = '';
    this.lastAt = 0;
    this.lastEmitAt = 0;
    this.episodes = [];      // 已触发的抖动段（进小结）
  }

  _prune(now) {
    const cut = now - this.cfg.windowMs;
    if (this.events.length && this.events[0].at < cut) {
      this.events = this.events.filter((e) => e.at >= cut);
    }
  }

  /** 窗口内最近切换次数（界面展示用） */
  recentCount(now) {
    this._prune(now);
    return this.events.length;
  }

  /**
   * 每次轮询调用一次。
   * @param {number} now
   * @param {{state:string, url?:string, site?:string}} j
   * @returns {Array<object>} 动作（目前只有 thrash）
   */
  observe(now, j) {
    const acts = [];
    const state = (j && j.state) || 'idle';
    const url = (j && j.url) ? String(j.url) : '';

    if (state === 'focus' && url && /^https?:/.test(url)) {
      if (this.lastUrl && url !== this.lastUrl) {
        const dwellMs = now - this.lastAt;
        // 停留超过一个窗口的切换不可能属于抖动，直接不计
        if (dwellMs < this.cfg.windowMs) {
          this.events.push({
            at: now,
            from: this.lastUrl,
            to: url,
            dwellMs,
            site: (j && j.site) || hostOf(url),
          });
        }
      }
      this.lastUrl = url;
      this.lastAt = now;
    } else {
      // 非专注（走神/离开/休息/拿不到网页）：断开连续性，不跨状态累计
      this.lastUrl = '';
      this.lastAt = now;
    }

    this._prune(now);

    // 注意 lastEmitAt 初值为 0：必须单独判「还没提醒过」，
    // 否则早期时间戳下 `now - 0 < cooldownMs` 会把第一次提醒直接吃掉。
    const cooled = !this.lastEmitAt || (now - this.lastEmitAt) >= this.cfg.cooldownMs;
    if (this.events.length >= this.cfg.threshold && cooled) {
      this.lastEmitAt = now;
      const evs = this.events.slice();
      const siteCount = new Map();
      for (const e of evs) {
        const s = e.site || hostOf(e.to) || '(未知)';
        siteCount.set(s, (siteCount.get(s) || 0) + 1);
      }
      const sites = [...siteCount.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([site, n]) => ({ site, n }));
      const avgDwellMs = Math.round(evs.reduce((s, e) => s + e.dwellMs, 0) / evs.length);

      const ep = {
        at: now,
        count: evs.length,
        windowMs: this.cfg.windowMs,
        avgDwellMs,
        sites,
        // 抖动段起点 = 窗口里第一次切换的时间
        startAt: evs[0].at,
      };
      this.episodes.push(ep);
      acts.push(Object.assign({ type: 'thrash', n: this.episodes.length }, ep));
    }

    return acts;
  }
}

module.exports = { SwitchWatcher, DEFAULTS, hostOf };
