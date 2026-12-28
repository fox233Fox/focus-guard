// 入站远程桌面（RDP）检测 —— WTS API，零原生依赖
//
// 为什么需要（V6，用户实测）：
//   常开时通过远程桌面连入本机跑程序，focus-guard 进程仍在本地会话里。
//   GetForegroundWindow / GetLastInputInfo 只对进程所在会话有效，看不到远程
//   会话里的操作；判定失真、时间照样被记成「专注」，这些记录没有意义。
//   现在枚举 WTS 会话：只要有「Active 且 WinStation 名为 RDP-Tcp*」的会话，
//   就判定「远程中」，由主进程暂停监督并把这些时间记成 remote 段（不计专注）。
//
// 与 foreground.js 同一套降级思路：
//   · 常驻 PowerShell，Add-Type 只编译一次，之后每条命令只做 Win32 调用（5~20ms）
//   · 检测失败（WTS 不可用 / 超时）返回 null，由上层保持现状，不擅自恢复监督
//
// WTS 会话状态：0=Active 1=Connected 2=ConnectQuery 3=Shadow 4=Disconnected
//               5=Idle 6=Listen 7=Reset 8=Down 9=Init

const { PsWorker } = require('./psworker');

const PS_TYPES = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class WTS {
  [StructLayout(LayoutKind.Sequential)]
  public struct WTS_SESSION_INFO {
    public int SessionId;
    [MarshalAs(UnmanagedType.LPWStr)] public string pWinStationName;
    public int State;
  }
  [DllImport("wtsapi32.dll", SetLastError = true)]
  public static extern bool WTSEnumerateSessions(IntPtr hServer, int Reserved, int Version, out IntPtr ppSessionInfo, out int pCount);
  [DllImport("wtsapi32.dll")]
  public static extern void WTSFreeMemory(IntPtr pMemory);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool ProcessIdToSessionId(uint processId, out uint sessionId);
  public static string Query() {
    IntPtr pp; int count;
    if (!WTSEnumerateSessions(IntPtr.Zero, 0, 1, out pp, out count)) return null;
    StringBuilder sb = new StringBuilder();
    int size = Marshal.SizeOf(typeof(WTS_SESSION_INFO));
    for (int i = 0; i < count; i++) {
      WTS_SESSION_INFO info = (WTS_SESSION_INFO)Marshal.PtrToStructure(
        new IntPtr(pp.ToInt64() + i * size), typeof(WTS_SESSION_INFO));
      if (sb.Length > 0) sb.Append("\\n");
      sb.Append(info.SessionId).Append("|").Append(info.pWinStationName == null ? "" : info.pWinStationName)
        .Append("|").Append(info.State);
    }
    WTSFreeMemory(pp);
    return sb.ToString();
  }
  public static int MySession() {
    uint sid;
    if (!ProcessIdToSessionId((uint)System.Diagnostics.Process.GetCurrentProcess().Id, out sid)) return -1;
    return (int)sid;
  }
}
"@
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
  $raw = [WTS]::Query()
  if ($null -eq $raw) {
    $out.WriteLine('{"ok":false}')
    $out.Flush()
    continue
  }
  $sessions = @()
  foreach ($ln in ($raw -split "\`n")) {
    $p = $ln.Split('|')
    if ($p.Length -ge 3) {
      $sessions += @{ id = [int]$p[0]; name = $p[1]; state = [int]$p[2] }
    }
  }
  $remote = $false
  foreach ($s in $sessions) {
    if ($s.state -eq 0 -and $s.name -match '^RDP-Tcp') { $remote = $true }
  }
  $obj = @{
    ok = $true
    remote = $remote
    sessions = $sessions
    mySession = [WTS]::MySession()
    ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  }
  $out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 5))
  $out.Flush()
}
`;

let worker = null;

function getWorker() {
  if (!worker) {
    worker = new PsWorker('session', WORKER_SCRIPT);
    worker.start();
  }
  return worker;
}

/**
 * 归一化一次 WTS 查询结果。
 * 纯函数，便于无头测试；PowerShell 单元素数组会被解包成对象，这里统一处理。
 * @param {object|null} obj
 * @returns {{remote:boolean, sessions:Array, mySession:number, ts:number}|null}
 */
function parseRemoteState(obj) {
  if (!obj || typeof obj !== 'object' || obj.ok !== true) return null;
  let list = obj.sessions;
  if (!Array.isArray(list)) list = list ? [list] : [];
  const sessions = list
    .filter((s) => s && typeof s === 'object')
    .map((s) => ({
      id: Number(s.id) || 0,
      name: String(s.name || ''),
      state: Number(s.state) || 0,
    }));
  const rdp = sessions.filter((s) => s.state === 0 && /^RDP-Tcp/i.test(s.name));
  return {
    remote: rdp.length > 0,
    sessions,
    mySession: Number(obj.mySession) || 0,
    ts: Number(obj.ts) || 0,
  };
}

/**
 * 查询当前是否存在活动中的入站远程桌面会话。
 * @returns {Promise<{remote:boolean, sessions:Array, mySession:number, ts:number}|null>}
 *          null = 检测失败（WTS 不可用/超时），调用方应保持现状
 */
async function detectRemote(timeoutMs = 1200) {
  const r = await getWorker().request('session', timeoutMs);
  return parseRemoteState(r);
}

function stopWorker() {
  if (worker) {
    worker.stop();
    worker = null;
  }
}

module.exports = { detectRemote, parseRemoteState, stopWorker };
