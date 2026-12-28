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

// ---------- V7：每日自动启动（Windows 计划任务）----------
//
// 为什么还需要计划任务（V6 之后用户实测）：
//   HKCU\Run 只在「登录 Windows」那一刻触发一次。用户白天把程序关了，
//   晚上只是睡眠/合盖，第二天系统没有新的登录 —— 程序就不会被拉起。
//   计划任务补上「每天 00:05 + 登录时 + 解锁时」三条触发，
//   错过的触发点由 StartWhenAvailable 在电脑可用时补跑。
//
// 计划任务启动时带 --auto-start：程序只驻留托盘、不弹主窗口；
// 已有实例在跑时第二个实例静默退出，不抢焦点。

const TASK_NAME = 'FocusGuard-AutoStart';
const TASK_TIME = '00:05';
const AUTO_START_FLAG = '--auto-start';

/** 命令行里是否带「静默自动启动」标记 */
function hasAutoStartFlag(argv) {
  return Array.isArray(argv) && argv.includes(AUTO_START_FLAG);
}

/**
 * 把整条命令行拆成 exe + 参数（计划任务的 <Command>/<Arguments> 要分开填）。
 * 约定：exe 一定被双引号包住（buildCommand 生成的命令如此）。
 */
function splitCommand(command) {
  const s = String(command || '').trim();
  if (!s) return { exe: '', args: '' };
  if (s.startsWith('"')) {
    const end = s.indexOf('"', 1);
    if (end > 0) return { exe: s.slice(1, end), args: s.slice(end + 1).trim() };
  }
  const i = s.indexOf(' ');
  if (i < 0) return { exe: s, args: '' };
  return { exe: s.slice(0, i), args: s.slice(i + 1).trim() };
}

/** 计划任务用的命令：在 Run 项命令后追加 --auto-start（静默驻留托盘） */
function buildTaskCommand(runCommand) {
  const { exe, args } = splitCommand(runCommand);
  if (!exe) return '';
  const merged = (args ? args + ' ' : '') + AUTO_START_FLAG;
  return `"${exe}" ${merged}`;
}

function xmlEscape(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * 生成计划任务 XML。
 * 触发：每天 00:05（错过则补跑）+ 登录时 + 解锁时（会话锁/解锁事件 24/25）。
 * @param {string} command 含 --auto-start 的完整命令
 * @param {number} [now]
 */
function buildTaskXml(command, now = Date.now()) {
  const { exe, args } = splitCommand(command);
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  const start = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${TASK_TIME}:00`;
  return `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Focus Guard 自动启动：每天 ${TASK_TIME}（错过则补跑）+ 登录时 + 解锁时</Description>
  </RegistrationInfo>
  <Triggers>
    <CalendarTrigger>
      <StartBoundary>${start}</StartBoundary>
      <Enabled>true</Enabled>
      <ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>
    </CalendarTrigger>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>__USER__</UserId>
    </LogonTrigger>
    <EventTrigger>
      <Enabled>true</Enabled>
      <Subscription>&lt;QueryList&gt;&lt;Query Id="0" Path="Microsoft-Windows-TerminalServices-LocalSessionManager/Operational"&gt;&lt;Select Path="Microsoft-Windows-TerminalServices-LocalSessionManager/Operational"&gt;*[System[Provider[@Name='Microsoft-Windows-TerminalServices-LocalSessionManager'] and (EventID=24 or EventID=25)]]&lt;/Select&gt;&lt;/Query&gt;&lt;/QueryList&gt;</Subscription>
    </EventTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>__USER__</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(exe)}</Command>
      <Arguments>${xmlEscape(args)}</Arguments>
    </Exec>
  </Actions>
</Task>`;
}

/**
 * 读回当前计划任务（含实际登记的命令），不存在返回 null。
 * 返回形如 "ok|<exe>|<args>"，用于和期望命令比对。
 */
async function getScheduledTask() {
  const r = await runPS(
    `$t = Get-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue; ` +
    `if ($t) { $a = $t.Actions[0]; Write-Output ('ok|' + $a.Execute + '|' + $a.Arguments) }`,
    10000
  );
  if (!r.ok) return null;
  return r.out || null;
}

/**
 * 注册/更新计划任务；传空则删除。
 * @param {string} command 含 --auto-start 的完整命令
 * @returns {Promise<boolean>}
 */
async function setScheduledTask(command) {
  if (!command) {
    const r = await runPS(
      `Unregister-ScheduledTask -TaskName '${TASK_NAME}' -Confirm:$false -ErrorAction SilentlyContinue; Write-Output 'ok'`,
      10000
    );
    return r.ok && r.out.includes('ok');
  }
  const xml = buildTaskXml(command);
  const r = await runPS(
    `$u = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name; ` +
    `$xml = '${psQuote(xml)}'; ` +
    `$xml = $xml.Replace('__USER__', $u); ` +
    `try { Register-ScheduledTask -TaskName '${TASK_NAME}' -Xml $xml -Force -ErrorAction Stop | Out-Null; Write-Output 'ok' } ` +
    `catch { Write-Output ('err|' + $_.Exception.Message) }`,
    15000
  );
  return r.ok && r.out.includes('ok');
}

module.exports = {
  getAutostart, setAutostart, buildCommand, syncAutostart, VALUE_NAME, RUN_KEY_PS,
  TASK_NAME, TASK_TIME, AUTO_START_FLAG,
  hasAutoStartFlag, splitCommand, buildTaskCommand, buildTaskXml,
  getScheduledTask, setScheduledTask,
};
