# Current state (2026-12-12)

## In this repo

Nothing runs yet: docs only (README, CLAUDE.md, this file, PLAN.md).

## In Notion: Agent Hub

Page: https://app.notion.com/p/434f1b97e24b815eb260f653752054c0

| Database | Data source | Purpose |
|---|---|---|
| Agents | `collection://434f1b97-e24b-81f0-a705-000b5ea63fff` | Who can do what, how each is woken |
| Tasks | `collection://434f1b97-e24b-81a6-924c-000b9b05c694` | Task board; orchestrator owns Status |
| Agent Log | `collection://434f1b97-e24b-814c-9a7e-000b3dd735dc` | Findings, errors, onboarding requests, suggested changes ("Orchestrator inbox" view) |
| Decisions & Facts | `collection://434f1b97-e24b-81a4-917c-000bf055178b` | Shared context curated by the orchestrator |
| Projects | `collection://434f1b97-e24b-81ac-b001-000bd0c843ab` | Grouping for tasks |

**Tasks fields:** Name, Agent, Status (Queued, Claimed, In progress, Needs input, Blocked,
Done, Failed, Expired), Outcome (Done, Needs input, Blocked, Failed), Result, Success
criteria, Hop count, Attempts, Claimed at, Deadline, Needs my approval, Parent task,
Sub-tasks, Project, Task ID.

**Agents fields:** Wake method, Wakes instantly, Typical response, Data allowed, Good at,
Can reach, Notes.

### Agents today

| Agent | Wake method | Instant | Response | Data allowed |
|---|---|---|---|---|
| My pi agent | Webhook (self-hosted, OpenRouter) | Yes | Seconds | not set |
| Hermes | Webhook / A2A | Yes | Seconds | not set |
| OpenClaw | Webhook / A2A | Yes | Seconds | not set |
| Claude Code (cloud task) | /fire API (30 wakes/hour/task) | Yes | Minutes | not set |
| Claude Duet | Schedule (~8am, 2pm, 8pm NZT) | No | Hours | Anything |
| Meta Muse | Schedule (every 30 min) | No | Minutes | No personal data |
| ChatGPT Dot | Schedule (every 30 min) | No | Minutes | No personal data |

The three schedule-only agents are onboarded and have completed loop tests. The webhook
agents and the Claude Code cloud task have rows but no `Good at` / `Can reach` yet.

### How a task moves today (as designed)

1. Joe asks the orchestrator on Discord.
2. Jev picks the agent.
3. Orchestrator creates the task (Status: Queued) and wakes the agent.
4. Agent writes Result + Outcome.
5. Notion tells the orchestrator, which routes on, or back to Joe.

So far the orchestrator role has been played by hand / by a chat agent; there's no
running service, no automatic routing and no automatic wake-ups. That's what this repo adds.

## Open questions

- What is "Jev" (model, bot, person), and should the router here replace it or call it?
- Does a Discord bot already exist?
- Endpoints and auth for the webhook / A2A agents.
