@echo off
REM Focus Guard - create desktop shortcut (double-click to run, ASCII only for codepage safety)
setlocal
cd /d "%~dp0"

if not exist "start.bat" (
  echo [ERROR] start.bat not found. Run this from the focus-guard folder.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$root = '%cd%';" ^
  "$desktop = [Environment]::GetFolderPath('Desktop');" ^
  "if (-not $desktop -or -not (Test-Path $desktop)) { $desktop = \"$env:USERPROFILE\Desktop\"; }" ^
  "$lnkPath = Join-Path $desktop 'Focus Guard.lnk';" ^
  "$shell = New-Object -ComObject WScript.Shell;" ^
  "$lnk = $shell.CreateShortcut($lnkPath);" ^
  "$lnk.TargetPath = Join-Path $root 'start.bat';" ^
  "$lnk.WorkingDirectory = $root;" ^
  "$lnk.Description = 'Focus Guard - focus monitor / distraction reminder';" ^
  "$exe = Join-Path $root 'node_modules\electron\dist\electron.exe';" ^
  "if (Test-Path $exe) { $lnk.IconLocation = \"$exe,0\"; }" ^
  "$lnk.Save();" ^
  "if (Test-Path $lnkPath) { Write-Host ('OK created: ' + $lnkPath) -ForegroundColor Green } else { Write-Host 'FAILED' -ForegroundColor Red }"

echo.
pause
endlocal