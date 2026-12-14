# Current state (2026-12-12)

## In this repo

**Orchestrator core (src/), built 2026-12-12, tested against a fake Notion only:**

- `notion.ts`: Agent Hub client (data sources API). Reads Agents and open Tasks; the
  orchestrator only writes Status, Agent, Hop count, Attempts, Claimed at, child tasks and
  Agent Log entries (its own entries are pre-ticked Handled).
- `classify.ts` + `decide.ts`: **Jev routing** (TypeSafe `typesafe/jev-1.14` via
  OpenRouter's alpha Decisions API, ~200-500 ms per call). Rule filters in `router.ts` run
  first (personal data vs `Data allowed`, wakeable, not already tried), then one Jev call
  answers agent (choice over eligible agents only), work kind, difficulty, brief clarity,
  split, risky. Personal-data tasks go to ZDR endpoints only.
  - risky (or unanswered) → `Needs my approval` + Discord ping; not re-flagged once Joe unticks.
  - **Clear owner required:** Jev's agent question asks for ONE agent that owns the whole task.
    The pick must reach `JEV_MIN_CONFIDENCE` (0.75) AND lead the runner-up by `JEV_MIN_MARGIN`
    (0.25), for sub-tasks too (no more "best fit" below the bar). Otherwise top-level tasks go
    back to Hermes as a breakdown request (split into parts that each clearly belong to one agent,
    or rewrite), sub-tasks as a rewrite. When two agents tie on a clear single-job task, Joe is told
    once per pair ("Routing overlap", Agent Log "Suggested change") to sharpen their Agents rows.
    `src/route-check.ts <numbers>` shows what Jev would decide now, read-only.
  - split, unclear brief, or no clear owner (above) → back to Hermes
    (`refine.ts`, synchronous A2A) to rewrite, split into sub-tasks, or ask Joe a question.
    After `MAX_REFINEMENTS` (3) rounds across the chain → Joe. Split parents settle when all
    sub-tasks finish.
  - Done or Needs input (set-status, a child settling its parent, a split parent settling) →
    Discord message plus a one-way A2A notice to Hermes (`notice.ts`, no reply expected; Hermes
    follows the "Task notices" rule in SOUL.md). Best effort: a failed notice is logged only.
  - Jev API error / no OpenRouter key → the old keyword scorer in `router.ts` picks.
  - Work kind + difficulty go to agents in the wake metadata (`routing`), with an optional
    per-agent `models` map in `agents.config.json` choosing the model tier.
- **Wakes:** each task is woken once. The wake is recorded before it's sent, a timeout counts
  as "running", and woken tasks go to Status Claimed (schedule-only agents stay Queued so
  their queue view still shows them). A2A wakes are non-blocking; the orchestrator polls
  GetTask each tick and writes Result/Outcome back for agents without Notion access (pi).
- **Scope:** Agents DB "Not for" is shown to Jev ("never pick it for these") and penalised
  in the fallback scorer. A Result starting "OUT OF SCOPE:" (or A2A TASK_STATE_REJECTED,
  mapped to Outcome Blocked) reroutes to a different agent within the hop limit, never a
  retry on the same one.
- **Instant routing:** `POST http://orchestrator:8660/route {"taskId"}` with `Authorization: Bearer $ORCHESTRATOR_ROUTE_TOKEN` (compose network only) acts on a task at once. It runs the same step as a poll, one at a time with polls, so a task is never routed twice. Polling every 45s stays as the backup. Off until the token is in .env.
- **Splits are two levels deep:** a top-level task may be split and each piece split once more
  (`splitDepth` in state; retries, reroutes and stages inherit it). Deeper pieces are rewritten
  instead. `MAX_TREE_TASKS` bounds the total.
- **Routing facts for Jev:** deadline, urgent (name says URGENT or deadline within 24h) and
  blocks_other_tasks (a split piece: its parent waits for it). The Dot/Duet rows depend on them.
  Margin and threshold both use Jev's probabilities.
- **Restarts:** the orchestrator is the only caller of the Docker broker (broker/docker-compose.orchestrator.yml puts it on broker-internal; Hermes and pi can't reach it). It checks agent container health every 5 min and on failed wakes. A task named "Restart <service>" or "Restart the containers" is handled by code: held with Needs my approval, and only after Joe unticks it are containers restarted one by one (orchestrator last, reporting first). Per Joe, BROKER_TOKEN alone authorises restarts (broker/docker-compose.broker.restart.yml, RESTART_AUTH=bearer).
- **Backstop:** a task Claimed / In progress with an agent the orchestrator never woke is
  flagged once to Joe (Agent Log Error + Discord); the orchestrator doesn't touch it.
  Checked live 2026-12-12: code task → pi, research → ChatGPT Dot, summary → Claude Duet,
  "deploy to prod and email customers" → held for approval.
- `wake.ts`: adapters `schedule` (no-op), `webhook`, `a2a` (v1.0 JSON-RPC SendMessage),
  and `claude-fire`. Headless Claude (`claude -p`) runs inside the pi worker, not in the
  orchestrator, so the orchestrator image has no Claude CLI or Claude token. (A
  `claude-cli` adapter remains in code, unused.)
- **Multi-stage loop (PR pending):** a task keeps being handed on until it is really done.
  - Jev reads every agent report (`assess.ts`, same Decisions API as routing, ZDR for personal
    data) and picks the status: done, partial, needs input, blocked or failed. The agent's
    Outcome is a claim Jev checks. With several success criteria, Jev checks each, and the
    unmet ones become the next stage's brief. Partial → a "<name> (stage N)" child task.
    An agent's own Needs input always goes to Joe (it may be an approval), and "OUT OF SCOPE:"
    always reroutes. Below `JEV_MIN_CONFIDENCE`, or if Jev errors, the agent's Outcome stands.
    `ASSESS_RESULTS=false` turns it off.
  - An agent can also report a Result starting `PARTIAL:` with a `NEXT:` line (Outcome Done):
    the rest becomes the next stage. Wake prompts and pi's AGENTS.md tell agents how.
  - Safeguards, per request (the whole tree: retries, reroutes, split sub-tasks and stages):
    `MAX_TREE_TASKS` (12) follow-up tasks, `MAX_STAGES` (5) stages, `TREE_HOURS` (24) from when
    the orchestrator first handled it, and 2 rounds in a row with no progress (same result, or
    the verifier says no closer). Any of these → Needs input to Joe with what's left. Each
    stage gets a fresh hop count; the tree caps bound the total. Splits that would pass the
    cap go to Joe. Settling now walks up the whole chain of parents.
- `loop.ts`: pure decision function. Done/Needs input go to Joe; Failed retries then
  reroutes; Blocked reroutes; retries and reroutes are child tasks; hop limit and
  deadlines escalate/expire; `Needs my approval` blocks any wake.
- `orchestrator.ts` + `main.ts`: polling loop (45 s), local state in `data/state.json`,
  `--once` and `--dry-run` flags. Notifications go to a Discord webhook if set.
- Which agents can be woken how: `agents.config.json` (see `agents.config.example.json`).
- Runs as the `orchestrator` service in `docker-compose.yml`. Wakes Hermes
  (`http://hermes:9900/`, HERMES_A2A_TOKEN) and pi (`http://pi:8650/`, PI_A2A_TOKEN) over A2A.

**Needed before it runs live:** `NOTION_TOKEN` (a Notion internal integration with access
to Agent Hub), optionally `DISCORD_WEBHOOK_URL`, and wake entries for Hermes / pi.

**Hermes in Docker (`hermes/`, `hermes` service), running and tested 2026-12-12:**

- Image `nousresearch/hermes-agent`, model `anthropic/claude-haiku-5.5` via OpenRouter.
  `hermes/config.yaml` and `hermes/SOUL.md` (its orchestrator role and Joe's rules) are
  copied into the `hermes-data` volume by `hermes-seed` on every `up`; edit them in the repo.
- No web access on any surface (Joe's rule, 2026-12-15): no web, terminal, code execution or
  delegation tools. It answers questions about the setup and creates tasks from Agent Hub only;
  anything needing the web or real reasoning goes to Kimi via a task.
- On the compose network: API `http://hermes:8642` (Bearer `HERMES_API_SERVER_KEY`),
  webhooks `:8644` (HMAC `HERMES_WEBHOOK_SECRET`), A2A `:9900` (peer "orchestrator",
  Bearer `HERMES_A2A_TOKEN`). Host ports bound to 127.0.0.1 only.
- Notion MCP (`@notionhq/notion-mcp-server`, `NOTION_TOKEN`) and the Discord gateway
  (`DISCORD_BOT_TOKEN`, `DISCORD_ALLOWED_USERS`, `DISCORD_HOME_CHANNEL`) are configured but
  wait on Joe's tokens. No Claude Code in Hermes by Joe's decision.
- Delegates to pi via its `a2a_call` tool (peer `pi` in config.yaml). Tested.

**Kimi (`kimi/`, `reasoner` service, agent "Kimi"), PR pending (replaces the second "Hermes Reasoning" container):**

- A ~250-line Node 24 service: each request is one OpenRouter call to `moonshotai/kimi-k3.1-pro`
  with OpenRouter's `openrouter:web_search` server tool (Exa, about $0.007 a search). No Notion,
  no files, no shell. Reasoning effort follows Jev's difficulty (low; hard = medium; expert = high).
  Logs caller, tokens, searches and cost per call.
- `http://reasoner:8670/` A2A for the orchestrator (`KIMI_A2A_TOKEN`); `/ask {"question"}` for
  quick questions from the refiner (same token) and pi's `ask-kimi` command (`KIMI_PI_TOKEN`,
  hidden from headless Claude Code). Both tokens are generated by redeploy.
- Agents row: rename "Hermes Reasoning" to "Kimi" after deploy; agents.config.json maps both names
  to the service until then. Role: questions a quick assistant can't answer, fact checks with
  sources, planning, short technical answers. Not code, not long research.
- The old `hermes-reasoning-data` volume is left on disk; redeploy removes the old container.

**Refiner (orchestrator), PR pending:** a direct OpenRouter call (`REFINER_MODEL`, default Kimi,
`REFINER_EFFORT` / `REFINER_SPLIT_EFFORT` low), not an agent wake. Lean system prompt with a rewrite
mode and a split mode, the live Agents list by description only (no names), Jev's scores (top pick,
runner-up, split, brief_ok) and a 60-word criteria cap that keeps each task's own limits. Read-only
tools run by the orchestrator: `read_agent_hub` and `ask_kimi`, at most 3 calls. One split level
(`MAX_SPLIT_DEPTH` = 1), enforced in code: a piece is never split again. Measured on real tasks:
about 1k input tokens and $0.004 to $0.009 per refine, against about 28k tokens through the old
Hermes agent.

**pi worker (`pi/`, `pi` service), running and tested 2026-12-12:**

- `@earendil-works/pi-coding-agent` 1.10.0 on Node 24, model OpenRouter
  `anthropic/claude-haiku-5.5`, plus the Claude Code CLI using `CLAUDE_CODE_OAUTH_TOKEN`
  (pi's `AGENTS.md` tells it when to hand work to `claude -p`). Tested.
- `pi/adapter/server.ts`: `http://pi:8650`, A2A JSON-RPC `SendMessage` at `/` and
  `POST /webhook {"task"}` (Bearer `PI_A2A_TOKEN`, or HMAC `PI_WEBHOOK_SECRET`). One run at
  a time; `NEEDS INPUT:` replies map to input-required.
- Generate the shared secrets with `scripts/new-agent-secrets.ps1` (never prints them). It is add-only
  (appends missing names, never changes an existing line) and `scripts/redeploy.ps1` runs it first,
  so a new agent token such as `KIMI_A2A_TOKEN` is created on the next redeploy.
- Works in Joe's repos: `C:\Users\Joe\code` is mounted at `/code`, his `.gitconfig`
  read-only. Every task gets a worktree at `/workspace/worktrees/<repo>/<topic>` on branch
  `pi/<topic>`; pi pushes that branch and opens a PR with `GH_TOKEN` (Joe adds it), never
  touches main, and removes worktrees whose PR is merged or closed. Claude Code inside pi
  can't read `.env` files, push or open/merge PRs (`pi/claude-managed-settings.json`).
  Note: Windows `git worktree list` shows pi's worktrees as prunable (container paths);
  don't run `git worktree prune` on Windows while pi has work open.
  pi has `NOTION_TOKEN` and a `notion-task` command (`pi/adapter/notion-task.ts`) with the
  same Agent Hub access as other agents: read anything; write Result/Outcome on its own tasks,
  Agent Log entries, Queued hand-off tasks (Agent empty) and its own Agents row. Never Status.
  The `claude` wrapper in pi strips NOTION_TOKEN, GH_TOKEN, OPENROUTER_API_KEY and the pi
  secrets before starting headless Claude, which is also denied `notion-task`.
- **After editing hermes/SOUL.md:** `docker compose up -d hermes-seed`, then
  `docker exec agent-hermes /opt/hermes/.venv/bin/hermes sessions refresh-prompts`. Hermes
  stores each session's system prompt, so an ongoing Discord chat keeps the old SOUL until
  refreshed (a restart alone doesn't do it).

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
