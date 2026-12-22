// 前台窗口检测 + 键鼠空闲检测 —— 零原生依赖方案
//
// 背景：active-win 需要 node-gyp / MSVC 原生编译，在用户机器上编译失败。
// 改用 Windows 自带 PowerShell 调 Win32 API（user32.dll），永不编译。
//
// v2 修正（用户实测「5 秒才弹窗」）：
//   原来每次 poll 都 spawn 一个 powershell.exe，脚本里的 Add-Type 每次都要
//   重新编译 C#，单次 800ms~1.5s。检测延迟被这一项吃掉大半。
//   现在改为常驻进程（psworker.js），Add-Type 只编译一次，单次往返 5~20ms。
//   常驻进程起不来时自动降级回一次性 spawn，保证「慢但不会完全不工作」。

const { spawn } = require('child_process');
const { PsWorker } = require('./psworker');

const PS_TYPES = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class FG {
  [StructLayout(LayoutKind.Sequential)]
  public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder t, int c);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  [DllImport("kernel32.dll")] public static extern uint GetTickCount();
  public static long IdleMs() {
    LASTINPUTINFO lii = new LASTINPUTINFO();
    lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (!GetLastInputInfo(ref lii)) return 0;
    long idle = (long)GetTickCount() - (long)lii.dwTime;
    if (idle < 0) idle += 4294967296L;
    return idle;
  }
}
"@
`;

// 查询体：只做 Win32 调用 + 一次 Get-Process
const PS_QUERY = `
$h = [FG]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 1024
[FG]::GetWindowText($h, $sb, 1024) | Out-Null
$procId = 0
[FG]::GetWindowThreadProcessId($h, [ref]$procId) | Out-Null
$proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
$pname = ''
$exe = ''
if ($proc) {
  $pname = $proc.ProcessName
  try { $exe = $proc.Path } catch { $exe = '' }
}
$obj = @{ title = $sb.ToString(); pid = $procId; process = $pname; exe = $exe; idleMs = [FG]::IdleMs() }
`;

const WORKER_SCRIPT = PS_TYPES + `
$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$out = [Console]::Out
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim() -eq 'quit') { break }
  if ($line.Trim() -eq 'ping') { $out.WriteLine('{"ok":true}'); $out.Flush(); continue }
  ${PS_QUERY}
  $out.WriteLine(($obj | ConvertTo-Json -Compress))
  $out.Flush()
}
`;

const ONESHOT_SCRIPT = PS_TYPES + PS_QUERY + `
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$obj | ConvertTo-Json -Compress
`;

let worker = null;
let oneshotFailures = 0;
let usingOneshot = false;

function getWorker() {
  if (!worker) {
    worker = new PsWorker('fg', WORKER_SCRIPT);
    worker.start();
  }
  return worker;
}

function normalize(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (!obj.pid && !obj.process) return null;
  return {
    title: obj.title || '',
    pid: obj.pid || 0,
    process: obj.process || '',
    exe: obj.exe || '',
    idleMs: Number(obj.idleMs) || 0,
  };
}

/** 降级路径：一次性 spawn（慢但稳） */
function oneshot() {
  return new Promise((resolve) => {
    let ps;
    try {
      ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ONESHOT_SCRIPT], {
        windowsHide: true,
      });
    } catch (e) {
      resolve(null);
      return;
    }
    let stdout = '';
    const timer = setTimeout(() => {
      try { ps.kill(); } catch (_) {}
      resolve(null);
    }, 4000);
    ps.stdout.on('data', (d) => { stdout += d.toString(); });
    ps.on('error', () => { clearTimeout(timer); resolve(null); });
    ps.on('close', () => {
      clearTimeout(timer);
      const t = stdout.trim();
      if (!t) { resolve(null); return; }
      try { resolve(normalize(JSON.parse(t))); } catch (e) { resolve(null); }
    });
  });
}

/**
 * 获取当前前台窗口信息 + 全局键鼠空闲时长。
 * @returns {Promise<{title:string, pid:number, process:string, exe:string, idleMs:number}|null>}
 */
async function getForegroundWindow() {
  // 常驻进程连续失败 3 次以上 → 本次运行降级为一次性模式
  if (usingOneshot) return oneshot();

  const r = await getWorker().request('fg', 1200);
  const n = normalize(r);
  if (n) {
    oneshotFailures = 0;
    return n;
  }

  // 常驻失败：再试一次（进程可能刚崩，request 内部会重启）
  const r2 = await getWorker().request('fg', 1200);
  const n2 = normalize(r2);
  if (n2) {
    oneshotFailures = 0;
    return n2;
  }

  oneshotFailures++;
  if (oneshotFailures >= 3) {
    usingOneshot = true;
  }
  return oneshot();
}

/** 关程序时调用，别留孤儿 PowerShell */
function stopWorker() {
  if (worker) {
    worker.stop();
    worker = null;
  }
}

/** 诊断用：当前走的是常驻还是降级 */
function getMode() {
  return usingOneshot ? 'oneshot' : 'worker';
}

module.exports = { getForegroundWindow, stopWorker, getMode };
