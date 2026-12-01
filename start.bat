@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
set NPM=npm.cmd
set "NPM_CONFIG_CACHE=%~dp0.npm-cache"
set "USER_DATA=%~dp0.user-data"
if not exist "%USER_DATA%" mkdir "%USER_DATA%"

if not exist "node_modules\electron\dist\electron.exe" (
  echo [Focus Guard] installing electron...
  set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
  %NPM% install --no-audit --no-fund
  if not exist "node_modules\electron\dist\electron.exe" call :fetch_electron
  if not exist "node_modules\electron\dist\electron.exe" (
    echo [ERROR] electron install failed.
    pause
    exit /b 1
  )
)

"%~dp0node_modules\electron\dist\electron.exe" . --no-sandbox --disable-gpu --disable-gpu-sandbox --disable-software-rasterizer --in-process-gpu --user-data-dir="%USER_DATA%"
if errorlevel 1 pause
endlocal
exit /b 0

:fetch_electron
set "EV=33.4.11"
set "EURL=https://npmmirror.com/mirrors/electron/%EV%/electron-v%EV%-win32-x64.zip"
set "EZIP=node_modules\electron\electron.zip"
set "EDIST=node_modules\electron\dist"
echo [Focus Guard] downloading electron from mirror...
powershell -NoProfile -Command "Invoke-WebRequest -Uri '%EURL%' -OutFile '%EZIP%' -UseBasicParsing"
if not exist "%EZIP%" exit /b 1
echo [Focus Guard] extracting...
powershell -NoProfile -Command "Expand-Archive -Path '%EZIP%' -DestinationPath '%EDIST%' -Force"
del "%EZIP%" 2>nul
exit /b 0
