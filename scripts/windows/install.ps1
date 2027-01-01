# XploBox - Easy MikroTik Manager: install or update on Windows, from the source files.
# It looks for an earlier XploBox first and keeps its settings, port and automatic start.
#   install.bat                 install or update, add shortcuts, start XploBox
#   install.bat -Autostart      also start XploBox when you sign in to Windows
#   install.bat -LocalOnly      only this PC can open it (default)
#   install.bat -Lan            phones and other computers on your network can open it too, encrypted
#   install.bat -Port 8080      use another port (default 4444)
#   install.bat -NoStart        install only
#   install.bat -Yes            do not ask anything
# XploBox never asks for or stores your router password: you log in on the web page.
param([switch]$Autostart, [switch]$LocalOnly, [switch]$Lan, [int]$Port = 0, [switch]$NoStart, [switch]$Yes)
. (Join-Path $PSScriptRoot 'common.ps1')

Write-Host "XploBox - Easy MikroTik Manager" -ForegroundColor Cyan

# ------------------------------------------------------------ an earlier installation
Write-Step 'Looking for an earlier installation'
$version = [string](Get-Content (Join-Path $AppDir 'package.json') -Raw | ConvertFrom-Json).version
$oldVersion = ''; $oldDir = ''
if (Test-Path $Record) {
  foreach ($line in Get-Content $Record -Encoding UTF8) {
    if ($line -match '^version=(\d+\.\d+\.\d+)') { $oldVersion = $Matches[1] }
    if ($line -match '^dir=(.+)$') { $oldDir = $Matches[1] }
  }
}
$running = Get-XploProcess
if (-not $oldDir -and $running -and $running.CommandLine -match '"([^"]+)\\server-enhanced\.js"') { $oldDir = $Matches[1] }
if (-not $oldVersion -and $oldDir -and $oldDir -ne $AppDir -and (Test-Path (Join-Path $oldDir 'package.json'))) {
  $oldVersion = [string](Get-Content (Join-Path $oldDir 'package.json') -Raw | ConvertFrom-Json).version
}
$found = $oldVersion -or $oldDir -or (Test-Path $EnvFile)
if ($found) {
  $what = if ($oldVersion) { "version $oldVersion" } else { 'an earlier version' }
  $where = if ($oldDir) { " in $oldDir" } else { '' }
  Write-Ok "Found $what$where. Your settings are kept."
} else { Write-Ok 'None found: this is a new installation' }
# The ready-made program (XploBox-Setup.exe) is a separate one with its own settings.
$program = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{6B0F3B52-6D0B-4C1E-9E39-2B6C1D6E7A41}_is1' -ErrorAction SilentlyContinue
if ($program) { Write-Warn "The Windows program XploBox $($program.DisplayVersion) is installed too. You need only one of the two; remove the other in Windows Settings, Apps." }
if ($oldVersion -and ([version]$version -lt [version]$oldVersion) -and -not $Yes) {
  $a = Read-Host "Version $oldVersion is installed. This one is OLDER ($version). Go back to it? [y/N]"
  if ($a -notmatch '^[yY]') { throw "Not changed: version $oldVersion is newer than $version. To go back anyway: install.bat -Yes" }
}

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
if ($oldVersion -and $oldVersion -ne $version) { Write-Step "Updating XploBox $oldVersion to $version" } else { Write-Step "Installing XploBox $version" }
$modules = Join-Path $AppDir 'node_modules'; $keyFile = Join-Path $modules '.xplobox-key'
$new = Join-Path $AppDir '.xplobox-new'
# Not Get-FileHash: Windows PowerShell does not find it when it was started from PowerShell 7.
$sha = [Security.Cryptography.SHA256]::Create()
$hash = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes((Join-Path $AppDir 'package-lock.json')))) -replace '-', ''
$key = "$hash $(& node -p 'process.versions.modules + process.arch')"
$same = (Test-Path $keyFile) -and ((Get-Content $keyFile -Raw).Trim() -eq $key)
if ($same) { Write-Ok 'The packages it needs did not change' }
else {
  # In a folder beside it, so that a broken download leaves the installed one as it was.
  if (Test-Path $new) { Remove-Item $new -Recurse -Force }
  New-Item -ItemType Directory $new | Out-Null
  Copy-Item (Join-Path $AppDir 'package.json'), (Join-Path $AppDir 'package-lock.json') $new
  Push-Location $new
  try { & npm.cmd ci --omit=dev --no-audit --no-fund --no-update-notifier; $code = $LASTEXITCODE } finally { Pop-Location }
  if ($code -ne 0) {
    Remove-Item $new -Recurse -Force -ErrorAction SilentlyContinue
    throw 'npm could not get the packages (see the messages above). Is the internet working? Nothing was changed; try again.'
  }
}
# Everything is ready: only now the old one stops.
& (Join-Path $PSScriptRoot 'stop.ps1') -Quiet
if (-not $same) {
  if (Test-Path $modules) { Remove-Item $modules -Recurse -Force }
  Move-Item (Join-Path $new 'node_modules') $modules
  Remove-Item $new -Recurse -Force -ErrorAction SilentlyContinue
  Set-Content -Path $keyFile -Value $key -Encoding ASCII
}
Push-Location $AppDir
try {
  & npm.cmd run build --silent
  if ($LASTEXITCODE -ne 0) { throw 'Building the web page failed (see the messages above).' }
} finally { Pop-Location }
Write-Ok "Installed in $AppDir"

