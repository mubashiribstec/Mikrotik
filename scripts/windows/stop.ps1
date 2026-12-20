# Stop the XploBox started by start.bat. Other Node.js programs are left alone.
param([switch]$Quiet)
. (Join-Path $PSScriptRoot 'common.ps1')
$p = Get-XploProcess
if ($p) {
  Stop-Process -Id $p.ProcessId -Force
  if (-not $Quiet) { Write-Host 'XploBox stopped.' }
} elseif (-not $Quiet) {
  Write-Host "XploBox isn't running."
}
Remove-Item $PidFile -ErrorAction SilentlyContinue
