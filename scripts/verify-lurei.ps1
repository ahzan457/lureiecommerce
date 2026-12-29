# Lurei deployment verification wrapper.
# URL construction/encoding lives in verify-lurei.js so PowerShell never
# splits or wraps Apps Script query strings containing "&".
$ErrorActionPreference = "Stop"

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Error "Node.js was not found on PATH. Install Node 18+ and re-run."
  exit 1
}

$script = Join-Path $PSScriptRoot "verify-lurei.js"
& node $script @args
exit $LASTEXITCODE
