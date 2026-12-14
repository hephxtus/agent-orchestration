import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

/** Per-agent wake settings. Lives in agents.config.json (no secrets: only env var NAMES). */
export interface AgentWakeConfig {
  /** Overrides the Agents DB "Wake method" for how we actually wake it. */
  adapter: "webhook" | "a2a" | "claude-fire" | "claude-cli" | "schedule";
  url?: string;
  /** Name of the env var holding a bearer token / secret for this agent. */
  tokenEnv?: string;
  /** claude-cli only: extra CLI args, e.g. ["--model", "sonnet"]. */
  args?: string[];
  /** claude-cli only: max seconds before the run is killed. */
  timeoutSec?: number;
  /** Optional model per Jev difficulty, passed to the agent as metadata.model, e.g.
   *  {"trivial":"anthropic/claude-haiku-5.5","hard":"claude-cli"}. */
  models?: Partial<Record<"trivial" | "routine" | "hard" | "expert", string>>;
}

export interface Config {
  notionToken: string;
  tasksDataSourceId: string;
  agentsDataSourceId: string;
  logDataSourceId: string;
  pollIntervalMs: number;
  hopLimit: number;
  maxAttempts: number;
  stateFile: string;
  discordWebhookUrl: string | null;
  openRouterApiKey: string | null;
  /** Only set when Joe chooses to let the orchestrator mint restart tokens after his Notion approval. */
  brokerApprovalSecret?: string | null;
  jevModel: string;
  jevMinConfidence: number;
  /** Jev's pick must lead the runner-up agent by this much (default 0.25). */
  jevMinMargin?: number;
  /** Confidence needed for Jev's status pick on an agent report (default 0.6). */
  jevAssessMinConfidence?: number;
  maxRefinements: number;
  /** OpenRouter model for the refiner, a direct call that rewrites or splits unclear tasks. */
  refinerModel?: string;
  /** Refiner reasoning effort for rewrites, and for splits (default low for both). */
  refinerEffort?: Effort;
  refinerSplitEffort?: Effort;
  /** Kimi agent's /ask endpoint, for the refiner's ask_kimi tool. Token in KIMI_A2A_TOKEN. Null = no tool. */
  kimiAskUrl?: string | null;
  /** Agents DB name of the agent that gets one-way task notices (the Discord-facing Hermes). */
  noticeAgent: string;
  /** Jev reads every agent report and picks the status (default true; needs OPENROUTER_API_KEY). */
  assessResults?: boolean;
  /** Most follow-up tasks (retries, reroutes, sub-tasks, stages) one request may create. */
  maxTreeTasks?: number;
  /** Most continuation stages one request may create. */
  maxStages?: number;
  /** Hours a request may run, from its creation, before follow-ups stop and Joe is asked. */
  treeHours?: number;
  agentWake: Record<string, AgentWakeConfig>;
  dryRun: boolean;
}

const DEFAULTS = {
  // Agent Hub data sources (Notion "collection://" ids).
  tasks: "434f1b97-e24b-81a6-924c-000b9b05c694",
  agents: "434f1b97-e24b-81f0-a705-000b5ea63fff",
  log: "434f1b97-e24b-814c-9a7e-000b3dd735dc",
};

export type Effort = "minimal" | "low" | "medium" | "high";

function effort(name: string, fallback: Effort): Effort {
  const raw = (process.env[name] ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  if (["minimal", "low", "medium", "high"].includes(raw)) return raw as Effort;
  throw new Error(`${name} must be minimal, low, medium or high`);
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) throw new Error(`${name} must be an integer`);
  return n;
}

export function loadAgentWakeConfig(path = resolve("agents.config.json")): Record<string, AgentWakeConfig> {
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, AgentWakeConfig>;
}

export function loadConfig(opts: { dryRun?: boolean } = {}): Config {
  const notionToken = process.env.NOTION_TOKEN ?? "";
  if (!notionToken) throw new Error("NOTION_TOKEN is not set (add it to .env)");
  return {
    notionToken,
    tasksDataSourceId: process.env.NOTION_TASKS_DS ?? DEFAULTS.tasks,
    agentsDataSourceId: process.env.NOTION_AGENTS_DS ?? DEFAULTS.agents,
    logDataSourceId: process.env.NOTION_LOG_DS ?? DEFAULTS.log,
    pollIntervalMs: int("POLL_INTERVAL_SEC", 45) * 1000,
    hopLimit: int("HOP_LIMIT", 5),
    maxAttempts: int("MAX_ATTEMPTS", 2),
    stateFile: process.env.STATE_FILE ?? resolve("data", "state.json"),
    discordWebhookUrl: process.env.DISCORD_WEBHOOK_URL || null,
    openRouterApiKey: process.env.OPENROUTER_API_KEY || null,
    brokerApprovalSecret: process.env.BROKER_APPROVAL_SECRET || null,
    jevModel: process.env.JEV_MODEL ?? "typesafe/jev-1.14",
    jevMinConfidence: Number(process.env.JEV_MIN_CONFIDENCE ?? "0.75"),
    jevMinMargin: Number(process.env.JEV_MIN_MARGIN ?? "0.25"),
    jevAssessMinConfidence: Number(process.env.JEV_ASSESS_MIN_CONFIDENCE ?? "0.6"),
    maxRefinements: int("MAX_REFINEMENTS", 3),
    refinerModel: process.env.REFINER_MODEL || "moonshotai/kimi-k3.1-pro",
    refinerEffort: effort("REFINER_EFFORT", "low"),
    refinerSplitEffort: effort("REFINER_SPLIT_EFFORT", "low"),
    kimiAskUrl: process.env.KIMI_ASK_URL || null,
    noticeAgent: process.env.NOTICE_AGENT ?? "Hermes",
    assessResults: !["0", "false", "no"].includes((process.env.ASSESS_RESULTS ?? "").toLowerCase()),
    maxTreeTasks: int("MAX_TREE_TASKS", 12),
    maxStages: int("MAX_STAGES", 5),
    treeHours: int("TREE_HOURS", 24),
    agentWake: loadAgentWakeConfig(),
    dryRun: opts.dryRun ?? false,
  };
}
