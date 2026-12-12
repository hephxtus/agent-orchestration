# Adds random secrets for the Hermes and pi containers to the repo .env, only for names that are
# missing or empty. Never prints a value. Safe to run more than once.
$ErrorActionPreference = 'Stop'
$repoEnv = Join-Path (Split-Path $PSScriptRoot -Parent) '.env'
$names = 'HERMES_API_SERVER_KEY', 'HERMES_WEBHOOK_SECRET', 'HERMES_A2A_TOKEN', 'PI_A2A_TOKEN', 'PI_WEBHOOK_SECRET', 'ORCHESTRATOR_ROUTE_TOKEN'

$lines = @()
if (Test-Path $repoEnv) { $lines = @(Get-Content -LiteralPath $repoEnv) }

function New-Secret {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create(); $rng.GetBytes($bytes); $rng.Dispose()
  -join ($bytes | ForEach-Object { $_.ToString('x2') })
}

$added = @()
foreach ($name in $names) {
  $existing = $lines | Where-Object { $_ -match "^\s*$name\s*=\s*\S" }
  if ($existing) { Write-Host "$name already set, left alone."; continue }
  $lines = @($lines | Where-Object { $_ -notmatch "^\s*$name\s*=" })
  $lines += "$name=$(New-Secret)"
  $added += $name
}

if ($added.Count -gt 0) {
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllLines($repoEnv, [string[]]$lines, $utf8NoBom)
  Write-Host ("Added to .env: " + ($added -join ', '))
}
