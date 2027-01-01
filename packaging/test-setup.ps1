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


# Setup's own window, used like a person does it: read what it says, press its button.
Add-Type -TypeDefinition @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class SetupPage {
  delegate bool Each(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each e, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, Each e, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, StringBuilder s);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  static string Text(IntPtr h) { var s = new StringBuilder(2000); SendMessage(h, 0x000D, (IntPtr)s.Capacity, s); return s.ToString(); }
  static string Kind(IntPtr h) { var s = new StringBuilder(200); GetClassName(h, s, s.Capacity); return s.ToString(); }
  static IntPtr Window() { var found = IntPtr.Zero; EnumWindows((h, l) => { if (IsWindowVisible(h) && Kind(h) == "TWizardForm") { found = h; return false; } return true; }, IntPtr.Zero); return found; }
  static List<IntPtr> Parts() { var all = new List<IntPtr>(); var w = Window(); if (w != IntPtr.Zero) EnumChildWindows(w, (h, l) => { if (IsWindowVisible(h)) all.Add(h); return true; }, IntPtr.Zero); return all; }
  public static string Read() { var t = new StringBuilder(); foreach (var h in Parts()) { var s = Text(h); if (s != "") t.Append(s).Append("\n"); } return t.ToString(); }
  public static bool Press(string button) {
    foreach (var h in Parts()) if (Kind(h).EndsWith("Button") && Text(h).Replace("&", "") == button) return PostMessage(GetParent(h), 0x0111, IntPtr.Zero, h);
    return false;
  }
}
'@
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{6B0F3B52-6D0B-4C1E-9E39-2B6C1D6E7A41}_is1'
$now = (Get-Content "$PSScriptRoot\..\package.json" -Raw | ConvertFrom-Json).version
function Use-Setup($title, $button, $end) {
  $p = Start-Process $setup -PassThru
  Wait-For "Setup says: $title" 60 { [SetupPage]::Read() -match [regex]::Escape($title) }
  Write-Host (([SetupPage]::Read().Trim() -split "`n" | ForEach-Object { "    | $_" }) -join "`n")
  Need ([SetupPage]::Press($button)) "one click on '$button'"
  Wait-For "and it is done: $end" 90 { [SetupPage]::Read() -match [regex]::Escape($end) }
  Need ([SetupPage]::Press('Finish')) 'Finish'
  Wait-For 'XploBox opens by itself' 40 { Get-OwnWindow | Where-Object { $_.ProcessName -match '^(msedge|chrome)$' } } # not Setup's own window, which is just closing
  $mine = Get-Running
  Wait-For 'and closes again' 30 { Close-OwnWindow; -not (Get-OwnWindow) }
  Wait-For 'XploBox has stopped' 30 { -not (Get-Process -Id $mine.pid -ErrorAction SilentlyContinue) }
  if (-not $p.WaitForExit(20000)) { throw 'FAILED: Setup did not end' }
}

foreach ($round in 1..$Rounds) {
Write-Host "`nRound $round of $Rounds"; $clock = [Diagnostics.Stopwatch]::StartNew()
if ($round -eq 1) { Use-Setup "Install XploBox $now" 'Install' 'Completing' } else { Run-Setup @() }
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

if ($round -eq 1) {
  # An earlier version is found and updated; a newer one is not replaced by accident.
  Set-ItemProperty $key DisplayVersion '1.9.0'
  Use-Setup "Update XploBox 1.9.0 to $now" 'Update' "XploBox is updated to $now"
  Need ((Get-ItemProperty $key).DisplayVersion -eq $now) 'Windows shows the new version'
  Set-ItemProperty $key DisplayVersion '99.0.0'
  $p = Start-Process $setup -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART' -PassThru; $null = $p.Handle
  Need ($p.WaitForExit(60000) -and $p.ExitCode -ne 0) "a newer version is not replaced without a question (exit code $($p.ExitCode))"
  Need ((Get-ItemProperty $key).DisplayVersion -eq '99.0.0') 'and stays as it was'
  Set-ItemProperty $key DisplayVersion $now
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
