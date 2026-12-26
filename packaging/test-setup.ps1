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
  Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object { Write-Host "  window: '$($_.MainWindowTitle)' of $($_.ProcessName) $($_.Id)" }
  if (Test-Path "$data\errors.log") { Get-Content "$data\errors.log" -Tail 10 | ForEach-Object { Write-Host "  error: $_" } }
}
function Wait-For($what, $seconds, $test) {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while ($clock.Elapsed.TotalSeconds -lt $seconds) { if (& $test) { Ok "$what ($([math]::Round($clock.Elapsed.TotalSeconds, 1)) s)"; return }; Start-Sleep -Milliseconds 250 }
  Show-State; throw "FAILED: $what, not after $seconds s"
}
function Get-OwnWindow { Get-Process | Where-Object { $_.MainWindowTitle -like '*XploBox*' } }
function Close-OwnWindow { Get-OwnWindow | ForEach-Object { [void]$_.CloseMainWindow() } }
function Get-Running { if (Test-Path "$data\running.json") { Get-Content "$data\running.json" -Raw | ConvertFrom-Json } }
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

# As a double-click does it: a window of its own, no console, and closing it ends the program.
Start-Process $exe
Wait-For 'opened a window of its own' 40 { Get-OwnWindow }
$w = Get-OwnWindow | Select-Object -First 1
Need ($w.ProcessName -match '^(msedge|chrome)$') "'$($w.MainWindowTitle)' is drawn by $($w.ProcessName)"
$own = Get-Running
Need (-not (Get-CimInstance Win32_Process -Filter "Name='conhost.exe' AND ParentProcessId=$($own.pid)")) 'no console window'
if ($round -eq 1) {
  Start-Sleep -Seconds 4
  Start-Process $exe
  Start-Sleep -Seconds 4
  Need ((Get-Running).pid -eq $own.pid) 'a second double-click uses the same program'
}
Wait-For 'the window closes' 20 { Close-OwnWindow; -not (Get-OwnWindow) }
Wait-For 'closing the window stopped XploBox' 30 { -not (Get-Process -Id $own.pid -ErrorAction SilentlyContinue) }
if ($round -eq 1) {
  Start-Process $exe -ArgumentList '--nonsense'
  Wait-For 'a mistake is shown in a window, as there is no console' 30 { Get-OwnWindow }
  Wait-For 'the message closes' 20 { Close-OwnWindow; -not (Get-OwnWindow) }
}

$first = Start-Xplo
Ok "started for the background: runs on port $($first.port)"
Need (-not (Get-OwnWindow)) 'without a window'
Set-Content "$data\keep-me.txt" 'user data'
if ($round -eq 1) {
  # Another program reads XploBox.exe for some seconds, like a virus scanner: Setup must wait for it, never close it.
  Remove-Item "$env:TEMP\xb-reader" -ErrorAction SilentlyContinue
  $reader = Start-Process pwsh -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile', '-Command', "`$f = [IO.File]::Open('$exe', 'Open', 'Read', 'ReadWrite'); Set-Content '$env:TEMP\xb-reader' 1; Start-Sleep 6; `$f.Close(); Start-Sleep 90"
  $null = $reader.Handle
  Wait-For 'another program reads XploBox.exe' 30 { Test-Path "$env:TEMP\xb-reader" }
}
Run-Setup @('/TASKS=desktopicon,startup')
if ($round -eq 1) {
  Need (-not $reader.HasExited) 'upgrade waited for the other program and did not close it'
  Stop-Process -Id $reader.Id
}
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