# ------------------------------------------------------------ settings
New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null
$old = Join-Path $env:USERPROFILE '.netforge'   # renamed from NetForge: carry settings over
if (Test-Path $old) {   # only what is not there yet: never over newer settings
  Get-ChildItem $old | Where-Object { -not (Test-Path (Join-Path $ConfigDir $_.Name)) } | Copy-Item -Destination $ConfigDir -Recurse -ErrorAction SilentlyContinue
}
foreach ($f in @((Join-Path $ConfigDir 'config.bat'), (Join-Path $old 'config.bat'))) {
  if ((Test-Path $f) -and (Select-String -Path $f -Pattern 'ROUTER_PASS' -Quiet)) {
    Remove-Item $f -Force
    Write-Warn "Removed $f (an old installer stored your router password there)."
  }
}
if ($found -and $oldVersion -ne $version) {   # a copy of the settings, as they were before the update
  $copy = Join-Path $ConfigDir 'before-update'
  if (Test-Path $copy) { Remove-Item $copy -Recurse -Force }
  New-Item -ItemType Directory $copy | Out-Null
  Get-ChildItem $ConfigDir -File | Where-Object { $_.Extension -in '.json', '.key', '.pem', '.env' } | Copy-Item -Destination $copy
}
$s = Read-XploSettings   # keep what was chosen last time unless options say otherwise
if ($Port -gt 0) { $s.PORT = "$Port" }
if ($LocalOnly) { $s.HOST = '127.0.0.1' }
if ($Lan) { $s.HOST = '0.0.0.0' }
$s.LAN_OPT_IN = if ($s.HOST -eq '127.0.0.1') { 'no' } else { 'yes' }
# Settings that you added to the file yourself stay.
$more = @()
if (Test-Path $EnvFile) { $more = @(Get-Content $EnvFile -Encoding UTF8 | Where-Object { $_ -notmatch '^\s*(#|PORT=|HOST=|LAN_OPT_IN=|XPLOBOX_DATA_DIR=|$)' }) }
@(
  '# XploBox settings. Change them, then run stop.bat and start.bat.',
  "PORT=$($s.PORT)",
  "HOST=$($s.HOST)",
  "LAN_OPT_IN=$($s.LAN_OPT_IN)",
  "XPLOBOX_DATA_DIR=$ConfigDir"
) + $more | Set-Content -Path $EnvFile -Encoding UTF8
$oldNotif = Join-Path $AppDir 'notif-config.json'
if ((Test-Path $oldNotif) -and -not (Test-Path (Join-Path $ConfigDir 'notif-config.json'))) { Copy-Item $oldNotif $ConfigDir }
Write-Ok "Settings in $EnvFile"

# ------------------------------------------------------------ firewall (phones/tablets)
if ($s.HOST -ne '127.0.0.1') {
  $rule = 'XploBox'
  try {
    $have = Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue
    if ($have) {
      if (@($have | Get-NetFirewallPortFilter | Where-Object { $_.LocalPort -ne $s.PORT }).Count) {   # the port was changed
        Set-NetFirewallRule -DisplayName $rule -LocalPort ([int]$s.PORT)
        Write-Ok "Windows Firewall allows port $($s.PORT) now, not the old one"
      }
    } else {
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
$startup = Join-Path ([Environment]::GetFolderPath('Startup')) 'XploBox.lnk'
if ($Autostart -or (Test-Path $startup)) {   # it was on already: it has to start this one, not the old folder
  New-Shortcut $startup $startBat '-NoBrowser' 7
  Write-Ok 'XploBox starts when you sign in to Windows'
}

# ------------------------------------------------------------ start
if (-not $NoStart) {
  Write-Step 'Starting XploBox'
  $global:LASTEXITCODE = 0
  & (Join-Path $PSScriptRoot 'start.ps1')
  if ($LASTEXITCODE -ne 0) {
    throw "XploBox $version did not start. The lines above say why.$(if ($oldDir -and $oldDir -ne $AppDir -and (Test-Path $oldDir)) { " The earlier one is still in $oldDir : run its install.bat with -Yes to go back." })"
  }
}
Set-Content -Path $Record -Value "version=$version", "dir=$AppDir" -Encoding UTF8

Write-Host ""
Write-Host $(if ($oldVersion -and $oldVersion -ne $version) { "XploBox is updated: $oldVersion to $version." } else { "XploBox $version is ready." }) -ForegroundColor Green
Write-Host "  On this PC:        http://localhost:$($s.PORT)"
if ($s.HOST -ne '127.0.0.1') {
  Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
    Select-Object -First 3 | ForEach-Object { Write-Host "  On your network:   https://$($_.IPAddress):$($s.PORT)   (phones, tablets)" }
  Write-Host '  Each device warns once, because XploBox made its certificate itself. Its fingerprint: Settings, Phones and other devices.'
  if ($s.XPLOBOX_HTTPS -match '^"?(off|no|0|false)') { Write-Warn 'Encryption is switched off (XPLOBOX_HTTPS). Anyone on this network can see the router password while you log in.' }
} else {
  Write-Host '  For your phone: XploBox, Settings, Phones and other devices.'
}
Write-Host ''
Write-Host "Log in with your MikroTik's address (usually 192.168.88.1), username and password."
Write-Host 'Start: XploBox shortcut or start.bat    Stop: stop.bat    Remove: uninstall.bat'
if ($oldDir -and $oldDir -ne $AppDir -and (Test-Path $oldDir)) { Write-Host ''; Write-Host "The old folder $oldDir is not used any more. You can delete it." }
