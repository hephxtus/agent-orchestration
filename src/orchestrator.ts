import type { Agent, Task, TaskStatus } from "./types.ts";
import type { AgentHub } from "./notion.ts";
import type { Config } from "./config.ts";
import type { Notifier } from "./notify.ts";
import type { StateStore } from "./state.ts";
import { decide, type Action } from "./loop.ts";
import { classify } from "./classify.ts";
import type { DecideClient } from "./decide.ts";
import type { Refiner } from "./refine.ts";
import { isNoticeStatus, type Noticer, type NoticeStatus } from "./notice.ts";
import { wakeAgent, pollA2ATask, type WakeDeps } from "./wake.ts";

export type Hub = Pick<AgentHub, "agents" | "openTasks" | "getTask" | "updateTask" | "writeResult" | "createChildTask" | "log"> &
  Partial<Pick<AgentHub, "pageText">>;

export interface Deps {
  hub: Hub;
  config: Config;
  notifier: Notifier;
  store: StateStore;
  wake: WakeDeps;
  /** Jev Decisions client; null = keyword scorer only. */
  jev: DecideClient | null;
  /** Hermes, asked to refine or split tasks Jev can't route. null = ask Joe instead. */
  refiner: Refiner | null;
  /** Hermes, told (no reply needed) when a task reaches Done or Needs input. null = no notice. */
  notice?: Noticer | null;
  now?: () => Date;
}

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

    if (!this.d.config.dryRun) await this.pollRunning();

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
      spawned: spawnedChild || /^(retry|reroute|split)/.test(s.handled[task.id]?.action ?? ""),
    });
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
        return notifier.send(`Approval needed for ${label(task)} before any agent works on it: ${task.url}`);

      case "set-status":
        await hub.updateTask(task.id, { status: action.status });
        s.handled[task.id] = { action: `status:${action.status}`, at };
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
        await hub.updateTask(task.id, { status: "In progress" });
        s.handled[task.id] = { action: `reroute:${child.id}`, at };
        return;
      }

      case "escalate":
        return this.escalate(task, action.why);
    }
  }

  /** Jev classification -> assign, hold for approval, or refine/split via Hermes. */
  private async route(task: Task, agents: Agent[]): Promise<void> {
    const { hub, store, config, notifier } = this.d;
    const s = store.state;
    const at = this.now().toISOString();
    const parentResult = task.parentIds[0] ? await hub.getTask(task.parentIds[0]).then((p) => p.result).catch(() => "") : "";
    const c = await classify(task, agents, {
      exclude: s.exclude[task.id],
      wake: config.agentWake,
      jev: this.d.jev,
      minConfidence: config.jevMinConfidence,
      riskApproved: Boolean(s.riskFlagged[task.id]),
      parentResult,
      isSubtask: task.parentIds.length > 0,
    });

    switch (c.kind) {
      case "no-agent":
        return this.escalate(task, c.explanation);

      case "needs-approval":
        s.riskFlagged[task.id] = at;
        s.approvalNotified[task.id] = at;
        await hub.updateTask(task.id, { needsApproval: true });
        await hub.log({ title: `Held ${label(task)} for approval`, kind: "Finding", details: c.explanation, taskId: task.id });
        return notifier.send(`Approval needed for ${label(task)}: ${c.explanation} Untick "Needs my approval" to let it run. ${task.url}`);

      case "refine":
        return this.refine(task, c.explanation, c.split);

      case "assign": {
        const hopCount = task.hopCount + 1;
        s.hints[task.id] = { workKind: c.meta.workKind, difficulty: c.meta.difficulty };
        await hub.updateTask(task.id, { agentId: c.agent.id, hopCount });
        await hub.log({ title: `Routed ${label(task)} to ${c.agent.name}`, kind: "Finding", details: c.explanation, taskId: task.id, agentId: c.agent.id });
        return this.wake({ ...task, agentIds: [c.agent.id], hopCount });
      }
    }
  }

  /** Send an unroutable task back to Hermes to rewrite or split; after maxRefinements rounds, Joe. */
  private async refine(task: Task, reason: string, split: boolean): Promise<void> {
    const { hub, store, config, notifier } = this.d;
    const s = store.state;
    const rounds = s.refinements[task.id] ?? 0;
    if (rounds >= config.maxRefinements) {
      return this.escalate(task, `still unclear after ${rounds} refinement rounds. Last check: ${reason}`);
    }
    if (!this.d.refiner) return this.escalate(task, `${reason} (no refiner agent configured)`);

    const round = rounds + 1;
    s.refinements[task.id] = round;
    let r;
    try {
      r = await this.d.refiner.refine(task, reason, split, round);
    } catch (err) {
      // A failed refinement uses up a round; the task stays Queued and the next poll tries again.
      // Only after maxRefinements rounds does it go to Joe.
      const msg = String(err instanceof Error ? err.message : err).slice(0, 300);
      await hub.log({ title: `Refine round ${round} failed on ${label(task)}`, kind: "Error", details: `${reason} ${config.refinerAgent}: ${msg}`, taskId: task.id });
      if (round >= config.maxRefinements) {
        return this.escalate(task, `${reason} Refining via ${config.refinerAgent} failed ${round} times, last: ${msg}`);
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
        await hub.log({ title: `Refined ${label(task)} (round ${round})`, kind: "Finding", details: `${reason} ${config.refinerAgent}: ${r.note ?? "rewrote the brief"}`, taskId: task.id });
        return;

      case "split": {
        const ids: string[] = [];
        for (const st of r.subtasks) {
          const child = await hub.createChildTask(task, {
            agentId: null,
            hopCount: task.hopCount,
            attempts: 0,
            name: st.name,
            successCriteria: st.successCriteria,
            note: `Sub-task split out by ${config.refinerAgent}.`,
          });
          s.refinements[child.id] = round; // the 3-round limit counts across the whole chain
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
      await hub.log({ title: `Could not wake ${agent.name}`, kind: "Error", details: `${label(task)}: ${res.detail}`, taskId: task.id, agentId: agent.id });
      await notifier.send(`Couldn't wake ${agent.name} for ${label(task)} (${res.detail}). ${task.url}`);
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
    store.state.handled[task.id] = { action: "escalate", at: this.now().toISOString() };
    await notifier.send(`Stopped on ${label(task)}: ${why}. Over to you: ${task.url}`);
  }

  /** A child's final state settles its parent, so Joe sees one answer per request. */
  private async propagate(task: Task, status: TaskStatus): Promise<void> {
    const parentId = task.parentIds[0];
    if (!parentId) return;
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
      return;
    }
    await this.d.hub.updateTask(parentId, { status });
    this.d.store.state.handled[parentId] = { action: `settled-by:${task.id}`, at: this.now().toISOString() };
    if (isNoticeStatus(status)) await this.noticeHermes(await this.d.hub.getTask(parentId), status, task.outcome ?? "");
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
