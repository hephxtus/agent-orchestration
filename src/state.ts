import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from "node:fs";
import { dirname } from "node:path";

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
}

const EMPTY: State = { lastPoll: null, woken: {}, handled: {}, exclude: {}, approvalNotified: {} };

export class StateStore {
  state: State;
  constructor(private path: string) {
    this.state = existsSync(path) ? { ...EMPTY, ...JSON.parse(readFileSync(path, "utf8")) } : structuredClone(EMPTY);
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
