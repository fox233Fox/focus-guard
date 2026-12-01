// Win32 窗口操作辅助 —— 阻止阶段用（零原生依赖，PowerShell 调 user32.dll）
// 难点：Windows 有「前台锁」，普通进程 SetForegroundWindow 抢不过前台应用。
// 解法：① 枚举目标进程的顶层窗口（pid 可能对应子窗口，需找可激活的顶层 hwnd）
//       ② 最小化分心窗口（Edge）→ ③ SwitchToThisWindow 强制激活目标窗口（不受前台锁限制）

const { spawn } = require('child_process');

function runPS(script, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let ps;
    try {
      ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    } catch (e) { resolve(null); return; }
    let out = '';
    const timer = setTimeout(() => { try { ps.kill(); } catch (_) {} resolve(out.trim()); }, timeoutMs);
    ps.stdout.on('data', (d) => { out += d.toString(); });
    ps.on('error', () => { clearTimeout(timer); resolve(null); });
    ps.on('close', () => { clearTimeout(timer); resolve(out.trim()); });
  });
}

/**
 * 枚举某进程所有可见的顶层窗口句柄（十进制字符串数组）。
 */
async function getTopLevelWindows(pid) {
  if (!pid) return [];
  const script = `
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text; using System.Collections.Generic;
public class WinEnum {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static List<long> Get(long targetPid) {
    var list = new List<long>();
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == (uint)targetPid && IsWindowVisible(h)) list.Add(h.ToInt64());
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@
[WinEnum]::Get(${pid}) | ForEach-Object { $_ }
`;
  const out = await runPS(script);
  if (!out) return [];
  return out.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
}

/**
 * 切到目标窗口（枚举顶层窗口逐个尝试 SwitchToThisWindow）。
 * @returns {Promise<boolean>} 是否成功激活
 */
async function focusWindowByPid(pid) {
  if (!pid) return false;
  const hwnds = await getTopLevelWindows(pid);
  if (!hwnds.length) return false;
  // 从后往前试（后枚举的通常是更前台/主要的窗口）
  for (let i = hwnds.length - 1; i >= 0; i--) {
    const script = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public class FG3 {
  [DllImport("user32.dll")] public static extern bool SwitchToThisWindow(IntPtr h, bool alt);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@
$h = [IntPtr]::new(${hwnds[i]})
[FG3]::ShowWindow($h, 9) | Out-Null   # SW_RESTORE
[FG3]::SwitchToThisWindow($h, $true) | Out-Null
Start-Sleep -Milliseconds 120
if ([FG3]::GetForegroundWindow() -eq $h) { Write-Output "ok" } else { Write-Output "no" }
`;
    const r = await runPS(script, 1500);
    if (r && r.includes('ok')) return true;
  }
  return false;
}

/**
 * 最小化某进程的所有顶层窗口（用于把分心窗口 Edge 收起来）。
 * @returns {Promise<number>} 最小化的窗口数
 */
async function minimizeWindowsByPid(pid) {
  if (!pid) return 0;
  const hwnds = await getTopLevelWindows(pid);
  let n = 0;
  for (const hwnd of hwnds) {
    const script = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public class MNZ { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd); }
"@
[MNZ]::ShowWindow([IntPtr]::new(${hwnd}), 6) | Out-Null   # SW_MINIMIZE = 6
Write-Output "1"
`;
    const r = await runPS(script, 1500);
    if (r && r.includes('1')) n++;
  }
  return n;
}

/**
 * 锁屏（Windows LockWorkStation）—— 阻止 stage2，默认关闭。
 */
function lockWorkstation() {
  return new Promise((resolve) => {
    let ps;
    try {
      ps = spawn('rundll32.exe', ['user32.dll,LockWorkStation'], { windowsHide: true });
    } catch (e) { resolve(false); return; }
    ps.on('error', () => resolve(false));
    ps.on('close', () => resolve(true));
  });
}

module.exports = { focusWindowByPid, minimizeWindowsByPid, getTopLevelWindows, lockWorkstation };