// 常驻 PowerShell 工作进程 —— 消除「每秒重新编译 C#」的开销
//
// 为什么需要（v2 修正，用户实测 5 秒才弹窗）：
//   原实现每次 poll（1 秒）都 spawn 一个 powershell.exe，脚本里带 Add-Type，
//   每次都要重新编译 C# 到内存 —— 实测单次 800ms~1.5s。
//   于是「检测到走神」的延迟 = 1s 轮询粒度 + 1s 编译 + 2s 宽限 ≈ 4~5 秒。
//
// 现在的做法：起一个常驻进程，Add-Type 只编译一次，之后每条命令只做 Win32 调用，
// 单次往返 5~20ms。
//
// 可靠性：进程崩溃/挂住 → 自动重启；连续失败 → 上层降级回一次性 spawn（见 foreground.js）。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

class PsWorker {
  /**
   * @param {string} name 用于临时脚本文件名
   * @param {string} script PowerShell 脚本全文（必须自己实现 stdin 循环）
   */
  constructor(name, script) {
    this.name = name;
    this.script = script;
    this.proc = null;
    this.buf = '';
    this.pending = [];       // 每项 {resolve, timer}
    this.starting = false;
    this.failCount = 0;
    this.scriptPath = path.join(os.tmpdir(), `focus-guard-${name}-${process.pid}.ps1`);
  }

  _writeScript() {
    if (this._scriptWritten) return true;
    try {
      // PowerShell 需要 BOM 或 UTF-8 才能正确读中文；脚本本身是纯 ASCII，但保险起见加 BOM
      fs.writeFileSync(this.scriptPath, '\ufeff' + this.script, 'utf8');
      this._scriptWritten = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  start() {
    if (this.proc || this.starting) return this.proc;
    if (!this._writeScript()) return null;
    this.starting = true;
    try {
      this.proc = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', this.scriptPath,
      ], { windowsHide: true });
    } catch (e) {
      this.starting = false;
      this.proc = null;
      return null;
    }

    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => this._onData(d));
    this.proc.stderr.on('data', () => { /* 忽略：脚本自身已 try/catch */ });
    this.proc.on('error', () => this._onDead());
    this.proc.on('exit', () => this._onDead());
    this.starting = false;
    return this.proc;
  }

  _onDead() {
    this.proc = null;
    this.failCount++;
    // 所有在途请求都判失败，让调用方决定降级
    const pend = this.pending;
    this.pending = [];
    for (const p of pend) {
      clearTimeout(p.timer);
      try { p.resolve(null); } catch (e) {}
    }
  }

  _onData(chunk) {
    this.buf += chunk;
    let idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).replace(/\r$/, '');
      this.buf = this.buf.slice(idx + 1);
      if (!line.trim()) continue;
      const p = this.pending.shift();
      if (!p) continue;
      clearTimeout(p.timer);
      let obj = null;
      try { obj = JSON.parse(line); } catch (e) { obj = null; }
      try { p.resolve(obj); } catch (e) {}
    }
  }

  /**
   * 发一条命令，等一行 JSON 回来。
   * @param {string} cmd 命令字（脚本里自己分发）
   * @param {number} timeoutMs
   * @returns {Promise<object|null>} 超时/进程死亡返回 null
   */
  request(cmd, timeoutMs = 1500) {
    return new Promise((resolve) => {
      if (!this.proc) this.start();
      if (!this.proc) { resolve(null); return; }

      const entry = { resolve, timer: null };
      entry.timer = setTimeout(() => {
        const i = this.pending.indexOf(entry);
        if (i >= 0) this.pending.splice(i, 1);
        resolve(null);
      }, timeoutMs);
      this.pending.push(entry);

      try {
        this.proc.stdin.write(cmd + '\n');
      } catch (e) {
        clearTimeout(entry.timer);
        const i = this.pending.indexOf(entry);
        if (i >= 0) this.pending.splice(i, 1);
        resolve(null);
      }
    });
  }

  stop() {
    if (!this.proc) return;
    try { this.proc.stdin.write('quit\n'); } catch (e) {}
    try { this.proc.kill(); } catch (e) {}
    this.proc = null;
    try { fs.unlinkSync(this.scriptPath); } catch (e) {}
  }
}

module.exports = { PsWorker };
