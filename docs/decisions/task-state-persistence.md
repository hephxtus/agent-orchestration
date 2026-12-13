# Decision: where task state lives if the orchestrator restarts mid-task

Status: proposed (AGTASK-90). Research only; no code changed.

## Question

If the orchestrator container restarts while a task is in flight (between a wake and the
agent's report, or between a decision and its Notion write), what state must survive, where
should it live, and what does a restart do to duplicate wakes?

## What the code does today (grounding)

- **Notion is the task source of truth.** `src/notion.ts` `openTasks()` queries every task whose
  Status is not Done/Failed/Expired on each tick. The `since` filter is OR-ed with that same
  "not complete" clause, so every open task is re-read on every tick. A restart therefore
  rebuilds the open task list for free; nothing about the task itself is lost.
- **Everything else is local JSON.** `src/state.ts` defines `State` and `StateStore`: one file
  (`STATE_FILE`, default `data/state.json`), loaded whole at start and written whole with
  `writeFileSync` to `state.json.tmp` then `renameSync`. There is no fsync and no journal.
  `MemoryStateStore` is used by tests only.
- **What the local file holds that Notion cannot rebuild.** `woken` (taskId to agent, the
  duplicate-wake guard), `handled` (what was done with an outcome: retry, reroute, status),
  `exclude`, `approvalNotified`, `approvalReminded`, `usedApprovals` (replay protection for
  Joe's Discord approvals), `roots`, `trees` (budget: task count, stages, start time),
  `refinements`, `splits`, `hints`, `a2a` (A2A task ids being polled), `flagged`,
  `unhealthy`, `assessments` (Jev's verdict per report), and `outbox` (notices not yet
  delivered to Joe). Some of these have no Notion equivalent at all.
- **Wake ordering.** `src/orchestrator.ts` `wake()` writes `state.woken[task.id]` and calls
  `store.save()` *before* calling `wakeAgent()`. So a crash after the save cannot cause a
  second wake from the same process state. A crash during the call can leave a task that is
  marked woken but never received the wake, and nothing re-wakes it: `checkUnassignedWork()`
  only flags Claimed/In progress tasks, and `src/loop.ts` returns "waiting for agent" for a
  Queued task whose `woken` flag is set. This is at-most-once delivery.
- **Notion write after wake.** Only after a successful wake does `wake()` write
  `Claimed at` (and Status Claimed, except for schedule-only agents) to Notion. `claimedAt`
  is written nowhere else and is not read by `src/loop.ts`.
- **Where it runs.** `docker-compose.yml`, service `orchestrator`: `restart: unless-stopped`,
  `STATE_FILE: /data/state.json`, volume `orchestrator-data:/data`. So a plain container
  restart already keeps the file. What breaks it is removing the volume (`down -v`, a new
  host, a corrupt file). The `SIGTERM` handler in `src/main.ts` only sets a flag; it does not
  flush or wait for an in-flight tick.
- **Save frequency.** `store.save()` runs at the end of each task's processing
  (`process()`), after each wake, and at the end of each tick. Mid-tick crash loses everything
  since the last save for the tasks in that pass.
- **Node.** `Dockerfile` uses `node:22-alpine`; `package.json` requires Node >=22.19.
  `node:sqlite` is built in on that version (behind an experimental warning), so SQLite needs
  no new native dependency.

## Failure cases to weigh

1. **Process crash or container restart (volume kept).** Covered today. File is complete or
   the previous version is kept (rename is atomic on Linux). Possible loss: the last tick's
   in-memory decisions that were not yet saved; they are recomputed from Notion on the next
   tick.
2. **Volume lost or file corrupt.** `woken`, `handled`, `usedApprovals`, `trees`, `outbox` are
   all gone. Consequences:
   - Every Queued task with an agent is woken again: **duplicate wakes**, one agent run each.
   - Every Failed/Blocked task with no `handled` entry gets a new retry or reroute child:
     **duplicate child tasks**, and the budget counters reset.
   - Every agent report is sent to Jev again: **extra Jev calls** (token cost).
   - Discord approval messages already used can be replayed.
   - Undelivered notices in `outbox` are lost.
3. **Crash during a wake call.** At-most-once: the agent may or may not have the brief, and the
   task can be stuck Queued. Fixing this needs either a Notion-side marker or at-least-once with
   receiver dedupe.

## Options compared

### (a) Notion only, re-read on start

Notion Agent Hub holds all state; the orchestrator rebuilds it on start.

- **Reliability.** Task fields survive any crash, because they are written to Notion. But the
  bookkeeping above has no Notion home. Joe's ground rule ("Notion Agent Hub is the source of
  truth; no other task state except caches", `CLAUDE.md`) favours this, but the code's
  `woken`, `handled`, budgets and `usedApprovals` cannot be expressed as task fields without
  new Agent Hub properties, or as log lines (Agent Log is append-only and was not built for
  reads). Duplicate-wake guard would have to be `claimedAt`/`Status` alone, which has the
  crash window in point 3.
- **Idempotency.** Good for task fields if writes are conditional; poor for wakes unless a
  Notion property is set *before* the wake and checked on start.
- **Setup effort.** Medium-high. New Notion properties (schema change to Joe's Agent Hub),
  new read/write paths, migration of ~15 state maps, and tests against a live database.
- **Cost.** No new hosting. One open-task query per tick (about 1,900 per day at 45 s,
  plus page reads), inside Notion's rate limit but adds up. Lost-state recovery cost is
  unchanged. No LLM cost change.

### (b) SQLite file on the existing volume

Keep the local store, swap the JSON file for a SQLite database in `/data` (the same
`orchestrator-data` volume), written per mutation in a transaction.

- **Reliability.** Each mutation commits on its own, so a crash loses at most the current
  mutation rather than the whole tick. WAL mode with `synchronous=FULL` survives power loss.
  Corruption is much less likely than with whole-file rewrites. Losing the volume still loses
  everything, so it does not fix failure case 2 by itself.
- **Idempotency.** A wake can be a single transaction: insert `woken` and a pending-wake row,
  send, then mark sent. On start, rows left "pending" can be inspected, not blindly resent.
  Duplicate-wake risk on a *lost volume* is unchanged unless paired with the Notion backstop
  below.
- **Setup effort.** Low-medium. Replace `StateStore` (`src/state.ts`) behind the same
  interface: a key/value table holding JSON per map, or one table per map. Use `node:sqlite`
  (no new dependency; Node >=22.19). Add a one-time import of `state.json` on first start.
  No compose change: the volume and `STATE_FILE` path already exist (use a new `STATE_DB`
  variable). Tests can use `:memory:`.
- **Cost.** No hosting cost. No extra container. No Notion change. No LLM change.

### (c) Redis

A Redis service in `docker-compose.yml` holds the same maps.

- **Reliability.** Redis is in-memory by default. With AOF and `appendfsync everysec` it can
  lose up to one second of writes on a crash; with `always` it is as durable as SQLite but
  slower. Losing the Redis volume loses the same state as losing the SQLite file. It also adds
  a failure mode (Redis down means the orchestrator is down or must fail open).
- **Idempotency.** `SET ... NX` makes a wake-once guard easy and atomic. That is a real
  advantage only if several orchestrator instances ran at once, which the design does not
  allow (single writer, one tick queue in `src/orchestrator.ts`).
- **Setup effort.** High relative to the benefit. New compose service and volume, new client
  dependency, new healthcheck, broker allowlist review (`broker/`), new env vars, and a new
  thing for Joe to restart and monitor on Olympus.
- **Cost.** Another container on Joe's PC (small RAM, but a service to keep alive). No API
  cost. No LLM change.

### Baseline: keep the JSON file (status quo)

Covers case 1 today. Costs nothing. It does not cover case 2, and the whole-file rewrite is
the main corruption risk. Keep it as the fallback until (b) lands.

## Recommendation

**Choose (b): SQLite on the existing `orchestrator-data` volume, with a Notion backstop for
wakes. Do not add Redis, and do not move bookkeeping into Notion.**

Reasons:

1. The bookkeeping that matters most (`woken`, `handled`, `usedApprovals`, budgets, `outbox`)
   has no Notion home without schema changes and is not a task field. Notion stays the source
   for task content, as `CLAUDE.md` requires; the local file stays bookkeeping, which the code
   already calls it.
2. The gain over the JSON file is per-mutation durability and no whole-file rewrite, at low
   effort and with no new service, no new hosting, no broker change.
3. Redis adds a service and a failure mode for a single-writer process, with no reliability
   gain over a SQLite file on the same volume.

Suggested order (each a separate PR, after Joe approves the plan):

1. **Now, small.** Copy `state.json` to a dated backup at start, and log when the file is
   missing or fails to parse (it currently silently starts empty, see `StateStore`
   constructor, which is how case 2 would go unnoticed). Add a Notion-derived wake backstop: a
   Queued task whose `claimedAt` is set is not re-woken. This needs one line in `loop.ts`
   and a test; it does not need Notion schema change.
2. **Then (b).** SQLite behind `StateStore`, one-time import, per-mutation commits, with a
   `STATE_DB` variable. Keep the JSON file as a read-only fallback for one release.
3. **Later, if needed.** Mark wakes as pending before the call and reconcile on start, to
   close the at-most-once gap in case 3. This needs either an A2A receiver that dedupes on
   the `messageId` already sent (`wake-${task.id}-${attempts}-${hopCount}`, `src/wake.ts`) or
   accepting that a stuck Queued task is shown to Joe.

## Risks and open questions

- Lost volume is the real risk, and no local option fixes it alone. A scheduled copy of the
  volume (or of the SQLite file) off the PC would close it. That is outside this repo and needs
  Joe's decision.
- `node:sqlite` is still flagged experimental on Node 22; confirm the warning is acceptable
  or pin a native driver.
- I did not measure Notion rate use or token use in production; the per-tick numbers above
  come from the 45 s poll interval in `docker-compose.yml`.
- Not verified by running code: the case 2 consequences are read from the code paths
  (`decide()` in `src/loop.ts`, `wake()` and `process()` in `src/orchestrator.ts`), not from a
  test.
