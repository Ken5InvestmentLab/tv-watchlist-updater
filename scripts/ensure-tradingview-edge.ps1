[CmdletBinding()]
param(
  [int]$DebugPort = 9223
)

$ErrorActionPreference = "Stop"
$launcher = Join-Path $PSScriptRoot "start-tradingview-chrome.ps1"

# The launcher verifies a real Playwright attachment and repairs only its own
# profile. A successful /json/version response alone is insufficient.
& $launcher -DebugPort $DebugPort

Write-Output "TradingView Edge is ready for the scheduled updater."
