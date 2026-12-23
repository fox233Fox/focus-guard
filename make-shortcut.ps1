# Generate a Desktop shortcut pointing to start.bat (Focus Guard)
# Usage: right-click "Run with PowerShell", or: pwsh -ExecutionPolicy Bypass -File make-shortcut.ps1
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$bat  = Join-Path $root 'start.bat'
$desktop = [Environment]::GetFolderPath('Desktop')
$lnkPath = Join-Path $desktop 'Focus Guard.lnk'

if (-not (Test-Path $bat)) {
  Write-Host "NOT FOUND: start.bat at $bat" -ForegroundColor Red
  exit 1
}

$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut($lnkPath)
$lnk.TargetPath = $bat
$lnk.WorkingDirectory = $root
$lnk.Description = 'Focus Guard - focus monitor / distraction reminder'
# Use the Electron icon if present
$electronExe = Join-Path $root 'node_modules\electron\dist\electron.exe'
if (Test-Path $electronExe) { $lnk.IconLocation = "$electronExe,0" }
$lnk.Save()

Write-Host "Created desktop shortcut: $lnkPath" -ForegroundColor Green
Write-Host "Double-click it to start Focus Guard."