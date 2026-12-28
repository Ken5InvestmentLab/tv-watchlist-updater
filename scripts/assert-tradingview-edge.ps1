$ErrorActionPreference = "Stop"
$profile = Join-Path $env:LOCALAPPDATA "TVWatchlistUpdater\EdgeUserData"
$listeners = @(Get-NetTCPConnection -State Listen -LocalPort 9223)
if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne "127.0.0.1") {
  throw "Expected the dedicated Edge loopback listener."
}
$edge = Get-CimInstance Win32_Process -Filter "ProcessId=$($listeners[0].OwningProcess)"
$escaped = [regex]::Escape($profile)
if ($edge.Name -ine "msedge.exe" -or
    $edge.CommandLine -notmatch ('(?:^|\s)--user-data-dir=(?:"' + $escaped + '"|' + $escaped + ')(?=\s|$)') -or
    $edge.CommandLine -notmatch '(?:^|\s)--remote-debugging-port=9223(?=\s|$)') {
  throw "Port 9223 does not belong to the dedicated TradingView Edge profile."
}
