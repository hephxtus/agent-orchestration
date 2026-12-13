import type { Task, TaskStatus } from "./types.ts";
import { COMPLETE_STATUSES } from "./types.ts";
import type { AssessedStatus } from "./assess.ts";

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
  | { kind: "assess" } // agent reported back: Jev reads the report and picks the status
  | { kind: "continue"; why: string; next: string } // partly done: new child for the next stage
  | { kind: "escalate"; why: string }; // stop and ask Joe

/** Budget shared by a whole task tree (the original task plus every retry, reroute, split and stage). */
export interface TreeBudget {
  /** Child tasks created anywhere in the tree so far. */
  tasks: number;
  /** Continuation stages created so far. */
  stages: number;
  maxTasks: number;
  maxStages: number;
  /** The tree has run longer than its time limit. */
  expired: boolean;
}

/** Agents mark unfinished work with a Result starting "PARTIAL:" (and Outcome Done). */
/** The agent's own claim, as a status: its Outcome, with "PARTIAL:" results as partial. */
export function reportedStatus(task: Task): AssessedStatus {
  switch (task.outcome) {
    case "Done":
      return isPartial(task.result) ? "partial" : "done";
    case "Needs input":
      return "needs_input";
    case "Blocked":
      return "blocked";
    default:
      return "failed";
  }
}

export function isPartial(result: string): boolean {
  return /^\s*PARTIAL\b/i.test(result);
}

/** The "NEXT:" line of a partial result, or the whole result after "PARTIAL:". */
export function nextStep(result: string): string {
  const m = result.match(/^\s*NEXT:\s*(.+)$/im);
  if (m) return m[1]!.trim().slice(0, 1000);
  return result.replace(/^\s*PARTIAL:?\s*/i, "").trim().slice(0, 1000);
}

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
  /** The orchestrator stopped this task (escalated, or Jev said Needs input) while its Outcome
   *  was already Done. That Done is not a fresh one, so rule 0 skips it. */
  stoppedOnDone?: boolean;
  /** Jev is configured to assess agent reports. */
  canAssess?: boolean;
  /** Jev's assessment of this task's report, once asked. */
  assessment?: { status: AssessedStatus; confidence: number; missing: string } | null;
  /** Below this confidence, Jev's pick is ignored and the agent's own Outcome stands. */
  minConfidence?: number;
  /** The whole tree's budget; absent = no tree-wide caps (old behaviour). */
  tree?: TreeBudget;
}

/** Why the tree may not grow any more, or null. Stages are only counted for continuations. */
export function treeLimit(tree: TreeBudget | undefined, forStage = false): string | null {
  if (!tree) return null;
  if (tree.expired) return "the task has run past its time limit";
  if (tree.tasks >= tree.maxTasks) return `the task tree already has ${tree.tasks} follow-up tasks (limit ${tree.maxTasks})`;
  if (forStage && tree.stages >= tree.maxStages) return `already ${tree.stages} continuation stages (limit ${tree.maxStages})`;
  return null;
}

function continueOrEscalate(ctx: LoopContext, why: string, next: string): Action {
  const limit = treeLimit(ctx.tree, true);
  if (limit) return { kind: "escalate", why: `${why}, but ${limit}. Still to do: ${next}` };
  return { kind: "continue", why, next };
}

const ACTIVE: readonly TaskStatus[] = ["Queued", "Claimed", "In progress"];

export function decide(task: Task, ctx: LoopContext): Action {
  // 0. A later Done supersedes an earlier Needs input / Failed: the agent (or Joe) finished it
  //    after the status was set, e.g. Joe answered and the agent completed the task.
  if (task.outcome === "Done" && (task.status === "Needs input" || task.status === "Failed") && !ctx.spawned && !ctx.stoppedOnDone) {
    return { kind: "set-status", status: "Done", notify: true, why: `agent reported Done after ${task.status}` };
  }
  if (COMPLETE_STATUSES.includes(task.status)) return { kind: "none", why: "complete" };
  if (ctx.handled) return { kind: "none", why: "already handled" };

  // 1. Agent has reported back.
  if (task.outcome && ACTIVE.includes(task.status)) {
    const reported = reportedStatus(task);
    // Out of scope: never retry with the same agent; try another (within the hop limit).
    const outOfScope = (reported === "blocked" || reported === "failed") && /^\s*OUT OF SCOPE\b/i.test(task.result);
    // An agent asking Joe is never overridden: it may be asking for an approval.
    if (reported !== "needs_input" && !outOfScope && ctx.canAssess && !ctx.assessment) return { kind: "assess" };
    const a = ctx.assessment;
    const jevSure = Boolean(a && a.confidence >= (ctx.minConfidence ?? 0.6));
    const status: AssessedStatus = outOfScope ? "blocked" : reported === "needs_input" || !jevSure ? reported : a!.status;
    const by = status === reported && !jevSure ? "agent reported" : "Jev assessed";

    switch (status) {
      case "done":
        return { kind: "set-status", status: "Done", notify: true, why: `${by} Done` };
      case "needs_input":
        return { kind: "set-status", status: "Needs input", notify: true, why: `${by} it needs Joe's input` };
      case "partial": {
        const next = jevSure && a!.status === "partial" ? a!.missing || nextStep(task.result) : nextStep(task.result) || a?.missing || "";
        return continueOrEscalate(ctx, `${by} the task partly done`, next);
      }
      case "blocked": {
        const why = outOfScope ? "out of scope for that agent" : `${by} Blocked`;
        if (task.hopCount + 1 >= ctx.hopLimit) return { kind: "escalate", why: `${why} and hop limit (${ctx.hopLimit}) reached` };
        const limit = treeLimit(ctx.tree);
        if (limit) return { kind: "escalate", why: `${why} and ${limit}` };
        return { kind: "reroute", why: outOfScope ? "agent says the task is out of its scope" : "agent is blocked" };
      }
      case "failed": {
        const limit = treeLimit(ctx.tree);
        if (limit) return { kind: "escalate", why: `${by} Failed and ${limit}` };
        if (task.attempts + 1 < ctx.maxAttempts) return { kind: "retry", why: "agent failed; retrying" };
        if (task.hopCount + 1 >= ctx.hopLimit) return { kind: "escalate", why: "failed, out of attempts and hops" };
        return { kind: "reroute", why: "agent failed after max attempts" };
      }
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
