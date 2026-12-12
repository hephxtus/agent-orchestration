import type { Agent, Task, TaskStatus } from "./types.ts";
import type { AgentHub } from "./notion.ts";
import type { Config } from "./config.ts";
import type { Notifier } from "./notify.ts";
import type { StateStore } from "./state.ts";
import { decide, type Action } from "./loop.ts";
import { route, openRouterTiebreak } from "./router.ts";
import { wakeAgent, type WakeDeps } from "./wake.ts";

export type Hub = Pick<AgentHub, "agents" | "openTasks" | "getTask" | "updateTask" | "writeResult" | "createChildTask" | "log">;

export interface Deps {
  hub: Hub;
  config: Config;
  notifier: Notifier;
  store: StateStore;
  wake: WakeDeps;
  now?: () => Date;
}

const label = (t: Task) => (t.taskId ? `#${t.taskId} "${t.name}"` : `"${t.name}"`);

export class Orchestrator {
  private agentsById = new Map<string, Agent>();
  constructor(private d: Deps) {}

  private now() {
    return this.d.now ? this.d.now() : new Date();
  }

  /** One pass: load agents and changed tasks, decide and act on each. */
  async tick(): Promise<{ task: string; action: Action }[]> {
    const { hub, store } = this.d;
    const started = this.now();
    const agents = await hub.agents();
    this.agentsById = new Map(agents.map((a) => [a.id, a]));

    const since = store.state.lastPoll ? new Date(new Date(store.state.lastPoll).getTime() - 120_000) : undefined;
    const tasks = await hub.openTasks(since);

    const report: { task: string; action: Action }[] = [];
    for (const task of tasks) {
      const action = this.decideFor(task);
      report.push({ task: label(task), action });
      if (action.kind === "none" || this.d.config.dryRun) continue;
      try {
        await this.apply(task, action, agents);
      } catch (err) {
        console.error(`[orchestrator] ${label(task)} ${action.kind} failed:`, err);
        await hub.log({ title: `Orchestrator error on ${label(task)}`, kind: "Error", details: String(err).slice(0, 1500), taskId: task.id }).catch(() => {});
      }
      store.save();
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
    const woken = s.woken[task.id]?.agentId === task.agentIds[0] || Boolean(s.approvalNotified[task.id]);
    return decide(task, {
      now: this.now(),
      hopLimit: this.d.config.hopLimit,
      maxAttempts: this.d.config.maxAttempts,
      woken,
      handled: Boolean(s.handled[task.id]) || spawnedChild,
    });
  }

  private async apply(task: Task, action: Action, agents: Agent[]): Promise<void> {
    const { hub, notifier, store, config } = this.d;
    const s = store.state;
    const at = this.now().toISOString();

    switch (action.kind) {
      case "route": {
        const decision = await route(task, agents, {
          exclude: s.exclude[task.id],
          wake: config.agentWake,
          tiebreak: config.openRouterApiKey ? openRouterTiebreak(config.openRouterApiKey, config.routerModel) : undefined,
        });
        if (!decision.agent) return this.escalate(task, decision.explanation);
        const hopCount = task.hopCount + 1;
        await hub.updateTask(task.id, { agentId: decision.agent.id, hopCount });
        await hub.log({ title: `Routed ${label(task)} to ${decision.agent.name}`, kind: "Finding", details: decision.explanation, taskId: task.id, agentId: decision.agent.id });
        return this.wake({ ...task, agentIds: [decision.agent.id], hopCount });
      }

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

  private async wake(task: Task): Promise<void> {
    const { hub, store, config, notifier } = this.d;
    const agent = this.agentsById.get(task.agentIds[0] ?? "");
    if (!agent) return this.escalate(task, "assigned agent not found in the Agents database");

    const res = await wakeAgent(agent, task, config.agentWake[agent.name], this.d.wake);
    store.state.woken[task.id] = { agentId: agent.id, at: this.now().toISOString() };
    if (!res.ok) {
      await hub.log({ title: `Could not wake ${agent.name}`, kind: "Error", details: `${label(task)}: ${res.detail}`, taskId: task.id, agentId: agent.id });
      await notifier.send(`Couldn't wake ${agent.name} for ${label(task)} (${res.detail}). ${task.url}`);
      return;
    }
    await hub.updateTask(task.id, { claimedAt: this.now().toISOString() });
    if (res.result) {
      // In-process agent (headless Claude Code): write back on its behalf. The next tick
      // sees the Outcome and runs the feedback loop as for any other agent.
      await hub.writeResult(task.id, res.result.text, res.result.outcome);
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
    await this.d.hub.updateTask(parentId, { status });
    this.d.store.state.handled[parentId] = { action: `settled-by:${task.id}`, at: this.now().toISOString() };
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
