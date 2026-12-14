# Adds random secrets for the agent containers to the repo .env. Add-only: it appends a line
# for each name below that isn't in .env at all, and never deletes, rewrites or changes an
# existing line (a name that is present but empty is reported, not filled). Never prints a
# value. Safe to run more than once; redeploy.ps1 runs it before starting the containers.
#
# Only names on this list are ever added, and only random values (no API keys from other
# services: put those in .env yourself). To add a new generated secret, add its name here and
# to .env.example in a PR.
$ErrorActionPreference = 'Stop'
$repoEnv = Join-Path (Split-Path $PSScriptRoot -Parent) '.env'
$names = 'HERMES_API_SERVER_KEY', 'HERMES_WEBHOOK_SECRET', 'HERMES_A2A_TOKEN', 'PI_A2A_TOKEN', 'PI_WEBHOOK_SECRET', 'ORCHESTRATOR_ROUTE_TOKEN',
  'KIMI_A2A_TOKEN', 'KIMI_PI_TOKEN'

$lines = @()
if (Test-Path -LiteralPath $repoEnv) { $lines = @(Get-Content -LiteralPath $repoEnv) }

function New-Secret {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create(); $rng.GetBytes($bytes); $rng.Dispose()
  -join ($bytes | ForEach-Object { $_.ToString('x2') })
}

$toAdd = @()
foreach ($name in $names) {
  $present = @($lines | Where-Object { $_ -match "^\s*(export\s+)?$name\s*=" })
  if ($present.Count -eq 0) { $toAdd += $name; continue }
  $set = @($present | Where-Object { $_ -match "^\s*(export\s+)?$name\s*=\s*\S" })
  if ($set.Count -gt 0) { Write-Host "$name already set, left alone." }
  else { Write-Host "$name is in .env but empty. Left alone (add-only): fill it in yourself or delete that line and run this again." }
}

if ($toAdd.Count -gt 0) {
  $nl = "`r`n"
  $text = ''
  if (Test-Path -LiteralPath $repoEnv) {
    # Start on a new line if the file doesn't already end with one.
    $bytes = [System.IO.File]::ReadAllBytes($repoEnv)
    if ($bytes.Length -gt 0 -and $bytes[$bytes.Length - 1] -ne 10) { $text = $nl }
  }
  foreach ($name in $toAdd) { $text += "$name=$(New-Secret)$nl" }
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  # Append only: existing bytes in .env are never rewritten.
  [System.IO.File]::AppendAllText($repoEnv, $text, $utf8NoBom)
  Write-Host ("Added to .env: " + ($toAdd -join ', '))
}
