// 开机自启（V2-22 = b 注册表 HKCU Run 项）
//
// 为什么选注册表而不是 shell:startup 快捷方式：
//   · Run 项可以被 start.bat / 安装脚本统一管理，不需要生成 .lnk
//   · 用户仍可在「任务管理器 → 启动」里一键禁用，不构成不可逆
//
// 为什么用 PowerShell 而不是 reg.exe（实测踩坑）：
//   `reg add ... /d '"C:\a b\x.exe" "D:\c d"'` 会报 "Invalid syntax" ——
//   reg.exe 不接受 /d 参数里带引号。而启动命令必须带引号（路径含空格时）。
//   PowerShell 的 New-ItemProperty 会原样保留引号，实测通过。
//
// 零原生依赖：只用系统自带 powershell.exe。

const { spawn } = require('child_process');

const RUN_KEY_PS = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const VALUE_NAME = 'FocusGuard';

function runPS(script, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let ps;
    try {
      ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    } catch (e) {
      resolve({ ok: false, out: '', err: e.message });
      return;
    }
    let out = '', err = '';
    const timer = setTimeout(() => { try { ps.kill(); } catch (_) {} resolve({ ok: false, out, err: 'timeout' }); }, timeoutMs);
    ps.stdout.on('data', (d) => { out += d.toString(); });
    ps.stderr.on('data', (d) => { err += d.toString(); });
    ps.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, out, err: e.message }); });
    ps.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, out: out.trim(), err: err.trim() }); });
  });
}

/** PowerShell 单引号字符串转义：内部的 ' 要写成 '' */
function psQuote(s) {
  return String(s || '').replace(/'/g, "''");
}

/**
 * 读取当前自启命令（没有则返回 null）。
 */
async function getAutostart() {
  const r = await runPS(
    `$v = (Get-ItemProperty -Path '${RUN_KEY_PS}' -Name ${VALUE_NAME} -ErrorAction SilentlyContinue).${VALUE_NAME}; ` +
    `if ($v) { Write-Output $v }`
  );
  if (!r.ok) return null;
  return r.out || null;
}

/**
 * 设置/清除开机自启。
 * @param {string} command 完整命令行（含引号）；传空则删除
 * @returns {Promise<boolean>}
 */
async function setAutostart(command) {
  if (!command) {
    const r = await runPS(
      `Remove-ItemProperty -Path '${RUN_KEY_PS}' -Name ${VALUE_NAME} -ErrorAction SilentlyContinue; Write-Output 'ok'`
    );
    return r.ok && r.out.includes('ok');
  }
  // New-ItemProperty 会原样保留值里的引号（reg.exe /d 不会）
  const r = await runPS(
    `New-ItemProperty -Path '${RUN_KEY_PS}' -Name ${VALUE_NAME} -Value '${psQuote(command)}' ` +
    `-PropertyType String -Force | Out-Null; Write-Output 'ok'`
  );
  return r.ok && r.out.includes('ok');
}

// V4-3：自启命令必须和 start.bat 用同一套 Chromium 开关。
// 少了这些开关，自启出来的实例会：
//   ① 用默认的 %APPDATA%\focus-guard 当 user-data-dir，而 start.bat 用的是
//      项目内 .user-data —— 两个实例读不同的 config.json / 日志 / 数据，
//      你在设置面板里改的东西对自启实例根本不生效；
//   ② 走 GPU/沙箱初始化，开机时明显更慢。
const CHROMIUM_FLAGS = [
  '--no-sandbox',
  '--disable-gpu',
  '--disable-gpu-sandbox',
  '--disable-software-rasterizer',
  '--in-process-gpu',
];

/**
 * 根据当前运行方式拼出自启命令。
 * 开发态（electron .）：exe 是 electron.exe，app 目录在 argv[1]；
 * 打包态：process.execPath 就是应用 exe，无需参数。
 * @param {string} execPath process.execPath
 * @param {string} appPath  开发态的应用目录（绝对路径）
 * @param {boolean} isPackaged app.isPackaged
 * @param {string} [userDataDir] 当前实际使用的 userData 目录（保证两种启动方式同库）
 */
function buildCommand(execPath, appPath, isPackaged, userDataDir) {
  const q = (s) => `"${s}"`;
  const parts = [q(execPath)];
  if (!isPackaged && appPath) parts.push(q(appPath));
  parts.push(...CHROMIUM_FLAGS);
  if (userDataDir) parts.push(q(`--user-data-dir=${userDataDir}`));
  return parts.join(' ');
}

/** 当前是否已启用且与期望命令一致 */
async function syncAutostart(desiredCommand, enabled) {
  const cur = await getAutostart();
  if (!enabled) {
    if (cur) return { changed: await setAutostart(''), was: cur, now: null };
    return { changed: false, was: cur, now: cur };
  }
  if (cur === desiredCommand) return { changed: false, was: cur, now: cur };
  const ok = await setAutostart(desiredCommand);
  // 写完回读一次，确认真的落盘（而不是只看退出码）
  const after = ok ? await getAutostart() : cur;
  return { changed: ok && after === desiredCommand, was: cur, now: after };
}

module.exports = { getAutostart, setAutostart, buildCommand, syncAutostart, VALUE_NAME, RUN_KEY_PS };
