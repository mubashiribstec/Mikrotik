# Remove XploBox shortcuts, autostart and (optionally) settings. Your MikroTik is not changed.
. (Join-Path $PSScriptRoot 'common.ps1')
& (Join-Path $PSScriptRoot 'stop.ps1') -Quiet
foreach ($dir in @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Startup'))) {
  Remove-Item (Join-Path $dir 'XploBox.lnk') -ErrorAction SilentlyContinue
}
try { Remove-NetFirewallRule -DisplayName 'XploBox' -ErrorAction Stop; Write-Ok 'Removed the firewall rule' } catch {}
if (Test-Path $ConfigDir) {
  $a = Read-Host "Also delete your settings in $ConfigDir (alerts, AI key, known routers, saved copies of router settings)? [y/N]"
  if ($a -match '^[yY]') { Remove-Item $ConfigDir -Recurse -Force; Write-Ok "Deleted $ConfigDir" } else { Remove-Item $Record -ErrorAction SilentlyContinue; Write-Host "Kept $ConfigDir" }
}
Remove-Item (Join-Path $AppDir 'node_modules'), (Join-Path $AppDir 'dist') -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "Done. You can now delete the folder $AppDir"
