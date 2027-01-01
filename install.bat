@echo off
REM XploBox - Easy MikroTik Manager. Runs scripts\windows\install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\install.ps1" %*
set code=%errorlevel%
if "%~1"=="" pause
exit /b %code%
