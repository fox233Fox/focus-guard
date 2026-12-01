// 持久化 —— 纯 JSON 文件存储（零依赖）
// 为什么不用 node:sqlite：Electron 内置的 Node 版本（33→Node20）没有 node:sqlite，
// 系统级 Node 才有，会造成「沙箱能测、Electron 跑崩」的盲区。数据量极小，JSON 足够且零风险。
// 接口与原 sqlite 版一致：saveSession / recentSessions / close，main.js 无需改动。

const fs = require('fs');
const path = require('path');

class Store {
  /**
   * @param {string} dbPath 文件路径（扩展名无所谓，存 JSON）。传 ':memory:' 则不落盘（测试用）
   */
  constructor(dbPath) {
    this.memoryOnly = (dbPath === ':memory:');
    this.file = this.memoryOnly ? null : dbPath;
    this.data = { sessions: [], nextId: 1 };
    if (!this.memoryOnly) {
      this._load();
    }
  }

  _load() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = fs.readFileSync(this.file, 'utf8');
        const parsed = JSON.parse(raw);
        this.data.sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
        this.data.nextId = parsed.nextId || (this.data.sessions.length + 1);
      }
    } catch (e) {
      // 文件损坏则重建，不让程序崩
      this.data = { sessions: [], nextId: 1 };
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

  /** 保存一次 session 及其走神段，返回 session id */
  saveSession(summary) {
    const id = this.data.nextId++;
    const rec = {
      id,
      started_at: summary.startedAt,
      ended_at: summary.endedAt,
      duration_ms: summary.durationMs,
      focus_ms: summary.focusMs,
      total_distract_ms: summary.totalDistractMs,
      distract_count: summary.distractCount,
      end_reason: summary.endReason || '',
      created_at: Date.now(),
      episodes: (summary.distractEpisodes || []).map(ep => ({
        site: ep.site || '',
        start_at: ep.startAt,
        duration_ms: ep.durationMs,
      })),
    };
    this.data.sessions.push(rec);
    // 只保留最近 200 条，防止无限膨胀
    if (this.data.sessions.length > 200) {
      this.data.sessions = this.data.sessions.slice(-200);
    }
    this._save();
    return id;
  }

  /** 取最近 N 次 session */
  recentSessions(n = 10) {
    return this.data.sessions.slice(-n).reverse();
  }

  close() { this._save(); }
}

module.exports = { Store };