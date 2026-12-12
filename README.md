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

## Proposed v1 (not built yet)

1. **Core loop** (Node 22 + TypeScript, runs on Olympus): poll Notion Tasks for changed
   rows; react to new `Outcome` values.
2. **Router**: hard filters from the Agents DB (data allowed, can reach), then rank by
   good-at + latency; LLM fallback when unclear. Hop limit escalates to Joe.
3. **Wake adapters**: one per wake method (webhook, A2A, /fire API, schedule-only = no-op).
4. **Feedback loop**: check Result against Success criteria, then set Status, route the
   next hop, retry (Attempts), or report to Joe.
5. **Events**: start with polling; later a Cloudflare Worker for Notion webhooks so wakes
   are instant.

Secrets live in `.env` (never committed).
