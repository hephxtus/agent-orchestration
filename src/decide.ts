/**
 * Client for OpenRouter's Decisions API (alpha) and the Jev decision model.
 * POST https://openrouter.ai/api/alpha/decisions
 * The API is alpha, so everything about its shape lives in this file.
 */

export type Question =
  | { type: "choice"; criteria: Record<string, string>; instructions?: string }
  | { type: "score"; criteria: string[]; instructions?: string }
  | { type: "noul"; criteria?: { true: string; false: string }; instructions?: string };

export type Answer =
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence?: number }
  | { type: "score"; score: number; probabilities?: Record<string, number>; confidence?: number }
  | { type: "noul"; noul: number; confidence?: number }
  | { type: "refusal" };

export interface DecisionResult {
  answers: Record<string, Answer | undefined>;
  cost: number | null;
  model: string;
}

export interface DecideClient {
  decide(state: unknown, questions: Record<string, Question>, opts?: { zdr?: boolean }): Promise<DecisionResult>;
}

export class DecisionsApiError extends Error {}

export function makeDecideClient(opts: { apiKey: string; model: string; timeoutMs?: number; fetch?: typeof fetch }): DecideClient {
  const f = opts.fetch ?? fetch;
  return {
    async decide(state, questions, o = {}) {
      let res: Response;
      try {
        res = await f("https://openrouter.ai/api/alpha/decisions", {
          method: "POST",
          headers: { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: opts.model,
            state,
            questions,
            // Personal data: only Zero Data Retention endpoints; fail rather than fall back elsewhere.
            ...(o.zdr ? { provider: { zdr: true, data_collection: "deny" } } : {}),
          }),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
        });
      } catch (err) {
        throw new DecisionsApiError(`decisions request failed: ${String(err)}`);
      }
      const json = (await res.json().catch(() => null)) as any;
      if (!res.ok || !json?.answers) {
        throw new DecisionsApiError(`decisions HTTP ${res.status}: ${json?.error?.message ?? "no answers"}`);
      }
      return { answers: json.answers, cost: json.usage?.cost ?? null, model: json.model ?? opts.model };
    },
  };
}

// Typed readers: a refusal, missing key or wrong type is "unanswered" (null), never "no".
export function choiceOf(a: Answer | undefined): { choice: string; confidence: number } | null {
  if (a?.type !== "choice" || typeof a.choice !== "string") return null;
  const conf = a.confidence ?? a.probabilities?.[a.choice] ?? 0;
  return { choice: a.choice, confidence: conf };
}
export function noulOf(a: Answer | undefined): number | null {
  return a?.type === "noul" && typeof a.noul === "number" ? a.noul : null;
}
export function scoreOf(a: Answer | undefined): number | null {
  return a?.type === "score" && typeof a.score === "number" ? a.score : null;
}
