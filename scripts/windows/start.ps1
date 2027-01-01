# Start XploBox in the background and open it in the browser.
param([switch]$NoBrowser, [switch]$Foreground)
. (Join-Path $PSScriptRoot 'common.ps1')
$s = Read-XploSettings
foreach ($k in $s.Keys) { Set-Item -Path "Env:$k" -Value $s[$k] }
$url = "$(if ($s.XPLOBOX_TLS_CERT) { 'https' } else { 'http' })://localhost:$($s.PORT)"

if (Get-XploProcess) {
  Write-Host "XploBox is already running: $url"
} else {
  if ((Get-NodeVersion) -lt $NodeMin) { throw "Node.js $NodeMin or newer is missing. Run install.bat first." }
  if (Test-XploHealth $s.PORT) {   # another copy of it, started in another way
    Write-Host "XploBox is already running: $url"
    if (-not $NoBrowser) { Start-Process $url }
    return
  }
  if (-not (Test-Path (Join-Path $AppDir 'node_modules'))) { throw "XploBox isn't installed yet. Run install.bat first." }
  New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null
  $server = Join-Path $AppDir 'server-enhanced.js'
  if ($Foreground) { Push-Location $AppDir; try { & node $server } finally { Pop-Location }; return }
  # stop.ps1 shows this to the running copy, which then finishes its work before it ends.
  $env:XPLOBOX_INSTANCE = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
  $p = Start-Process -FilePath (Get-Command node).Source -ArgumentList "`"$server`"" -WorkingDirectory $AppDir `
         -WindowStyle Hidden -RedirectStandardOutput $LogFile -RedirectStandardError "$LogFile.err" -PassThru
  Set-Content -Path $PidFile -Value $p.Id, $env:XPLOBOX_INSTANCE, $s.PORT -Encoding ASCII
  $ok = $false
  for ($i = 0; $i -lt 30; $i++) {
    if (Test-XploHealth $s.PORT) { $ok = $true; break }
    if ($p.HasExited) { break }
    Start-Sleep -Milliseconds 500
  }
  if (-not $ok) {
    Remove-Item $PidFile -ErrorAction SilentlyContinue
    Write-Warn "XploBox didn't start. Details:"
    Get-Content "$LogFile.err", $LogFile -Tail 20 -ErrorAction SilentlyContinue
    exit 1
  }
  Write-Host "XploBox is running: $url"
}
if (-not $NoBrowser) { Start-Process $url }
