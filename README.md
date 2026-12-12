# agent-orchestration

Orchestrator for Joe's agents. Notion **Agent Hub** is the source of truth; this service
takes requests, routes them to an agent, wakes it, watches for its result, and loops
until the task is done or needs Joe.

## Existing setup (from Notion Agent Hub, 2026-12-12)

- **Tasks** DB: orchestrator owns `Status` (Queued, Claimed, In progress, Needs input,
  Blocked, Done, Failed, Expired); agents write `Result` + `Outcome`. Also `Hop count`,
  `Attempts`, `Success criteria`, `Parent task` / `Sub-tasks`, `Needs my approval`.
- **Agents** DB: `Wake method` (Webhook, A2A, MCP Events (Cloudflare Worker),
  Claude Code /fire API, Schedule only), `Wakes instantly`, `Typical response`,
  `Data allowed`, `Good at`, `Can reach`.
- **Agent Log** DB with an "Orchestrator inbox" view (onboarding requests, suggested
  changes, questions, errors). **Decisions & Facts**, **About me**, **Projects**.
- Agents today: Claude Duet, Meta Muse, ChatGPT Dot (schedule only); My pi agent,
  Hermes, OpenClaw (webhook / A2A); Claude Code cloud task (/fire API).
- Joe talks to the orchestrator over Discord. "Jev" picks the agent.

## Docs

- [CLAUDE.md](CLAUDE.md): rules for coding agents in this repo
- [docs/STATE.md](docs/STATE.md): current state
- [docs/PLAN.md](docs/PLAN.md): plan and milestones

## Run

Node on Olympus is too old for local installs, so everything runs in Docker:

```powershell
# tests
docker run --rm -v "${PWD}:/app" -v ao_node_modules:/app/node_modules -w /app node:22-alpine sh -c "npm ci && npx tsc --noEmit && npx vitest run"
# one dry pass against Notion (reads only)
docker build -t agent-orchestrator:dev .
docker run --rm --env-file .env agent-orchestrator:dev npx tsx src/main.ts --once --dry-run
# run for real
docker compose up -d orchestrator
```

Secrets live in `.env` (never committed).
