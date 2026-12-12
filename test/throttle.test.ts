import { describe, it, expect } from "vitest";
import { throttleDecideClient } from "../src/throttle.ts";
import type { DecideClient, DecisionResult } from "../src/decide.ts";

const ok: DecisionResult = { answers: {}, cost: null, model: "m" };

function fakeClient(delayMs: number) {
  let inFlight = 0;
  let peak = 0;
  const starts: number[] = [];
  const client: DecideClient = {
    async decide() {
      starts.push(Date.now());
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, delayMs));
      inFlight--;
      return ok;
    },
  };
  return { client, peak: () => peak, starts };
}

describe("throttleDecideClient", () => {
  it("never runs more than maxConcurrent calls at once", async () => {
    const f = fakeClient(30);
    const t = throttleDecideClient(f.client, { maxConcurrent: 2, minTimeMs: 0 });
    await Promise.all(Array.from({ length: 6 }, () => t.decide("s", {})));
    expect(f.peak()).toBe(2);
  });

  it("spaces call starts by minTimeMs", async () => {
    const f = fakeClient(0);
    const t = throttleDecideClient(f.client, { maxConcurrent: 5, minTimeMs: 60 });
    await Promise.all(Array.from({ length: 3 }, () => t.decide("s", {})));
    const [a, b, c] = f.starts as [number, number, number];
    expect(b - a).toBeGreaterThanOrEqual(55);
    expect(c - b).toBeGreaterThanOrEqual(55);
  });

  it("passes arguments and the result through unchanged", async () => {
    let seen: unknown[] = [];
    const client: DecideClient = {
      async decide(state, questions, o) {
        seen = [state, questions, o];
        return ok;
      },
    };
    const t = throttleDecideClient(client, { maxConcurrent: 1, minTimeMs: 0 });
    const r = await t.decide({ a: 1 }, { q: { type: "noul" } }, { zdr: true });
    expect(r).toBe(ok);
    expect(seen).toEqual([{ a: 1 }, { q: { type: "noul" } }, { zdr: true }]);
  });

  it("propagates errors and keeps the queue moving", async () => {
    const client: DecideClient = {
      async decide(state) {
        if (state === "bad") throw new Error("boom");
        return ok;
      },
    };
    const t = throttleDecideClient(client, { maxConcurrent: 1, minTimeMs: 0 });
    await expect(t.decide("bad", {})).rejects.toThrow("boom");
    await expect(t.decide("good", {})).resolves.toBe(ok);
  });
});
