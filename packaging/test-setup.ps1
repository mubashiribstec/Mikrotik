# Installs XploBox-Setup.exe silently, uses it, upgrades over it while running, uninstalls it.
# Only for a throw-away Windows machine (CI): it uses the real user folders.
$ErrorActionPreference = 'Stop'
$setup = (Resolve-Path "$PSScriptRoot\..\build\XploBox-Setup.exe").Path
$dir   = "$env:LOCALAPPDATA\Programs\XploBox"
$exe   = "$dir\XploBox.exe"
$data  = "$env:APPDATA\XploBox"
$startMenu = "$([Environment]::GetFolderPath('Programs'))\XploBox.lnk"
$desktop   = "$([Environment]::GetFolderPath('Desktop'))\XploBox.lnk"
$autostart = "$([Environment]::GetFolderPath('Startup'))\XploBox.lnk"

if ((Test-Path $dir) -or (Test-Path $data)) { throw "XploBox is already on this computer. This test is only for a clean machine." }
function Ok($m) { Write-Host "ok  $m" }
function Need($cond, $m) { if (-not $cond) { throw "FAILED: $m" }; Ok $m }
function Run-Setup($extra) {
  $p = Start-Process $setup -ArgumentList (@('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART',"/LOG=$env:TEMP\xb-setup.log") + $extra) -PassThru -Wait
  if ($p.ExitCode -ne 0) { Get-Content "$env:TEMP\xb-setup.log" -Tail 40; throw "Setup exit code $($p.ExitCode)" }
}
function Start-Xplo {
  Start-Process $exe -ArgumentList '--no-browser' -WindowStyle Hidden
  foreach ($i in 1..60) {
    Start-Sleep -Milliseconds 500
    if (Test-Path "$data\running.json") {
      $r = Get-Content "$data\running.json" -Raw | ConvertFrom-Json
      if ($r.port) { if ((Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$($r.port)/api/health").StatusCode -eq 200) { return $r } }
    }
  }
  throw 'FAILED: installed program did not start'
}

Run-Setup @()
Need (Test-Path $exe) "installed in $dir without administrator rights"
Need (Test-Path $startMenu) 'Start menu shortcut'
Need (Test-Path $desktop) 'desktop shortcut'
Need (-not (Test-Path $autostart)) 'start with Windows is off by default'
$v = (Get-Item $exe).VersionInfo
Need ($v.ProductName -eq 'XploBox') "version details: $($v.FileDescription) $($v.ProductVersion)"

$first = Start-Xplo
Ok "installed program runs on port $($first.port)"
Set-Content "$data\keep-me.txt" 'user data'
Run-Setup @('/TASKS=desktopicon,startup')
Need (-not (Get-Process -Id $first.pid -ErrorAction SilentlyContinue)) 'upgrade stopped the running copy'
Need (Test-Path "$data\keep-me.txt") 'upgrade kept the settings folder'
Need (Test-Path $autostart) 'start with Windows can be chosen'
Run-Setup @('/TASKS=desktopicon')
Need (-not (Test-Path $autostart)) 'and switched off again'

$again = Start-Xplo
$un = Start-Process "$dir\unins000.exe" -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART' -PassThru -Wait
foreach ($i in 1..40) { if (-not (Test-Path $exe)) { break }; Start-Sleep -Milliseconds 500 }
Need (-not (Test-Path $exe)) 'uninstall removed the program'
Need (-not (Get-Process -Id $again.pid -ErrorAction SilentlyContinue)) 'uninstall stopped the running copy'
Need (-not ((Test-Path $startMenu) -or (Test-Path $desktop) -or (Test-Path $autostart))) 'uninstall removed the shortcuts'
Need (Test-Path "$data\keep-me.txt") 'silent uninstall kept the settings (the normal one asks)'
Write-Host "`nSetup test passed."
