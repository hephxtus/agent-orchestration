// Domain model mirroring the Notion Agent Hub databases.

export type TaskStatus =
  | "Queued"
  | "Claimed"
  | "In progress"
  | "Needs input"
  | "Blocked"
  | "Done"
  | "Failed"
  | "Expired";

export type Outcome = "Done" | "Needs input" | "Blocked" | "Failed";

export const COMPLETE_STATUSES: readonly TaskStatus[] = ["Done", "Failed", "Expired"];

export interface Task {
  id: string;
  url: string;
  taskId: number | null; // the "Task ID" auto-increment
  name: string;
  status: TaskStatus;
  outcome: Outcome | null;
  result: string;
  successCriteria: string;
  agentIds: string[];
  parentIds: string[];
  subTaskIds: string[];
  hopCount: number;
  attempts: number;
  needsApproval: boolean;
  deadline: string | null;
  createdTime: string;
  lastEditedTime: string;
}

export type WakeMethod =
  | "Webhook"
  | "A2A"
  | "MCP Events (Cloudflare Worker)"
  | "Claude Code /fire API"
  | "Schedule only";

export type Latency = "Seconds" | "Minutes" | "Hours";
export type DataAllowed = "Anything" | "No personal data" | "Agent Hub only";

export interface Agent {
  id: string;
  name: string;
  wakeMethod: WakeMethod | null;
  wakesInstantly: boolean;
  typicalResponse: Latency | null;
  dataAllowed: DataAllowed | null;
  goodAt: string;
  /** Out of scope: work this agent should not be given (Agents DB "Not for"). */
  notFor: string;
  canReach: string;
  notes: string;
}

export type LogKind = "Finding" | "Question" | "Suggested change" | "Error" | "Onboarding request";
