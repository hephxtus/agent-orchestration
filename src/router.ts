import type { Agent, Task, Latency } from "./types.ts";
import type { AgentWakeConfig } from "./config.ts";

/**
 * Capability-based router.
 * 1. Hard filters: data sensitivity, excluded agents, agents we cannot wake.
 * 2. Score: overlap between the task text and the agent's "Good at" / "Can reach",
 *    plus a latency bonus.
 * 3. Used only when the Jev Decisions API is unavailable (see classify.ts).
 */

export interface RouteOptions {
  /** Agents that already tried this task (excluded on reroute). */
  exclude?: string[];
  wake: Record<string, AgentWakeConfig>;

}

export interface ScoredAgent {
  agent: Agent;
  score: number;
  reasons: string[];
}

export interface RouteDecision {
  agent: Agent | null;
  ranked: ScoredAgent[];
  explanation: string;
}

const STOPWORDS = new Set(
  "a an and are as at be by for from has have in into is it its of on or that the this to was were will with your you our we i me my do does can not no".split(" "),
);

export function tokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9+#.\s-]/g, " ")
      .split(/\s+/)
      .map((t) => t.replace(/^[.-]+|[.-]+$/g, ""))
      .filter((t) => t.length > 2 && !STOPWORDS.has(t))
      .map(stem),
  );
}

function stem(word: string): string {
  return word.replace(/(ing|ers|er|es|s|ed)$/, "");
}

const PERSONAL_PATTERNS: RegExp[] = [
  /[\w.+-]+@[\w-]+\.[\w.]+/, // email
  /\+?\d[\d\s()-]{7,}\d/, // phone-ish
  /\b(address|passport|bank|account number|iban|salary|medical|health|diagnos|tax|ird|date of birth|dob)\b/i,
];

/** Conservative: true if the task text looks like it carries personal data. */
export function looksPersonal(text: string): boolean {
  return PERSONAL_PATTERNS.some((re) => re.test(text));
}

const LATENCY_SCORE: Record<Latency, number> = { Seconds: 1.5, Minutes: 1, Hours: 0 };

export function canWake(agent: Agent, wake: Record<string, AgentWakeConfig>): boolean {
  const cfg = wake[agent.name];
  if (cfg) return cfg.adapter === "schedule" || Boolean(cfg.url) || cfg.adapter === "claude-cli";
  // No explicit config: only schedule-only agents work (they poll their own queue).
  return agent.wakeMethod === "Schedule only";
}

export function scoreAgents(task: Task, agents: Agent[], opts: RouteOptions): ScoredAgent[] {
  const text = `${task.name}\n${task.successCriteria}`;
  const personal = looksPersonal(text);
  const taskTokens = tokens(text);
  const exclude = new Set(opts.exclude ?? []);

  const out: ScoredAgent[] = [];
  for (const agent of agents) {
    if (exclude.has(agent.id)) continue;
    if (!canWake(agent, opts.wake)) continue;
    if (personal && agent.dataAllowed !== "Anything") continue;
    if (agent.dataAllowed === "Agent Hub only" && /https?:\/\//.test(text) && !/notion/.test(text)) continue;

    const reasons: string[] = [];
    const skillTokens = tokens(`${agent.goodAt} ${agent.canReach}`);
    let overlap = 0;
    for (const t of taskTokens) if (skillTokens.has(t)) overlap++;
    let score = overlap * 2;
    if (overlap) reasons.push(`${overlap} skill match${overlap > 1 ? "es" : ""}`);

    if (agent.typicalResponse) {
      score += LATENCY_SCORE[agent.typicalResponse];
      reasons.push(`responds in ${agent.typicalResponse.toLowerCase()}`);
    }
    if (agent.wakesInstantly) {
      score += 0.5;
      reasons.push("wakes instantly");
    }
    let notFor = 0;
    for (const t of tokens(agent.notFor)) if (taskTokens.has(t)) notFor++;
    if (notFor) {
      score -= notFor * 3;
      reasons.push(`${notFor} out-of-scope match${notFor > 1 ? "es" : ""}`);
    }
    if (!agent.goodAt) {
      score -= 1; // unknown capabilities: only pick when nothing better fits
      reasons.push("capabilities not described");
    }
    out.push({ agent, score, reasons });
  }
  return out.sort((a, b) => b.score - a.score || a.agent.name.localeCompare(b.agent.name));
}

