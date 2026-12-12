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

Secrets live in `.env` (never committed).
