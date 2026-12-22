@echo off
chcp 65001 >nul
echo [Focus Guard] force stop (skip friction confirm)
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\stop.ps1"
echo.
pause
