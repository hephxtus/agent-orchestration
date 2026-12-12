import Bottleneck from "bottleneck";
import type { DecideClient, DecisionResult, Question } from "./decide.ts";

export interface ThrottleOptions {
  /** Max Jev calls in flight at once. */
  maxConcurrent: number;
  /** Minimum gap in ms between the starts of consecutive Jev calls. */
  minTimeMs: number;
}

/**
 * Wraps a DecideClient so outbound Jev calls go through a Bottleneck limiter.
 * Calls beyond the limit queue up instead of hammering the Decisions API.
 */
export function throttleDecideClient(
  client: DecideClient,
  opts: ThrottleOptions,
): DecideClient & { limiter: Bottleneck } {
  const limiter = new Bottleneck({
    maxConcurrent: opts.maxConcurrent,
    minTime: opts.minTimeMs,
  });
  return {
    limiter,
    decide(state: unknown, questions: Record<string, Question>, o?: { zdr?: boolean }): Promise<DecisionResult> {
      return limiter.schedule(() => client.decide(state, questions, o));
    },
  };
}
