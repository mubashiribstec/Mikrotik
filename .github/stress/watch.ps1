# TEMPORARY. Runs beside the test and reports, as a check of this commit, which programs and services end.
param($Token, $Repo, $Sha, $Name)
$h = @{ Authorization = "Bearer $((Get-Content $Token -Raw).Trim())"; Accept = 'application/vnd.github+json' }
$api = "https://api.github.com/repos/$Repo/check-runs"
$log = [Collections.Generic.List[string]]::new(); $old = @{}; $svc = @{}; $first = $true; $sent = [DateTime]::MinValue; $id = 0
$end = (Get-Date).AddMinutes(11)
while ((Get-Date) -lt $end) {
  $t = (Get-Date).ToString('HH:mm:ss.f'); $now = @{}
  foreach ($p in Get-Process) { $now["$($p.Id) $($p.ProcessName)"] = 1 }
  if (-not $first) {
    foreach ($k in $now.Keys) { if (-not $old.ContainsKey($k)) { $log.Add("$t + $k") } }
    foreach ($k in $old.Keys) { if (-not $now.ContainsKey($k)) { $log.Add("$t - $k") } }
  }
  $old = $now
  foreach ($s in Get-Service -ErrorAction SilentlyContinue) { if ($svc.ContainsKey($s.Name) -and $svc[$s.Name] -ne "$($s.Status)") { $log.Add("$t service $($s.Name): $($svc[$s.Name]) -> $($s.Status)") }; $svc[$s.Name] = "$($s.Status)" }
  $first = $false
  while ($log.Count -gt 260) { $log.RemoveAt(0) }
  if (((Get-Date) - $sent).TotalSeconds -gt 14) {
    $sent = Get-Date
    try {
      $setup = (Get-Content "$env:TEMP\xb-setup.log" -Tail 25 -ErrorAction SilentlyContinue) -join "`n"
      $ev = (Get-WinEvent -FilterHashtable @{ LogName = 'System'; StartTime = (Get-Date).AddSeconds(-60) } -MaxEvents 12 -ErrorAction SilentlyContinue | ForEach-Object { "$($_.TimeCreated.ToString('HH:mm:ss')) $($_.ProviderName) $($_.Id): $(($_.Message -split "`n")[0])" }) -join "`n"
      $prog = (Get-Content "$env:TEMP\xb-progress.log" -Tail 8 -ErrorAction SilentlyContinue) -join "`n"
      $runner = (Get-Process | Where-Object { $_.ProcessName -match 'Runner|hosted-compute|provisioner' } | ForEach-Object { "$($_.Id) $($_.ProcessName)" }) -join ', '
      $body = @{ name = $Name; head_sha = $Sha; status = 'in_progress'; output = @{ title = "$t"; summary = "runner: $runner"; text = "PROGRESS`n$prog`nEVENTS`n$ev`nSETUP`n$setup`nPROCESSES`n$($log -join "`n")" } } | ConvertTo-Json -Depth 5
      if ($id) { $null = Invoke-RestMethod -Method Patch "$api/$id" -Headers $h -Body $body -TimeoutSec 10 } else { $id = (Invoke-RestMethod -Method Post $api -Headers $h -Body $body -TimeoutSec 10).id }
    } catch { $log.Add("$t report failed: $($_.Exception.Message)") }
  }
  if (Test-Path "$env:TEMP\xb-done") { try { $null = Invoke-RestMethod -Method Patch "$api/$id" -Headers $h -Body (@{ status = 'completed'; conclusion = 'neutral' } | ConvertTo-Json) } catch { }; break }
  Start-Sleep -Milliseconds 200
}
