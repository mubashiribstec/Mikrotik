# Installs XploBox-Setup.exe silently, uses it, upgrades over it while running, uninstalls it.
# Only for a throw-away Windows machine (CI): it uses the real user folders.
# Every wait has a limit, and says what was running when it was reached.
param([int]$Rounds = 1)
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
function Show-State {
  if (Test-Path "$env:TEMP\xb-setup.log") { Get-Content "$env:TEMP\xb-setup.log" -Tail 40 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "  log: $_" } }
  Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'XploBox|unins|_iu|\.tmp$' } | ForEach-Object { Write-Host "  running: $($_.ProcessId), started by $($_.ParentProcessId): $($_.CommandLine)" }
}
function Run-Limited($file, $arguments, $what) {
  $p = Start-Process $file -ArgumentList $arguments -PassThru
  $null = $p.Handle # without this the exit code stays empty
  if (-not $p.WaitForExit(90000)) { Show-State; throw "FAILED: $what was not finished after 90 s" }
  if ($p.ExitCode -ne 0) { Show-State; throw "FAILED: $what, exit code $($p.ExitCode)" }
}
function Run-Setup($extra) {
  Run-Limited $setup (@('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART',"/LOG=$env:TEMP\xb-setup.log") + $extra) "Setup $extra"
}
function Start-Xplo {
  Start-Process $exe -ArgumentList '--no-browser' -WindowStyle Hidden
  foreach ($i in 1..60) {
    Start-Sleep -Milliseconds 500
    if (Test-Path "$data\running.json") {
      $r = Get-Content "$data\running.json" -Raw | ConvertFrom-Json
      if ($r.port) {
        try { if ((Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 "http://127.0.0.1:$($r.port)/api/health").StatusCode -eq 200) { return $r } }
        catch { Write-Host "  no answer yet: $($_.Exception.Message)" }
      }
    }
  }
  Show-State; throw 'FAILED: installed program did not start'
}

foreach ($round in 1..$Rounds) {
Write-Host "`nRound $round of $Rounds"; $clock = [Diagnostics.Stopwatch]::StartNew()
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
Run-Limited "$dir\unins000.exe" @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART') 'uninstall'
# A copy of the uninstaller does the last part; it removes unins000.exe at the end.
foreach ($i in 1..40) { if (-not ((Test-Path $exe) -or (Test-Path "$dir\unins000.exe"))) { break }; Start-Sleep -Milliseconds 500 }
Need (-not (Test-Path $exe)) 'uninstall removed the program'
Need (-not (Get-Process -Id $again.pid -ErrorAction SilentlyContinue)) 'uninstall stopped the running copy'
Need (-not ((Test-Path $startMenu) -or (Test-Path $desktop) -or (Test-Path $autostart))) 'uninstall removed the shortcuts'
Need (Test-Path "$data\keep-me.txt") 'silent uninstall kept the settings (the normal one asks)'
Write-Host "round $round took $([math]::Round($clock.Elapsed.TotalSeconds)) s"
}
Write-Host "`nSetup test passed."
