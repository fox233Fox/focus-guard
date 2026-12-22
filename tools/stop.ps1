# 应急：强制结束 Focus Guard（跳过摩擦确认）
# 由 stop.bat 调用。只在「点退出没反应」这种被锁死的情况下用。

$procs = @(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like '*focus-guard*' })

if (-not $procs) {
  Write-Host '没有找到 focus-guard 进程（可能已经退出了）'
  return
}

# 先杀主进程，子进程会跟着退；再兜底清理残留
$main = $procs | Where-Object { $_.CommandLine -notmatch '--type=' }
foreach ($p in $main) {
  Write-Host ("结束主进程 PID {0}" -f $p.ProcessId)
  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}

Start-Sleep -Milliseconds 800

$left = @(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like '*focus-guard*' })
foreach ($p in $left) {
  Write-Host ("清理残留子进程 PID {0}" -f $p.ProcessId)
  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}

Write-Host ''
Write-Host '已结束。当日数据在退出前最后一次落盘（最多丢 60 秒）。'
Write-Host '下次启动会沿用上次的任务声明自动开块。'
