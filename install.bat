@echo off
REM XploBox - Easy MikroTik Manager. Runs scripts\windows\install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\install.ps1" %*
if "%~1"=="" pause
