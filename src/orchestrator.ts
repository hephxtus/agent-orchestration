import type { Agent, Task, TaskStatus } from "./types.ts";
import type { AgentHub } from "./notion.ts";
import type { Config } from "./config.ts";
import type { Notifier } from "./notify.ts";
import type { StateStore } from "./state.ts";
import { decide, type Action } from "./loop.ts";
import { classify, routingSignals } from "./classify.ts";
import type { DecideClient } from "./decide.ts";
import type { Refiner } from "./refine.ts";
import type { Assessor } from "./assess.ts";
import type { TreeState } from "./state.ts";
import { createHash } from "node:crypto";
import { isNoticeStatus, type Noticer, type NoticeStatus } from "./notice.ts";
import { type BrokerClient, serviceForUrl, isHealthy, describe as describeContainer, findApprovalToken, restartTargets, makeApprovalToken } from "./broker.ts";
import { checkApprovalMessage, type Decision, type DiscordMessage, type DiscordRef, type FetchDiscordMessage, type ListDiscordMessages } from "./approve.ts";
import { wakeAgent, pollA2ATask, type WakeDeps } from "./wake.ts";

export type Hub = Pick<AgentHub, "agents" | "openTasks" | "getTask" | "updateTask" | "writeResult" | "createChildTask" | "log"> &
  Partial<Pick<AgentHub, "pageText" | "findTaskByNumber">>;

export interface Deps {
  hub: Hub;
  config: Config;
  notifier: Notifier;
  store: StateStore;
  wake: WakeDeps;
  /** Jev Decisions client; null = keyword scorer only. */
  jev: DecideClient | null;
  /** The refiner (a direct model call), asked to rewrite or split tasks Jev can't route. null = ask Joe instead. */
  refiner: Refiner | null;
  /** Jev, reading each agent report to pick the status. null = trust the agent's Outcome. */
  assessor?: Assessor | null;
  /** Hermes, told (no reply needed) when a task reaches Done or Needs input. null = no notice. */
  notice?: Noticer | null;
  now?: () => Date;
  /** Delay between health re-checks after a restart (tests use 0). */
  healthRecheckMs?: number;
  /** Docker broker client (health, approved restarts). null = no broker. */
  broker?: BrokerClient | null;
  /** Reads a Discord message with the bot token, to verify Joe's approvals. null = no Discord approvals. */
  discord?: { fetchMessage: FetchDiscordMessage; listMessages?: ListDiscordMessages; allowedUsers: string[]; channels?: string[] } | null;
}

const MAX_NO_PROGRESS = 2;
/** A top-level task may be split, and each piece split once more; deeper pieces are rewritten. */
const MAX_SPLIT_DEPTH = 1;
const hashResult = (r: string) => createHash("sha256").update(r.replace(/\s+/g, " ").trim().toLowerCase()).digest("hex").slice(0, 16);

const label = (t: Task) => (t.taskId ? `#${t.taskId} "${t.name}"` : `"${t.name}"`);

