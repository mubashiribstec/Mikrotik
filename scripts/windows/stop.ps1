# Stop the XploBox started by start.bat. Other Node.js programs are left alone.
param([switch]$Quiet)
. (Join-Path $PSScriptRoot 'common.ps1')
$p = Get-XploProcess
if ($p) {
  # Ask first: XploBox finishes a change it is making on the router and saves its files.
  $info = @(Get-Content $PidFile)
  if ($info.Count -ge 3) {
    try {
      Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 -Method Post -Headers @{ 'x-xplobox-instance' = $info[1] } -Uri "http://127.0.0.1:$($info[2])/api/stop" | Out-Null
      Wait-Process -Id $p.ProcessId -Timeout 12 -ErrorAction SilentlyContinue
    } catch { }
  }
  if (Get-XploProcess) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  if (-not $Quiet) { Write-Host 'XploBox stopped.' }
} elseif (-not $Quiet) {
  Write-Host "XploBox isn't running."
}
Remove-Item $PidFile -ErrorAction SilentlyContinue
