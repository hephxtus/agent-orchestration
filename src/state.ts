import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import type { Assessment } from "./assess.ts";

/** Local bookkeeping only: Notion stays the source of truth for tasks. */
export interface State {
  lastPoll: string | null;
  /** taskId -> agentId woken for it */
  woken: Record<string, { agentId: string; at: string }>;
  /** taskId -> what the orchestrator did with its outcome (retry/reroute/escalate/status) */
  handled: Record<string, { action: string; at: string }>;
  /** taskId -> agent ids that must not be picked (previous attempts up the chain) */
  exclude: Record<string, string[]>;
  /** taskIds Joe has been told are waiting for approval */
  approvalNotified: Record<string, string>;
  /** taskId -> refinement rounds so far (inherited by sub-tasks and rewrites) */
  refinements: Record<string, number>;
  /** taskIds Jev flagged as risky (once Joe unticks approval, they are not re-flagged) */
  riskFlagged: Record<string, string>;
  /** taskId -> how many splits it sits under (0 top-level, 1 a split piece, ...). Follow-ups inherit it. */
  splitDepth?: Record<string, number>;
  /** split parent -> its sub-task ids */
  splits: Record<string, string[]>;
  /** taskId -> Jev routing hints, for the wake */
  hints: Record<string, { workKind: string | null; difficulty: string | null }>;
  /** taskId -> A2A task the agent is running for it, polled with GetTask */
  a2a: Record<string, { agentName: string; a2aTaskId: string; since: string }>;
  /** taskIds flagged as worked on by an agent the orchestrator never woke */
  flagged: Record<string, string>;
  /** service -> when Joe was told it looked unhealthy (cleared when it recovers) */
  unhealthy: Record<string, { since: string; detail: string }>;
  lastHealthSweep?: string;
  /** Discord message ids already used to approve or deny, so one message can't be replayed */
  usedApprovals: Record<string, string>;
  /** taskId -> when Joe was reminded about a pending approval */
  approvalReminded: Record<string, string>;
  /** taskId -> id of the top task of its tree (only follow-ups are recorded; a top task maps to itself) */
  roots: Record<string, string>;
  /** top task id -> budget and progress of its whole tree */
  trees: Record<string, TreeState>;
  /** taskId -> Jev's assessment of the agent's report (failed = Jev errored, agent's Outcome used) */
  assessments: Record<string, Assessment & { at: string; failed?: boolean }>;
  /** agent id pair "a|b" -> times Jev couldn't choose between them (Joe told on the first) */
  overlaps?: Record<string, { count: number; lastTask: string; at: string }>;
  /** notices not yet delivered to Joe (kept across restarts) */
  outbox: { message: string; since: number }[];
}

export interface TreeState {
  /** Follow-up tasks (retries, reroutes, split sub-tasks, stages) created in the tree. */
  tasks: number;
  /** Continuation stages created. */
  stages: number;
  startedAt: string;
  /** Rounds in a row that made no progress (same result, or Jev says no closer). */
  noProgress: number;
  lastResultHash?: string;
  /** What was missing when the last stage was created. */
  lastGap?: string;
}

const EMPTY: State = { lastPoll: null, woken: {}, handled: {}, exclude: {}, approvalNotified: {}, refinements: {}, riskFlagged: {}, splits: {}, hints: {}, a2a: {}, flagged: {}, unhealthy: {}, usedApprovals: {}, approvalReminded: {}, roots: {}, trees: {}, assessments: {}, outbox: [] };

export class StateStore {
  state: State;
  constructor(private path: string) {
    this.state = existsSync(path) ? { ...structuredClone(EMPTY), ...JSON.parse(readFileSync(path, "utf8")) } : structuredClone(EMPTY);
  }
  save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.path);
  }
}

export class MemoryStateStore extends StateStore {
  constructor() {
    super("__memory__/never-written.json");
  }
  override save(): void {}
}