export class Orchestrator {
  private agentsById = new Map<string, Agent>();
  /** Ticks and on-demand routing run one at a time, so a task can't be routed twice at once. */
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private d: Deps) {}

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * Act on one task now instead of waiting for the next poll (POST /route). Runs the same
   * decide/apply step as a tick, serialised with ticks, so the poll then sees it as woken.
   */
  routeNow(taskId: string): Promise<{ task: string; action: Action }> {
    return this.exclusive(async () => {
      const agents = await this.d.hub.agents();
      this.agentsById = new Map(agents.map((a) => [a.id, a]));
      const task = await this.d.hub.getTask(taskId);
      const action = await this.process(task, agents);
      return { task: label(task), action };
    });
  }

  private now() {
    return this.d.now ? this.d.now() : new Date();
  }

  /** One pass: load agents and changed tasks, decide and act on each. */
  tick(): Promise<{ task: string; action: Action }[]> {
    return this.exclusive(() => this.tickInner());
  }

  private async process(task: Task, agents: Agent[]): Promise<Action> {
    const { hub, store } = this.d;
    if (!this.d.config.dryRun) await this.checkUnassignedWork(task).catch((err) => console.error("[orchestrator] backstop check failed:", err));
    const action = this.decideFor(task);
    if (action.kind === "none" && action.why === "approval pending" && !this.d.config.dryRun) {
      await this.remindApproval(task).catch((err) => console.error("[orchestrator] approval reminder failed:", err));
    }
    if (action.kind === "none" || this.d.config.dryRun) return action;
    try {
      await this.apply(task, action, agents);
    } catch (err) {
      console.error(`[orchestrator] ${label(task)} ${action.kind} failed:`, err);
      await hub.log({ title: `Orchestrator error on ${label(task)}`, kind: "Error", details: String(err).slice(0, 1500), taskId: task.id }).catch(() => {});
    }
    store.save();
    return action;
  }

  private async tickInner(): Promise<{ task: string; action: Action }[]> {
    const { hub, store } = this.d;
    const started = this.now();
    const agents = await hub.agents();
    this.agentsById = new Map(agents.map((a) => [a.id, a]));

    if (!this.d.config.dryRun) await this.d.notifier.flush?.().catch(() => {});
    if (!this.d.config.dryRun) await this.pollRunning();
    if (!this.d.config.dryRun) await this.healthSweep().catch((err) => console.error("[orchestrator] health sweep failed:", err));

    const since = store.state.lastPoll ? new Date(new Date(store.state.lastPoll).getTime() - 120_000) : undefined;
    const tasks = await hub.openTasks(since);

    const report: { task: string; action: Action }[] = [];
    for (const task of tasks) {
      report.push({ task: label(task), action: await this.process(task, agents) });
    }
    if (!this.d.config.dryRun) {
      store.state.lastPoll = started.toISOString();
      store.save();
    }
    return report;
  }

  decideFor(task: Task): Action {
    const s = this.d.store.state;
    const spawnedChild = (task.outcome === "Blocked" || task.outcome === "Failed") && task.subTaskIds.length > 0;
    const woken = s.woken[task.id]?.agentId === task.agentIds[0];
    return decide(task, {
      now: this.now(),
      hopLimit: this.d.config.hopLimit,
      maxAttempts: this.d.config.maxAttempts,
      woken,
      approvalNotified: Boolean(s.approvalNotified[task.id]),
      handled: Boolean(s.handled[task.id]) || spawnedChild,
      spawned: spawnedChild || /^(retry|reroute|split|continue)/.test(s.handled[task.id]?.action ?? ""),
      stoppedOnDone: (s.handled[task.id]?.action ?? "").endsWith(":on-done"),
      canAssess: Boolean(this.d.assessor) && this.d.config.assessResults !== false,
      assessment: s.assessments[task.id] ?? null,
      minConfidence: this.d.config.jevAssessMinConfidence ?? 0.6,
      tree: this.budget(task),
    });
  }

  /** Id of the top task of this task's tree (the request Joe made). */
  private rootOf(task: Task): string {
    const s = this.d.store.state;
    const p = task.parentIds[0];
    return s.roots[task.id] ?? (p ? (s.roots[p] ?? p) : task.id);
  }

  private treeOf(task: Task): TreeState {
    const s = this.d.store.state;
    const root = this.rootOf(task);
    return (s.trees[root] ??= {
      tasks: 0,
      stages: 0,
      // From when the orchestrator first handles the request, so old tasks don't expire on deploy.
      startedAt: this.now().toISOString(),
      noProgress: 0,
    });
  }

  private budget(task: Task) {
    const c = this.d.config;
    const tree = this.treeOf(task);
    const started = new Date(tree.startedAt).getTime();
    return {
      tasks: tree.tasks,
      stages: tree.stages,
      maxTasks: c.maxTreeTasks ?? 12,
      maxStages: c.maxStages ?? 5,
      expired: this.now().getTime() - started > (c.treeHours ?? 24) * 3_600_000,
    };
  }

  /** 0 for a top-level task, 1 for a split piece, 2 for a piece of a piece. Unknown children count as 1. */
  private splitDepthOf(task: Task): number {
    return this.d.store.state.splitDepth?.[task.id] ?? (task.parentIds.length ? 1 : 0);
  }

  /** Every follow-up task joins its parent's tree and spends the tree's budget. */
  private joinTree(parent: Task, childId: string, stage = false, split = false): void {
    const s = this.d.store.state;
    // Retries, reroutes and stages stay at their parent's split depth; split pieces go one deeper.
    (s.splitDepth ??= {})[childId] = this.splitDepthOf(parent) + (split ? 1 : 0);
    const tree = this.treeOf(parent);
    s.roots[childId] = this.rootOf(parent);
    tree.tasks++;
    if (stage) tree.stages++;
  }

  private async apply(task: Task, action: Action, agents: Agent[]): Promise<void> {
    const { hub, notifier, store, config } = this.d;
    const s = store.state;
    const at = this.now().toISOString();

    switch (action.kind) {
      case "route":
        return this.route(task, agents);

      case "wake":
        return this.wake(task);

      case "hold-for-approval":
        s.approvalNotified[task.id] = at;
        return this.tell(task, `Approval needed for ${label(task)} before any agent works on it. ${this.howToApprove(task)} ${task.url}`);

      case "set-status":
        await hub.updateTask(task.id, { status: action.status });
        s.handled[task.id] = { action: `status:${action.status}${action.status !== "Done" && task.outcome === "Done" ? ":on-done" : ""}`, at };
        await this.propagate(task, action.status);
        if (action.notify) await notifier.send(this.statusMessage(task, action.status));
        await this.noticeHermes(task, action.status, task.outcome ?? "");
        return;

      case "retry": {
        const child = await hub.createChildTask(task, {
          agentId: task.agentIds[0] ?? null,
          hopCount: task.hopCount,
          attempts: task.attempts + 1,
          note: `Retry ${task.attempts + 1} after failure: ${task.result.slice(0, 300)}`,
        });
        this.joinTree(task, child.id);
        await hub.updateTask(task.id, { status: "In progress" });
        s.handled[task.id] = { action: `retry:${child.id}`, at };
        return;
      }

      case "reroute": {
        const exclude = [...new Set([...(s.exclude[task.id] ?? []), ...task.agentIds])];
        const child = await hub.createChildTask(task, {
          agentId: null,
          hopCount: task.hopCount,
          attempts: 0,
          note: `Rerouted because the previous agent reported ${task.outcome}: ${task.result.slice(0, 300)}`,
        });
        s.exclude[child.id] = exclude;
        this.joinTree(task, child.id);
        await hub.updateTask(task.id, { status: "In progress" });
        s.handled[task.id] = { action: `reroute:${child.id}`, at };
        return;
      }

      case "assess":
        return this.assess(task, agents);

      case "continue":
        return this.continueTask(task, action.why, action.next);

      case "escalate":
        return this.escalate(task, action.why);
    }
  }

  /** Jev reads the agent's report and picks the status; then act on it at once. */
  private async assess(task: Task, agents: Agent[]): Promise<void> {
    const { hub, store } = this.d;
    const s = store.state;
    const tree = this.treeOf(task);
    const at = this.now().toISOString();
    try {
      const a = await this.d.assessor!.assess(task, { previousGap: tree.lastGap });
      s.assessments[task.id] = { ...a, at };
      await hub.log({
        title: `Jev: ${label(task)} is ${a.status.replace("_", " ")} (agent said ${task.outcome})`,
        kind: "Finding",
        details: `Confidence ${a.confidence.toFixed(2)}.${a.missing ? ` Still missing: ${a.missing}` : ""}${a.progress ? "" : " No closer than last time."}`,
        taskId: task.id,
      });
    } catch (err) {
      // Never loop on Jev being down: fall back to the agent's own Outcome.
      const msg = String(err instanceof Error ? err.message : err).slice(0, 300);
      s.assessments[task.id] = { status: "done", confidence: 0, missing: "", progress: true, at, failed: true };
      await hub.log({ title: `Jev couldn't assess ${label(task)}; using the agent's Outcome`, kind: "Error", details: msg, taskId: task.id });
    }
    store.save();
    const next = this.decideFor(task);
    if (next.kind !== "none" && next.kind !== "assess") await this.apply(task, next, agents);
  }

  /**
   * The task is partly done: create the next stage as a child (any agent may take it), carrying
   * what was done and what is left. Stops and asks Joe after MAX_NO_PROGRESS rounds in a row
   * that got no closer.
   */
  private async continueTask(task: Task, why: string, next: string): Promise<void> {
    const { hub, store } = this.d;
    const s = store.state;
    const at = this.now().toISOString();
    const tree = this.treeOf(task);
    const hash = hashResult(task.result);
    const a = s.assessments[task.id];
    const stalled = hash === tree.lastResultHash || (a && !a.failed && a.progress === false);
    tree.noProgress = stalled ? tree.noProgress + 1 : 0;
    tree.lastResultHash = hash;
    tree.lastGap = next;
    if (tree.noProgress >= MAX_NO_PROGRESS) {
      return this.escalate(task, `${why}, but ${tree.noProgress} rounds in a row made no progress. Still to do: ${next}`);
    }
    const stage = tree.stages + 2; // the original task was stage 1
    const baseName = task.name.replace(/ \(stage \d+\)$/, "");
    const child = await hub.createChildTask(task, {
      agentId: null,
      hopCount: 0, // a new stage gets its own routing budget; the tree caps bound the total
      attempts: 0,
      name: `${baseName} (stage ${stage})`.slice(0, 300),
      note: `Stage ${stage}: ${why}. Done so far (previous stage's result): ${task.result.slice(0, 800)} Still to do in this stage: ${next}`,
    });
    this.joinTree(task, child.id, true);
    await hub.updateTask(task.id, { status: "In progress" });
    s.handled[task.id] = { action: `continue:${child.id}`, at };
    await hub.log({ title: `Stage ${stage} of ${label(task)}`, kind: "Finding", details: `${why}. Next: ${next}`, taskId: task.id });
  }

  /** Jev classification -> assign, hold for approval, or refine/split via the refiner. */
  private async route(task: Task, agents: Agent[]): Promise<void> {
    const { hub, store, config, notifier } = this.d;
    const s = store.state;
    const at = this.now().toISOString();
    const restartOf = restartTargets(task.name);
    if (restartOf.length) return this.handleRestart(task, restartOf);
    const parent = task.parentIds[0] ? await hub.getTask(task.parentIds[0]).catch(() => null) : null;
    const parentResult = parent?.result ?? "";
    // A split parent waits for all its sub-tasks, so each piece blocks another task.
    const blocksOthers = Boolean(parent && (s.splits[parent.id]?.includes(task.id) || parent.subTaskIds.length > 1));
    const c = await classify(task, agents, {
      exclude: s.exclude[task.id],
      wake: config.agentWake,
      jev: this.d.jev,
      minConfidence: config.jevMinConfidence,
      minMargin: config.jevMinMargin,
      riskApproved: Boolean(s.riskFlagged[task.id]),
      parentResult,
      isSubtask: task.parentIds.length > 0,
      canSplit: this.splitDepthOf(task) < MAX_SPLIT_DEPTH,
      signals: routingSignals(task, { blocksOthers, now: this.now() }),
    });

    switch (c.kind) {
      case "no-agent":
        return this.escalate(task, c.explanation);

      case "needs-approval":
        s.riskFlagged[task.id] = at;
        s.approvalNotified[task.id] = at;
        await hub.updateTask(task.id, { needsApproval: true });
        await hub.log({ title: `Held ${label(task)} for approval`, kind: "Finding", details: c.explanation, taskId: task.id });
        return this.tell(task, `Approval needed for ${label(task)}: ${c.explanation} ${this.howToApprove(task)} ${task.url}`);

      case "refine":
        if (c.overlap) await this.flagOverlap(task, c.overlap[0], c.overlap[1], c.explanation);
        return this.refine(task, c.explanation, c.split, agents);

      case "assign": {
        const hopCount = task.hopCount + 1;
        s.hints[task.id] = { workKind: c.meta.workKind, difficulty: c.meta.difficulty };
        await hub.updateTask(task.id, { agentId: c.agent.id, hopCount });
        await hub.log({ title: `Routed ${label(task)} to ${c.agent.name}`, kind: "Finding", details: c.explanation, taskId: task.id, agentId: c.agent.id });
        return this.wake({ ...task, agentIds: [c.agent.id], hopCount });
      }
    }
  }

  /**
   * Jev couldn't choose between two agents on a clear, single-job task: their Agents DB rows
   * overlap. Rewriting the task won't fix that, so tell Joe once per pair which rows to sharpen.
   */
  private async flagOverlap(task: Task, a: Agent, b: Agent, why: string): Promise<void> {
    const s = this.d.store.state;
    const key = [a.id, b.id].sort().join("|");
    s.overlaps ??= {};
    const seen = s.overlaps[key];
    s.overlaps[key] = { count: (seen?.count ?? 0) + 1, lastTask: task.id, at: this.now().toISOString() };
    if (seen) return;
    const details = `Jev couldn't choose between ${a.name} and ${b.name} for ${label(task)}, a clear single-job task. Sharpen their Agents rows (Good at / Not for) so each kind of task has one obvious owner. ${why}`;
    await this.d.hub.log({ title: `Agent overlap: ${a.name} vs ${b.name}`, kind: "Suggested change", details, taskId: task.id });
    await this.d.notifier.send(`Routing overlap: Jev can't tell ${a.name} and ${b.name} apart on ${label(task)}. Their Notion "Good at" / "Not for" need sharpening. ${task.url}`);
  }

  /** Send an unroutable task to the refiner to rewrite or split; after maxRefinements rounds, Joe. */
  private async refine(task: Task, reason: string, split: boolean, agents: Agent[] = []): Promise<void> {
    const { hub, store, config, notifier } = this.d;
    const s = store.state;
    const rounds = s.refinements[task.id] ?? 0;
    if (rounds >= config.maxRefinements) {
      return this.escalate(task, `still unclear after ${rounds} refinement rounds. Last check: ${reason}`);
    }
    if (!this.d.refiner) return this.escalate(task, `${reason} (no refiner configured: needs OPENROUTER_API_KEY)`);

    const round = rounds + 1;
    s.refinements[task.id] = round;
    // One split level: a split piece can be rewritten but never split again (enforced below too).
    const canSplit = this.splitDepthOf(task) < MAX_SPLIT_DEPTH;
    let r;
    try {
      r = await this.d.refiner.refine(task, reason, split, round, { canSplit, agents });
    } catch (err) {
      // A failed refinement uses up a round; the task stays Queued and the next poll tries again.
      // Only after maxRefinements rounds does it go to Joe.
      const msg = String(err instanceof Error ? err.message : err).slice(0, 300);
      await hub.log({ title: `Refine round ${round} failed on ${label(task)}`, kind: "Error", details: `${reason} the refiner: ${msg}`, taskId: task.id });
      if (round >= config.maxRefinements) {
        return this.escalate(task, `${reason} Refining failed ${round} times, last: ${msg}`);
      }
      return;
    }

    switch (r.kind) {
      case "ask-joe":
        await hub.updateTask(task.id, { status: "Needs input" });
        s.handled[task.id] = { action: "refine:ask-joe", at: this.now().toISOString() };
        return notifier.send(`Question on ${label(task)}: ${r.question}\n${task.url}`);

      case "rewrite":
        // Same task, clearer brief; the next tick re-classifies it.
        await hub.updateTask(task.id, { name: r.name, successCriteria: r.successCriteria });
        await hub.log({ title: `Refined ${label(task)} (round ${round})`, kind: "Finding", details: `${reason} the refiner: ${r.note ?? "rewrote the brief"}`, taskId: task.id });
        return;

      case "split": {
        if (!canSplit) {
          return this.escalate(task, `the refiner wanted to split a piece that was already split (limit: ${MAX_SPLIT_DEPTH} level). ${reason}`);
        }
        const b = this.budget(task);
        if (b.tasks + r.subtasks.length > b.maxTasks) {
          return this.escalate(task, `splitting into ${r.subtasks.length} sub-tasks would go past the limit of ${b.maxTasks} follow-up tasks per request`);
        }
        const ids: string[] = [];
        for (const st of r.subtasks) {
          const child = await hub.createChildTask(task, {
            agentId: null,
            hopCount: task.hopCount,
            attempts: 0,
            name: st.name,
            successCriteria: st.successCriteria,
            note: `Sub-task split out by the refiner.`,
          });
          s.refinements[child.id] = round; // the 3-round limit counts across the whole chain
          this.joinTree(task, child.id, false, true);
          if (s.exclude[task.id]) s.exclude[child.id] = [...s.exclude[task.id]!];
          ids.push(child.id);
        }
        s.splits[task.id] = ids;
        s.handled[task.id] = { action: `split:${ids.length}`, at: this.now().toISOString() };
        await hub.updateTask(task.id, { status: "In progress" });
        await hub.log({ title: `Split ${label(task)} into ${ids.length} sub-tasks`, kind: "Finding", details: `${reason} ${r.note ?? ""}`.trim(), taskId: task.id });
        return;
      }
    }
  }

  private async wake(task: Task): Promise<void> {
    const { hub, store, config, notifier } = this.d;
    const agent = this.agentsById.get(task.agentIds[0] ?? "");
    if (!agent) return this.escalate(task, "assigned agent not found in the Agents database");

    // Record the wake BEFORE sending, so a slow or crashing call can never cause a second wake.
    store.state.woken[task.id] = { agentId: agent.id, at: this.now().toISOString() };
    store.save();
    const cfg = config.agentWake[agent.name];
    let res;
    try {
      const adapter = cfg?.adapter ?? "schedule";
      const body = adapter === "schedule" || !hub.pageText ? "" : await hub.pageText(task.id).catch(() => "");
      res = await wakeAgent(agent, task, cfg, this.d.wake, { ...(store.state.hints[task.id] ?? {}), body });
    } catch (err) {
      res = { ok: false, detail: String(err instanceof Error ? err.message : err).slice(0, 200) };
    }
    if (!res.ok) {
      const container = await this.containerNote(cfg?.url);
      await hub.log({ title: `Could not wake ${agent.name}`, kind: "Error", details: `${label(task)}: ${res.detail}${container}`, taskId: task.id, agentId: agent.id });
      await notifier.send(`Couldn't wake ${agent.name} for ${label(task)} (${res.detail}${container}). ${task.url}`);
      return;
    }
    // Schedule-only agents find work through a "Status = Queued" view, so leave those Queued.
    const isSchedule = (cfg?.adapter ?? (agent.wakeMethod === "Schedule only" ? "schedule" : "")) === "schedule";
    await hub.updateTask(task.id, { claimedAt: this.now().toISOString(), ...(isSchedule ? {} : { status: "Claimed" as const }) });
    if (res.a2aTaskId) {
      store.state.a2a[task.id] = { agentName: agent.name, a2aTaskId: res.a2aTaskId, since: this.now().toISOString() };
    }
    if (res.result) {
      // In-process agent (headless Claude Code): write back on its behalf. The next tick
      // sees the Outcome and runs the feedback loop as for any other agent.
      await hub.writeResult(task.id, res.result.text, res.result.outcome);
    }
  }

  /**
   * Backstop: only the orchestrator assigns agents and wakes them. A task that is
   * Claimed / In progress with an agent we never woke means something bypassed routing
   * (an agent picking up or assigning work itself). Flag it once to Joe; don't touch it.
   */
  private async checkUnassignedWork(task: Task): Promise<void> {
    const s = this.d.store.state;
    if (!["Claimed", "In progress"].includes(task.status)) return;
    const agentId = task.agentIds[0];
    if (!agentId || s.flagged[task.id] || s.handled[task.id]) return;
    if (s.woken[task.id]?.agentId === agentId) return;
    s.flagged[task.id] = this.now().toISOString();
    const agent = this.agentsById.get(agentId);
    const who = agent?.name ?? "an unknown agent";
    const why = `${label(task)} is ${task.status} with ${who}, but the orchestrator never assigned or woke it.`;
    await this.d.hub.log({ title: `Unrouted work on ${label(task)}`, kind: "Error", details: why, taskId: task.id, agentId });
    await this.d.notifier.send(`Check this: ${why} ${task.url}`);
  }

  /** " Container: exited, 3 restarts" for a failed wake, when the broker can tell us. */
  private async containerNote(url: string | undefined): Promise<string> {
    const service = serviceForUrl(url);
    if (!this.d.broker || !service) return "";
    const h = await this.d.broker.health(service);
    return `. Container ${service}: ${describeContainer(h)}`;
  }

  /**
   * Every few minutes, ask the broker about each agent container. Tell Joe once when one goes
   * down or unhealthy, and once when it recovers. Never restarts anything by itself.
   */
  private async healthSweep(): Promise<void> {
    const { broker, store, config, hub, notifier } = this.d;
    if (!broker) return;
    const s = store.state;
    const last = s.lastHealthSweep ? new Date(s.lastHealthSweep).getTime() : 0;
    if (this.now().getTime() - last < 5 * 60_000) return;
    s.lastHealthSweep = this.now().toISOString();
    const services = new Set<string>();
    for (const cfg of Object.values(config.agentWake)) {
      const svc = serviceForUrl(cfg.url);
      if (svc) services.add(svc);
    }
    for (const service of services) {
      const h = await broker.health(service);
      if (!h.ok && !h.info) {
        // The broker itself couldn't answer: don't blame the agent.
        console.warn(`[orchestrator] broker health for ${service}: ${h.reason_code}`);
        continue;
      }
      const bad = s.unhealthy[service];
      if (!isHealthy(h) && !bad) {
        const detail = describeContainer(h);
        s.unhealthy[service] = { since: this.now().toISOString(), detail };
        await hub.log({ title: `Agent container ${service} is ${detail}`, kind: "Error", details: `Broker health check: ${detail}. Restarts need Joe's approval: create a task "Restart ${service}".` });
        await notifier.send(`Agent container ${service} looks down (${detail}). To restart it, create a task "Restart ${service}" and approve it.`);
      } else if (isHealthy(h) && bad) {
        delete s.unhealthy[service];
        await hub.log({ title: `Agent container ${service} recovered`, kind: "Finding", details: `Healthy again (was ${bad.detail} since ${bad.since}).` });
        await notifier.send(`Agent container ${service} is healthy again.`);
      }
    }
    store.save();
  }

  /**
   * "Restart <service>" / "restart the containers" tasks are handled here by code, never by an
   * LLM agent. They ALWAYS wait for Joe to untick "Needs my approval" first: this is the approval
   * gate (Joe chose on 2026-12-12 to let BROKER_TOKEN restart once he has approved). If the broker
   * is ever put back in approval-token mode, a token is minted from BROKER_APPROVAL_SECRET or
   * taken from Success criteria.
   */
  private async handleRestart(task: Task, services: string[]): Promise<void> {
    const { hub, store, notifier, broker, config } = this.d;
    const s = store.state;
    const at = this.now().toISOString();
    const what = services.join(", ");
    // Joe has approved once he unticks "Needs my approval" after we (or the task) asked for it.
    if (!s.riskFlagged[task.id] && !s.approvalNotified[task.id]) {
      s.riskFlagged[task.id] = at;
      s.approvalNotified[task.id] = at;
      await hub.updateTask(task.id, { needsApproval: true });
      await hub.log({ title: `Held ${label(task)} for approval`, kind: "Finding", details: `Restart of ${what} requested. Restarts always need Joe's approval.`, taskId: task.id });
      const self = services.includes("hermes") ? " Restarting Hermes drops its current chats." : "";
      await this.tell(task, `Approval needed: restart ${what} (#${task.taskId ?? "?"}). ${this.howToApprove(task)}${self} ${task.url}`);
      return;
    }
    if (!broker) return this.escalate(task, `can't restart ${what}: the orchestrator isn't connected to the broker`);

    const secret = config.brokerApprovalSecret;
    const pasted = findApprovalToken(task.successCriteria);
    s.handled[task.id] = { action: `restart:${what}`, at };
    store.save();
    await hub.updateTask(task.id, { status: "In progress", claimedAt: at });

    const lines: string[] = [];
    let allOk = true;
    for (const service of services) {
      const token = secret ? makeApprovalToken(secret, service, Math.floor(this.now().getTime() / 1000) + 300) : (pasted ?? undefined);
      if (service === "orchestrator") {
        // Restarting ourselves ends this process: report first. The broker brings us back.
        lines.push("orchestrator: restart requested (this service restarts itself; it reports from the Agent Log when back)");
        await this.finishRestart(task, lines, allOk);
        await hub.log({ title: "Restarting the orchestrator", kind: "Finding", details: `Requested by ${label(task)}.`, taskId: task.id });
        await broker.restart(service, token);
        return;
      }
      let r = await broker.restart(service, token);
      // The broker gives up after a few quick checks; Hermes takes ~60s to report healthy.
      // If it restarted but isn't healthy yet, keep checking for up to 2 more minutes.
      for (let i = 0; i < 12 && !isHealthy(r) && (r.reason_code === "unhealthy_after_restart" || r.ok); i++) {
        await new Promise((res) => setTimeout(res, this.d.healthRecheckMs ?? 10_000));
        const h = await broker.health(service);
        if (isHealthy(h)) r = h;
      }
      const ok = isHealthy(r);
      allOk &&= ok;
      if (ok) delete s.unhealthy[service];
      lines.push(`${service}: ${ok ? "restarted, healthy" : `not restarted (${r.reason_code ?? describeContainer(r)})`}`);
      await hub.log({ title: `Restart ${service}: ${ok ? "ok" : "failed"}`, kind: ok ? "Finding" : "Error", details: `${r.reason_code ?? ""} ${describeContainer(r)}`.trim(), taskId: task.id });
    }
    await this.finishRestart(task, lines, allOk);
  }

  private async finishRestart(task: Task, lines: string[], ok: boolean): Promise<void> {
    const text = `Restart: ${lines.join("; ")}.`;
    await this.d.hub.writeResult(task.id, text, ok ? "Done" : "Failed");
    await this.d.hub.updateTask(task.id, { status: ok ? "Done" : "Failed" });
    this.d.store.save();
    await this.noticeHermes({ ...task, result: text }, ok ? "Done" : "Failed", ok ? "Done" : "Failed");
    await this.tell(task, `${text} ${task.url}`, ok ? "Done" : "Needs input");
  }

  /** One reminder if Joe hasn't answered an approval request after 15 minutes (it may not have reached him). */
  private async remindApproval(task: Task): Promise<void> {
    const s = this.d.store.state;
    const asked = s.approvalNotified[task.id];
    if (!asked || s.approvalReminded[task.id]) return;
    if (this.now().getTime() - new Date(asked).getTime() < 15 * 60_000) return;
    s.approvalReminded[task.id] = this.now().toISOString();
    this.d.store.save();
    const restart = restartTargets(task.name);
    const what = restart.length ? `restart ${restart.join(", ")}` : label(task);
    await this.d.notifier.send(`Still waiting for your approval: ${what} (#${task.taskId ?? "?"}). ${this.howToApprove(task)} ${task.url}`);
  }

  private howToApprove(task: Task): string {
    const n = task.taskId ?? "";
    return this.d.discord
      ? `Reply 'approve #${n}' or 'deny #${n}'.`
      : `Untick "Needs my approval" in Notion to go ahead.`;
  }

  /**
   * Joe's Discord answer to an approval request (POST /approve, relayed by Hermes). Hermes's
   * word isn't enough: the Discord message is fetched and checked here. Serialised with ticks.
   */
  approve(taskRef: { id?: string; number?: number }, decision: Decision, ref: DiscordRef | null): Promise<{ ok: boolean; code: number; why: string; task?: string }> {
    return this.exclusive(async () => {
      const { hub, store, discord } = this.d;
      const s = store.state;
      if (!discord) return { ok: false, code: 403, why: "Discord approvals aren't set up (DISCORD_BOT_TOKEN / DISCORD_ALLOWED_USERS)" };
      const task = taskRef.id ? await hub.getTask(taskRef.id) : taskRef.number && hub.findTaskByNumber ? await hub.findTaskByNumber(taskRef.number) : null;
      if (!task) return { ok: false, code: 404, why: "no such task" };
      if (!task.needsApproval) return { ok: false, code: 409, why: `${label(task)} isn't waiting for approval`, task: label(task) };
      const check = (m: DiscordMessage | null) =>
        checkApprovalMessage(m, { decision, taskNumber: task.taskId ?? null, allowedUsers: discord.allowedUsers, askedAt: s.approvalNotified[task.id] });
      let bad: string | null;
      if (ref) {
        bad = s.usedApprovals[ref.messageId] ? "that Discord message was already used" : check(await discord.fetchMessage(ref).catch(() => null));
      } else {
        // Hermes didn't say which message: look for Joe's own recent message in the home channel.
        bad = "no matching message from Joe found in Discord";
        for (const ch of discord.channels ?? []) {
          const recent = discord.listMessages ? await discord.listMessages(ch).catch(() => []) : [];
          const hit = recent.find((m) => !s.usedApprovals[m.id] && check(m) === null);
          if (hit) {
            ref = { channelId: ch, messageId: hit.id };
            bad = null;
            break;
          }
        }
      }
      if (bad || !ref) {
        await hub.log({ title: `Refused a Discord ${decision} for ${label(task)}`, kind: "Error", details: bad ?? "unverified", taskId: task.id });
        return { ok: false, code: 403, why: bad ?? "unverified", task: label(task) };
      }
      const at = this.now().toISOString();
      s.usedApprovals[ref.messageId] = task.id;
      if (decision === "approve") {
        s.riskFlagged[task.id] ??= at; // approved once: Jev won't re-flag it
        await hub.updateTask(task.id, { needsApproval: false });
        await hub.log({ title: `Approved by Joe via Discord: ${label(task)}`, kind: "Finding", details: `Discord message ${ref.messageId}.`, taskId: task.id });
        store.save();
        // Carry on now rather than at the next poll.
        const fresh = await hub.getTask(task.id);
        const agents = await hub.agents();
        this.agentsById = new Map(agents.map((a) => [a.id, a]));
        await this.process(fresh, agents);
        return { ok: true, code: 200, why: "approved", task: label(task) };
      }
      await hub.writeResult(task.id, "Denied by Joe via Discord", "Blocked");
      await hub.updateTask(task.id, { status: "Failed", needsApproval: false });
      s.handled[task.id] = { action: "denied", at };
      await this.noticeHermes({ ...task, result: "Denied by Joe via Discord" }, "Failed", "Blocked");
      await hub.log({ title: `Denied by Joe via Discord: ${label(task)}`, kind: "Finding", details: `Discord message ${ref.messageId}.`, taskId: task.id });
      store.save();
      return { ok: true, code: 200, why: "denied", task: label(task) };
    });
  }

  /** Tell Joe on Discord, and Hermes (which relays to Joe in Discord). */
  private async tell(task: Task, msg: string, status: NoticeStatus = "Needs input"): Promise<void> {
    // The notifier goes through Hermes (signed notify webhook), so no separate A2A notice here.
    void task;
    void status;
    await this.d.notifier.send(msg);
  }

  /** Check A2A tasks agents are running; write finished results back to Notion for them. */
  private async pollRunning(): Promise<void> {
    const { hub, store, config } = this.d;
    for (const [taskId, run] of Object.entries(store.state.a2a)) {
      const cfg = config.agentWake[run.agentName];
      if (!cfg) {
        delete store.state.a2a[taskId];
        continue;
      }
      try {
        const p = await pollA2ATask(cfg, run.a2aTaskId, this.d.wake);
        if (!p.done) continue;
        const task = await hub.getTask(taskId);
        // The agent (or Joe) may already have written an Outcome: never overwrite it.
        if (!task.outcome && !["Done", "Failed", "Expired"].includes(task.status)) {
          await hub.writeResult(taskId, p.text, p.outcome);
        }
        delete store.state.a2a[taskId];
        store.save();
      } catch (err) {
        console.error(`[orchestrator] polling ${run.agentName} for task ${taskId} failed:`, String(err));
      }
    }
  }

  private async escalate(task: Task, why: string): Promise<void> {
    const { hub, store, notifier } = this.d;
    await hub.updateTask(task.id, { status: "Needs input" });
    store.state.handled[task.id] = { action: task.outcome === "Done" ? "escalate:on-done" : "escalate", at: this.now().toISOString() };
    await notifier.send(`Stopped on ${label(task)}: ${why}. Over to you: ${task.url}`);
    await this.noticeHermes({ ...task, result: task.result || `Stopped: ${why}` }, "Needs input", task.outcome ?? "");
  }

  /** A child's final state settles its parent, so Joe sees one answer per request. */
  private async propagate(task: Task, status: TaskStatus, depth = 0): Promise<void> {
    const parentId = task.parentIds[0];
    if (!parentId || depth > 50) return;
    const siblings = this.d.store.state.splits[parentId];
    if (siblings) {
      // Split parent: settle only when every sub-task is finished.
      const states = await Promise.all(siblings.map((id) => (id === task.id ? status : this.d.hub.getTask(id).then((t) => t.status))));
      if (states.some((st) => !["Done", "Failed", "Expired", "Needs input"].includes(st))) return;
      const parentStatus: TaskStatus = states.every((st) => st === "Done") ? "Done" : "Needs input";
      await this.d.hub.updateTask(parentId, { status: parentStatus });
      this.d.store.state.handled[parentId] = { action: `settled-by-split`, at: this.now().toISOString() };
      const parent = await this.d.hub.getTask(parentId);
      await this.d.notifier.send(`All ${siblings.length} sub-tasks of ${label(parent)} finished: ${parentStatus === "Done" ? "all done" : "some need you"}. ${parent.url}`);
      await this.noticeHermes(parent, parentStatus, parent.outcome ?? "");
      return this.propagate(parent, parentStatus, depth + 1);
    }
    await this.d.hub.updateTask(parentId, { status });
    this.d.store.state.handled[parentId] = { action: `settled-by:${task.id}`, at: this.now().toISOString() };
    const parent = await this.d.hub.getTask(parentId);
    if (isNoticeStatus(status)) await this.noticeHermes(parent, status, task.outcome ?? "");
    // Chains of stages, retries and reroutes: settle every ancestor, not just the parent.
    await this.propagate(parent, status, depth + 1);
  }

  /** Tells Hermes about a Done or Needs input task. Best effort: a failed notice is logged, never fails the task. */
  private async noticeHermes(task: Task, status: TaskStatus, outcome: string): Promise<void> {
    if (!this.d.notice || !isNoticeStatus(status)) return;
    await this.d.notice.send(task, status as NoticeStatus, outcome).catch((err) => console.error(`[orchestrator] Hermes notice for ${label(task)} failed:`, String(err)));
  }

  private statusMessage(task: Task, status: TaskStatus): string {
    const result = task.result ? `\n${task.result.slice(0, 1200)}` : "";
    switch (status) {
      case "Done":
        return `Done: ${label(task)}${result}\n${task.url}`;
      case "Needs input":
        return `Needs your input: ${label(task)}${result}\n${task.url}`;
      case "Expired":
        return `Expired with no answer: ${label(task)} ${task.url}`;
      default:
        return `${status}: ${label(task)} ${task.url}`;
    }
  }
}
