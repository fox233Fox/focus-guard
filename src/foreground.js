// 前台窗口检测 —— 零原生依赖方案
// 背景：active-win 需要 node-gyp / MSVC 原生编译，在用户机器上编译失败。
// 改用 Windows 自带 PowerShell 调 Win32 API（user32.dll），永不编译。
// 已在 PowerShell 中单独验证可行（能拿到标题/PID/进程名/exe）。

const { spawn } = require('child_process');

// 这段 PowerShell 脚本输出 JSON：{ title, pid, process, exe }
const PS_SCRIPT = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class FG {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder t, int c);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}
"@
$h = [FG]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 1024
[FG]::GetWindowText($h, $sb, 1024) | Out-Null
$procId = 0
[FG]::GetWindowThreadProcessId($h, [ref]$procId) | Out-Null
$proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
$title = $sb.ToString()
$pname = if ($proc) { $proc.ProcessName } else { "" }
$exe = if ($proc) { $proc.Path } else { "" }
@{ title = $title; pid = $procId; process = $pname; exe = $exe } | ConvertTo-Json -Compress
`;

/**
 * 获取当前前台窗口信息。
 * @returns {Promise<{title:string, pid:number, process:string, exe:string}|null>}
 */
function getForegroundWindow() {
  return new Promise((resolve) => {
    let ps;
    try {
      ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT], {
        windowsHide: true,
      });
    } catch (e) {
      resolve(null);
      return;
    }

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { ps.kill(); } catch (_) {}
      resolve(null);
    }, 4000); // 4 秒超时兜底，避免卡死轮询

    ps.stdout.on('data', (d) => { stdout += d.toString(); });
    ps.stderr.on('data', (d) => { stderr += d.toString(); });
    ps.on('error', () => { clearTimeout(timer); resolve(null); });
    ps.on('close', () => {
      clearTimeout(timer);
      const trimmed = stdout.trim();
      if (!trimmed) { resolve(null); return; }
      try {
        const obj = JSON.parse(trimmed);
        resolve({
          title: obj.title || '',
          pid: obj.pid || 0,
          process: obj.process || '',
          exe: obj.exe || '',
        });
      } catch (e) {
        resolve(null);
      }
    });
  });
}

module.exports = { getForegroundWindow };