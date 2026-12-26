# TEMPORARY. Updates XploBox again and again, in one of four ways.
param([string]$Variant, [int]$Rounds = 5)
$ErrorActionPreference = 'Stop'
$setup = (Resolve-Path "$PSScriptRoot\..\..\build\XploBox-Setup.exe").Path
$exe = "$env:LOCALAPPDATA\Programs\XploBox\XploBox.exe"; $data = "$env:APPDATA\XploBox"
function Note($m) { Write-Host $m; Add-Content "$env:TEMP\xb-progress.log" "$((Get-Date).ToString('HH:mm:ss.f')) $m" }
function Limited($file, $arguments) { $p = Start-Process $file -ArgumentList $arguments -PassThru; $null = $p.Handle; if (-not $p.WaitForExit(60000)) { throw "$file $arguments : no end after 60 s" }; $p.ExitCode }
function Setup($tasks) {
  $a = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LOG=$env:TEMP\xb-setup.log", "/TASKS=$tasks")
  Note "setup $tasks"; $c = Limited $setup $a; Note "setup ended: $c"; if ($c -ne 0) { Get-Content "$env:TEMP\xb-setup.log" -Tail 30; throw "Setup failed: $c" }
  Select-String "$env:TEMP\xb-setup.log" -Pattern 'found|Shutting|in use' | Where-Object { $_.Line -notmatch 'found no app' } | ForEach-Object { Note $_.Line.Substring(26) }
}
function Start-Xplo {
  Start-Process $exe -ArgumentList '--no-browser' -WindowStyle Hidden
  foreach ($i in 1..100) { Start-Sleep -Milliseconds 200; try { $r = Get-Content "$data\running.json" -Raw -ErrorAction Stop | ConvertFrom-Json; if ($r.port) { Note "runs as $($r.pid)"; return } } catch { } }
  throw 'did not start'
}
if (-not (Test-Path $exe)) { Setup 'desktopicon' }
foreach ($n in 1..$Rounds) {
  Note "round $n, $Variant"
  Start-Xplo
  if ($Variant -in 'before', 'stoponly') { Note 'stop'; Note "stop ended: $(Limited $exe '--stop')" }
  if ($Variant -ne 'stoponly') { Setup 'desktopicon,startup'; Setup 'desktopicon' }
}
