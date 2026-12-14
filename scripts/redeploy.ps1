# Redeploy the agent stack on Olympus from the latest main.
#
# Run from anywhere after merging a PR (e.g. one pi opened to change Hermes or pi):
#   powershell -ExecutionPolicy Bypass -File C:\Users\Joe\code\agent-orchestration\scripts\redeploy.ps1
#
# It fast-forwards this checkout to origin/main (refusing if you have local changes or local
# commits), adds any missing generated secrets to .env (add-only, values never printed),
# rebuilds pi, Kimi and the orchestrator, reseeds Hermes's read-only config and SOUL,
# restarts it, and asks Hermes to rebuild every session's stored system prompt.
# Nothing is exposed outside Olympus. It never prints .env values.

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

Write-Host "Fetching origin/main..."
git fetch origin main
if ($LASTEXITCODE -ne 0) { throw "git fetch failed" }

$branch = (git rev-parse --abbrev-ref HEAD).Trim()
if ($branch -ne 'main') { throw "This checkout is on '$branch', not main. Switch to main first." }
$dirty = git status --porcelain --untracked-files=no
if ($dirty) { throw "This checkout has uncommitted changes to tracked files. Commit or stash them first:`n$dirty" }

$before = (git rev-parse HEAD).Trim()
git merge --ff-only origin/main
if ($LASTEXITCODE -ne 0) { throw "main has local commits that aren't on origin/main; push or reconcile them first." }
$after = (git rev-parse HEAD).Trim()
if ($before -eq $after) { Write-Host "Already at origin/main ($($after.Substring(0,7))); redeploying anyway." }
else { Write-Host "Updated $($before.Substring(0,7)) -> $($after.Substring(0,7)):"; git log --oneline "$before..$after" }

# Add any missing generated secrets (e.g. a new agent's A2A token) before compose reads .env.
# Add-only: existing .env lines are never changed. See new-agent-secrets.ps1.
Write-Host "Checking generated secrets in .env..."
& (Join-Path $PSScriptRoot 'new-agent-secrets.ps1')

Write-Host "Rebuilding and restarting containers..."
docker compose up -d --build pi
if ($LASTEXITCODE -ne 0) { throw "docker compose up (pi) failed" }
# The orchestrator joins the broker network (broker/docker-compose.orchestrator.yml) when the
# broker stack is up; without the override it would drop off that network.
$orchFiles = @('-f', 'docker-compose.yml')
docker network inspect agent-broker_broker-internal *> $null
if ($LASTEXITCODE -eq 0) { $orchFiles += @('-f', 'broker/docker-compose.orchestrator.yml'); Write-Host "Broker network found: orchestrator joins it." }
docker compose @orchFiles up -d --build orchestrator
if ($LASTEXITCODE -ne 0) { throw "docker compose up (orchestrator) failed" }
docker compose up -d --force-recreate hermes-seed
if ($LASTEXITCODE -ne 0) { throw "hermes-seed failed" }
docker compose up -d hermes
docker restart agent-hermes | Out-Null
# Kimi: the lightweight reasoning agent (replaced the second "Hermes Reasoning" container).
docker compose up -d --build reasoner
if ($LASTEXITCODE -ne 0) { throw "docker compose up (reasoner) failed" }
# The old reasoning Hermes is no longer in docker-compose.yml: stop and remove its container if
# it is still there. Its data volume (agent-orchestration_hermes-reasoning-data) is kept.
docker container inspect agent-hermes-reasoning *> $null
if ($LASTEXITCODE -eq 0) { docker rm -f agent-hermes-reasoning | Out-Null; Write-Host "Removed the old agent-hermes-reasoning container (volume kept)." }

Write-Host "Waiting for Hermes..."
$ok = $false
for ($i = 0; $i -lt 60; $i++) {
  try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 http://127.0.0.1:8642/health | Out-Null; $ok = $true; break } catch { Start-Sleep -Seconds 2 }
}
if (-not $ok) { throw "Hermes didn't come back healthy; check 'docker logs agent-hermes'." }
docker exec agent-hermes /opt/hermes/.venv/bin/hermes sessions refresh-prompts | Out-Null

docker compose ps --format "table {{.Name}}\t{{.Status}}"
Write-Host "Redeployed $((git rev-parse --short HEAD).Trim())."
