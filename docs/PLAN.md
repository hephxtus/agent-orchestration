# Plan

Goal: a running orchestrator that takes Joe's requests, routes them to agents, wakes them,
and closes the feedback loop automatically, with Notion Agent Hub as the source of truth.

## Architecture

```
Discord (Joe) ──► Intake ──► Notion Tasks (Queued)
                               │
                 Router ◄──────┘  (Agents DB: data allowed, can reach, good at, latency)
                   │
                   ▼
             Wake adapters ──► agent (webhook / A2A / Claude Code /fire / schedule)
                                   │
                                   ▼ writes Result + Outcome
Event source (poll, later webhooks) ──► Feedback loop
                   ├─ Done + meets Success criteria → Status Done, tell Joe
                   ├─ Needs input / approval        → ask Joe on Discord
                   ├─ Failed / Blocked               → retry (Attempts) or reroute (Hop count)
                   └─ hop limit reached              → stop, ask Joe
```

## Milestones

1. **Skeleton**: TypeScript project, config loading, Notion client, typed models for
   Tasks and Agents, `.env.example`.
2. **Orchestrator loop**: poll Tasks every 30-60 s for rows whose `Last edited` changed;
   detect new Outcome values; owns all Status transitions; idempotent (safe to re-run).
3. **Router**: hard filters (Data allowed vs task sensitivity, Can reach vs needs), then
   rank by Good at match and Typical response / Wakes instantly. LLM tiebreak only when
   unclear. Writes its reasoning into the task page.
4. **Wake adapters**: Webhook, A2A, Claude Code /fire API, Schedule only (no-op: the agent
   polls its queue view). Each adapter records the wake in Agent Log.
5. **Feedback loop**: evaluate Result against Success criteria; retries with backoff;
   hop count limit; expiry by Deadline / Claimed at.
6. **Discord intake + notifications**: bot that turns Joe's messages into tasks and sends
   him results, questions and approval requests.
7. **Instant events**: Cloudflare Worker that receives Notion webhooks and forwards to
   the orchestrator, replacing polling.
8. **Run as a service** on Olympus (auto-start, logs, health check).

## Not doing in v1

- Agents talking to each other directly (everything goes through Agent Hub).
- Any external or irreversible action by the orchestrator itself.
