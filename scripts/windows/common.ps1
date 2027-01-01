# Shared helpers for the XploBox Windows scripts (Windows PowerShell 5.1 and PowerShell 7).
$ErrorActionPreference = 'Stop'
$AppDir    = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$ConfigDir = if ($env:XPLOBOX_HOME) { $env:XPLOBOX_HOME } else { Join-Path $env:USERPROFILE '.xplobox' }
$EnvFile   = Join-Path $ConfigDir 'xplobox.env'
$PidFile   = Join-Path $ConfigDir 'xplobox.pid'
$LogFile   = Join-Path $ConfigDir 'xplobox.log'
$Record    = Join-Path $ConfigDir 'installed'   # which version is installed, and where

function Write-Ok($m)   { Write-Host "[ok] $m" -ForegroundColor Green }
function Write-Warn($m) { Write-Host "[!]  $m" -ForegroundColor Yellow }
function Write-Step($m) { Write-Host ""; Write-Host "==> $m" -ForegroundColor Cyan }

function Read-XploSettings {
  $s = @{ PORT = '4444'; HOST = '127.0.0.1'; LAN_OPT_IN = 'no'; XPLOBOX_DATA_DIR = $ConfigDir }
  if (Test-Path $EnvFile) {
    foreach ($line in Get-Content $EnvFile -Encoding UTF8) {
      if ($line -match '^\s*([A-Z_]+)=(.*)$') { $s[$Matches[1]] = $Matches[2].Trim() }
    }
  }
  # Older versions could not write a user name in Urdu, Arabic or Chinese letters into this file.
  if ($s.XPLOBOX_DATA_DIR -match '\?') { $s.XPLOBOX_DATA_DIR = $ConfigDir }
  # LAN access is only kept if it was chosen explicitly (-Lan); older installs defaulted to it.
  if ($s.LAN_OPT_IN -ne 'yes') { $s.HOST = '127.0.0.1' }
  return $s
}

function Update-PathFromRegistry {
  $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $user    = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = "$machine;$user"
}

$NodeMin = [version]'22.18'

function Get-NodeVersion {
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) { return [version]'0.0' }
  $v = [version]'0.0'
  if ([version]::TryParse((((& node -v) -replace '^v', '') -replace '-.*$', ''), [ref]$v)) { return $v }
  return [version]'0.0'
}

# Does XploBox answer on this port, plain or encrypted?
function Test-XploHealth($port, $seconds = 0) {
  & node (Join-Path $AppDir 'scripts\answers.js') $port $seconds
  return $LASTEXITCODE -eq 0
}

function Get-XploProcess {
  if (-not (Test-Path $PidFile)) { return $null }
  $procId = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1) -as [int]
  if (-not $procId) { return $null }
  $p = Get-CimInstance Win32_Process -Filter "ProcessId = $procId" -ErrorAction SilentlyContinue
  if ($p -and $p.CommandLine -like '*server-enhanced.js*') { return $p }
  return $null
}
