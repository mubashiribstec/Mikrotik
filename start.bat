@echo off
REM XploBox - Easy MikroTik Manager. Runs scripts\windows\start.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\start.ps1" %*
set code=%errorlevel%
if not "%code%"=="0" if "%~1"=="" pause
exit /b %code%
