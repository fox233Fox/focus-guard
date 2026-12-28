// 持久化 —— 纯 JSON 文件存储（零依赖）
// 为什么不用 node:sqlite：Electron 内置的 Node 版本（33→Node20）没有 node:sqlite，
// 系统级 Node 才有，会造成「沙箱能测、Electron 跑崩」的盲区。数据量极小，JSON 足够且零风险。
//
// 只存「日层」：days[]，每天一条，含当天的块与冲动日志。

const fs = require('fs');
const path = require('path');

const SCHEMA_VERSION = 2;

class Store {
  /**
   * @param {string} dbPath 文件路径（扩展名无所谓，存 JSON）。传 ':memory:' 则不落盘（测试用）
   */
  constructor(dbPath) {
    this.memoryOnly = (dbPath === ':memory:');
    this.file = this.memoryOnly ? null : dbPath;
    this.data = this._empty();
    if (!this.memoryOnly) {
      this._load();
    }
  }

  _empty() {
    return {
      schema_version: SCHEMA_VERSION,
      days: [],
      nextDayId: 1,
    };
  }

  _load() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = fs.readFileSync(this.file, 'utf8');
        const parsed = JSON.parse(raw);
        this.data.schema_version = SCHEMA_VERSION;
        this.data.days = Array.isArray(parsed.days) ? parsed.days : [];
        this.data.nextDayId = parsed.nextDayId || (this.data.days.length + 1);
      }
    } catch (e) {
      // 文件损坏则重建，不让程序崩
      this.data = this._empty();
    }
  }

  _save() {
    if (this.memoryOnly) return;
    try {
      const dir = path.dirname(this.file);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data), 'utf8');
    } catch (e) { /* 落盘失败不崩，下次再试 */ }
  }

  /**
   * 保存/更新一天（按 id upsert）。
   * 日层在块结算时就落一次盘，崩溃也不丢当天数据。
   * @param {object} summary Day.getSummary() 的结果
   * @param {number} [id] 传入则更新，不传则新建
   * @returns {number} day id
   */
  saveDay(summary, id) {
    const rec = {
      id: id || this.data.nextDayId++,
      started_at: summary.startedAt,
      ended_at: summary.endedAt,
      duration_ms: summary.durationMs,
      focus_ms: summary.focusMs,
      distract_ms: summary.distractMs,
      away_ms: summary.awayMs,
      remote_ms: summary.remoteMs || 0,
      remote_segments: summary.remoteSegments || [],
      block_count: summary.blockCount,
      earned_ms: summary.earnedMs,
      spent_ms: summary.spentMs,
      credits_ms: summary.creditsMs,
      end_reason: summary.endReason || '',
      updated_at: Date.now(),
      blocks: (summary.blocks || []).map((b) => ({
        id: b.id,
        intent: b.intent || '',
        started_at: b.startedAt,
        ended_at: b.endedAt,
        focus_ms: b.focusMs,
        distract_ms: b.distractMs,
        away_ms: b.awayMs,
        remote_ms: b.remoteMs || 0,
        earned_break_ms: b.earnedBreakMs,
        credit_total_ms: b.creditTotalMs || 0,
        credit_used_ms: b.creditUsedMs || 0,
        credit_left_ms: b.creditLeftMs || 0,
        temp_sites: b.tempSites || [],
        temp_allow: b.tempAllowLog || [],
        thrash_episodes: b.thrashEpisodes || [],
        thrash_count: b.thrashCount || 0,
        min_ok: b.minOk,
        reason: b.reason || '',
        episodes: (b.episodes || []).map((ep) => ({
          site: ep.site || '',
          start_at: ep.startAt,
          duration_ms: ep.durationMs,
          urge: ep.urge || '',
        })),
      })),
      episodes: (summary.episodes || []).map((ep) => ({
        block_id: ep.blockId,
        block_intent: ep.blockIntent || '',
        site: ep.site || '',
        start_at: ep.startAt,
        duration_ms: ep.durationMs,
        urge: ep.urge || '',
      })),
      log: summary.log || [],
    };

    if (id && this.data.days.some((d) => d.id === id)) {
      const i = this.data.days.findIndex((d) => d.id === id);
      this.data.days[i] = rec;
    } else {
      this.data.days.push(rec);
    }
    // 只保留最近 120 天
    if (this.data.days.length > 120) {
      this.data.days = this.data.days.slice(-120);
    }
    this._save();
    return rec.id;
  }

  /** 取最近 N 天 */
  recentDays(n = 10) {
    return this.data.days.slice(-n).reverse();
  }

  /** 取某一天 */
  getDay(id) {
    return this.data.days.find((d) => d.id === id) || null;
  }

  close() { this._save(); }
}

module.exports = { Store, SCHEMA_VERSION };
