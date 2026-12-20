@echo off
REM XploBox - Easy MikroTik Manager. Runs scripts\windows\start.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\start.ps1" %*
if errorlevel 1 if "%~1"=="" pause
