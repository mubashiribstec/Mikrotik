# XploBox - Easy MikroTik Manager: Windows installer.
#   install.bat                 install, add shortcuts, start XploBox
#   install.bat -Autostart      also start XploBox when you sign in to Windows
#   install.bat -LocalOnly      only this PC can open it (default)
#   install.bat -Lan            phones/tablets on your network can open it too. WARNING: anyone on
#                               this network can see the router password while you log in over HTTP.
#   install.bat -Port 8080      use another port (default 4444)
#   install.bat -NoStart        install only
# XploBox never asks for or stores your router password: you log in on the web page.
param([switch]$Autostart, [switch]$LocalOnly, [switch]$Lan, [int]$Port = 0, [switch]$NoStart, [switch]$Yes)
. (Join-Path $PSScriptRoot 'common.ps1')

Write-Host "XploBox - Easy MikroTik Manager" -ForegroundColor Cyan
Write-Host "Installing in $AppDir"

# ------------------------------------------------------------ Node.js
Write-Step 'Checking Node.js'
if ((Get-NodeVersion) -ge $NodeMin) {
  Write-Ok "Node.js $(node -v)"
} else {
  if ((Get-NodeVersion) -gt [version]'0.0') { Write-Warn "Node.js $(node -v) is too old (need $NodeMin or newer)." } else { Write-Warn 'Node.js is not installed.' }
  if (-not $Yes) {
    $a = Read-Host 'Install Node.js LTS now? [Y/n]'
    if ($a -match '^[nN]') { throw "XploBox needs Node.js $NodeMin or newer: https://nodejs.org" }
  }
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    throw 'winget is not available. Install Node.js LTS from https://nodejs.org, then run install.bat again.'
  }
  winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
  Update-PathFromRegistry
  if ((Get-NodeVersion) -lt $NodeMin) { throw 'Node.js was installed but is not found yet. Close this window, open a new one and run install.bat again.' }
  Write-Ok "Node.js $(node -v)"
}

# ------------------------------------------------------------ app
Write-Step 'Installing XploBox'
Push-Location $AppDir
try {
  if (Test-Path 'package-lock.json') { & npm.cmd ci --omit=dev --no-audit --no-fund } else { & npm.cmd install --omit=dev --no-audit --no-fund }
  if ($LASTEXITCODE -ne 0) { throw 'npm could not install XploBox (see the messages above).' }
  & npm.cmd run build --silent
  if ($LASTEXITCODE -ne 0) { throw 'Building the web page failed (see the messages above).' }
} finally { Pop-Location }
Write-Ok 'Installed'

# ------------------------------------------------------------ settings
New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null
$old = Join-Path $env:USERPROFILE '.netforge'   # renamed from NetForge: carry settings over
if (Test-Path $old) { Copy-Item -Path (Join-Path $old '*') -Destination $ConfigDir -Recurse -ErrorAction SilentlyContinue }
foreach ($f in @((Join-Path $ConfigDir 'config.bat'), (Join-Path $old 'config.bat'))) {
  if ((Test-Path $f) -and (Select-String -Path $f -Pattern 'ROUTER_PASS' -Quiet)) {
    Remove-Item $f -Force
    Write-Warn "Removed $f (an old installer stored your router password there)."
  }
}
$s = Read-XploSettings   # keep what was chosen last time unless options say otherwise
if ($Port -gt 0) { $s.PORT = "$Port" }
if ($LocalOnly) { $s.HOST = '127.0.0.1' }
if ($Lan) { $s.HOST = '0.0.0.0' }
$s.LAN_OPT_IN = if ($s.HOST -eq '127.0.0.1') { 'no' } else { 'yes' }
@(
  '# XploBox settings. Change them, then run stop.bat and start.bat.',
  "PORT=$($s.PORT)",
  "HOST=$($s.HOST)",
  "LAN_OPT_IN=$($s.LAN_OPT_IN)",
  "XPLOBOX_DATA_DIR=$ConfigDir"
) | Set-Content -Path $EnvFile -Encoding ASCII
$oldNotif = Join-Path $AppDir 'notif-config.json'
if ((Test-Path $oldNotif) -and -not (Test-Path (Join-Path $ConfigDir 'notif-config.json'))) { Copy-Item $oldNotif $ConfigDir }
Write-Ok "Settings in $EnvFile"

# ------------------------------------------------------------ firewall (phones/tablets)
if ($s.HOST -ne '127.0.0.1') {
  $rule = 'XploBox'
  try {
    if (-not (Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue)) {
      New-NetFirewallRule -DisplayName $rule -Direction Inbound -Protocol TCP -LocalPort ([int]$s.PORT) -Action Allow -Profile Private,Domain | Out-Null
      Write-Ok "Windows Firewall allows port $($s.PORT) on private networks"
    }
  } catch {
    Write-Warn "Couldn't add a Windows Firewall rule (needs administrator). If phones can't open XploBox, run install.bat as administrator once."
  }
}

# ------------------------------------------------------------ shortcuts
Write-Step 'Adding shortcuts'
$shell = New-Object -ComObject WScript.Shell
function New-Shortcut($path, $target, $arguments, $style) {
  $lnk = $shell.CreateShortcut($path)
  $lnk.TargetPath = $target
  $lnk.Arguments = $arguments
  $lnk.WorkingDirectory = $AppDir
  $lnk.WindowStyle = $style   # 1 normal, 7 minimized
  $lnk.Description = 'XploBox - Easy MikroTik Manager'
  $lnk.Save()
}
$startBat = Join-Path $AppDir 'start.bat'
$programs = [Environment]::GetFolderPath('Programs')
$desktop  = [Environment]::GetFolderPath('Desktop')
New-Shortcut (Join-Path $programs 'XploBox.lnk') $startBat '' 7
New-Shortcut (Join-Path $desktop 'XploBox.lnk') $startBat '' 7
Write-Ok 'Start menu and desktop shortcuts: XploBox'
if ($Autostart) {
  $startup = [Environment]::GetFolderPath('Startup')
  New-Shortcut (Join-Path $startup 'XploBox.lnk') $startBat '-NoBrowser' 7
  Write-Ok 'XploBox starts when you sign in to Windows'
}

# ------------------------------------------------------------ start
if (-not $NoStart) {
  Write-Step 'Starting XploBox'
  & (Join-Path $PSScriptRoot 'stop.ps1') -Quiet
  & (Join-Path $PSScriptRoot 'start.ps1')
}

Write-Host ""
Write-Host 'XploBox is ready.' -ForegroundColor Green
Write-Host "  On this PC:        http://localhost:$($s.PORT)"
if ($s.HOST -ne '127.0.0.1') {
  Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
    Select-Object -First 3 | ForEach-Object { Write-Host "  On your network:   http://$($_.IPAddress):$($s.PORT)   (phones, tablets)" }
  Write-Warn 'Anyone on this network can see the router password while you log in over HTTP.'
} else {
  Write-Host '  Only this PC can open it. For phones/tablets: install.bat -Lan'
}
Write-Host ''
Write-Host "Log in with your MikroTik's address (usually 192.168.88.1), username and password."
Write-Host 'Start: XploBox shortcut or start.bat    Stop: stop.bat    Remove: uninstall.bat'
