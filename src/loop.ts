import type { Task, TaskStatus } from "./types.ts";
import { COMPLETE_STATUSES } from "./types.ts";

/**
 * The feedback loop as a pure function: given a task's current state, what should the
 * orchestrator do next? Side effects happen in orchestrator.ts.
 *
 * Retry and reroute create a CHILD task (Parent task = this one) rather than clearing
 * Outcome, because agents skip any task whose Outcome is already filled (Agent Hub rule 8)
 * and the history stays readable.
 */
export type Action =
  | { kind: "none"; why: string }
  | { kind: "hold-for-approval" }
  | { kind: "route" } // pick an agent, set Agent, wake
  | { kind: "wake" } // agent set, not yet woken
  | { kind: "set-status"; status: TaskStatus; notify: boolean; why: string }
  | { kind: "retry"; why: string } // same agent, new child, attempts+1
  | { kind: "reroute"; why: string } // different agent, new child, hop+1
  | { kind: "escalate"; why: string }; // stop and ask Joe

export interface LoopContext {
  now: Date;
  hopLimit: number;
  maxAttempts: number;
  /** Has the orchestrator already woken the current agent for this task? */
  woken: boolean;
  /** Has Joe already been asked to approve this task? */
  approvalNotified?: boolean;
  /** Has this task already been handled (child spawned / escalated)? */
  handled: boolean;
  /** Was a retry / reroute / split child created from it? Then the children carry the work. */
  spawned?: boolean;
}

const ACTIVE: readonly TaskStatus[] = ["Queued", "Claimed", "In progress"];

export function decide(task: Task, ctx: LoopContext): Action {
  // 0. A later Done supersedes an earlier Needs input / Failed: the agent (or Joe) finished it
  //    after the status was set, e.g. Joe answered and the agent completed the task.
  if (task.outcome === "Done" && (task.status === "Needs input" || task.status === "Failed") && !ctx.spawned) {
    return { kind: "set-status", status: "Done", notify: true, why: `agent reported Done after ${task.status}` };
  }
  if (COMPLETE_STATUSES.includes(task.status)) return { kind: "none", why: "complete" };
  if (ctx.handled) return { kind: "none", why: "already handled" };

  // 1. Agent has reported back.
  if (task.outcome && ACTIVE.includes(task.status)) {
    // Out of scope: never retry with the same agent; try another (within the hop limit).
    if ((task.outcome === "Blocked" || task.outcome === "Failed") && /^\s*OUT OF SCOPE\b/i.test(task.result)) {
      if (task.hopCount + 1 >= ctx.hopLimit) return { kind: "escalate", why: `out of scope for that agent and hop limit (${ctx.hopLimit}) reached` };
      return { kind: "reroute", why: "agent says the task is out of its scope" };
    }
    switch (task.outcome) {
      case "Done":
        return { kind: "set-status", status: "Done", notify: true, why: "agent reported Done" };
      case "Needs input":
        return { kind: "set-status", status: "Needs input", notify: true, why: "agent needs Joe's input" };
      case "Blocked":
        if (task.hopCount + 1 >= ctx.hopLimit) return { kind: "escalate", why: `blocked and hop limit (${ctx.hopLimit}) reached` };
        return { kind: "reroute", why: "agent is blocked" };
      case "Failed":
        if (task.attempts + 1 < ctx.maxAttempts) return { kind: "retry", why: "agent failed; retrying" };
        if (task.hopCount + 1 >= ctx.hopLimit) return { kind: "escalate", why: "failed, out of attempts and hops" };
        return { kind: "reroute", why: "agent failed after max attempts" };
    }
  }

  // 2. Waiting states need nothing from the orchestrator until Joe acts.
  if (task.status === "Needs input" || task.status === "Blocked") return { kind: "none", why: `waiting (${task.status})` };

  // 3. Approval gate: never wake an agent on a task Joe must approve.
  if (task.needsApproval) return ctx.approvalNotified ? { kind: "none", why: "approval pending" } : { kind: "hold-for-approval" };

  // 4. Deadline.
  if (task.deadline && new Date(task.deadline) < ctx.now && !task.outcome) {
    return { kind: "set-status", status: "Expired", notify: true, why: "deadline passed with no outcome" };
  }

  // 5. Dispatch.
  if (task.status === "Queued") {
    if (task.agentIds.length === 0) {
      if (task.hopCount >= ctx.hopLimit) return { kind: "escalate", why: `hop limit (${ctx.hopLimit}) reached` };
      return { kind: "route" };
    }
    if (!ctx.woken) return { kind: "wake" };
  }
  return { kind: "none", why: "waiting for agent" };
}
