import { describe, it, expect } from "vitest";
import { classify, buildQuestions, routingSignals, taskState, type ClassifyOptions } from "../src/classify.ts";
import { makeDecideClient, DecisionsApiError, type Answer, type DecideClient } from "../src/decide.ts";
import { AGENTS, agent, task } from "./fixtures.ts";

const wake = { "Claude Duet": { adapter: "schedule" as const }, "ChatGPT Dot": { adapter: "schedule" as const } };
// Eligible order from the scorer is [ChatGPT Dot, Claude Duet] -> agent_0 = Dot, agent_1 = Duet.

function jev(answers: Record<string, Answer | undefined>, seen: any[] = []): DecideClient {
  return {
    async decide(state, questions, opts) {
      seen.push({ state, questions, opts });
      return { answers, cost: 0.00004, model: "typesafe/jev-1.14" };
    },
  };
}

const good: Record<string, Answer> = {
  agent: { type: "choice", choice: "agent_1", probabilities: { agent_0: 0.1, agent_1: 0.9 }, confidence: 0.9 },
  work_kind: { type: "choice", choice: "research", probabilities: { research: 0.8 } },
  difficulty: { type: "score", score: 1.2 },
  brief_ok: { type: "noul", noul: 0.9 },
  decompose: { type: "noul", noul: 0.1 },
  risky: { type: "noul", noul: 0.05 },
};

const opts = (j: DecideClient | null, over: Partial<ClassifyOptions> = {}): ClassifyOptions => ({ wake, jev: j, minConfidence: 0.6, ...over });

describe("Jev classification", () => {
  it("assigns the agent Jev picks, with work type and difficulty", async () => {
    const c = await classify(task(), AGENTS, opts(jev(good)));
    expect(c).toMatchObject({ kind: "assign", agent: { name: "Claude Duet" }, meta: { workKind: "research", difficulty: "routine", via: "jev" } });
  });

  it("only offers agents that passed the rule filters", async () => {
    const seen: any[] = [];
    await classify(task(), AGENTS, opts(jev(good, seen)));
    const criteria = seen[0].questions.agent.criteria;
    expect(Object.keys(criteria)).toEqual(["agent_0", "agent_1"]);
    expect(JSON.stringify(criteria)).not.toContain("Hermes");
  });

  it("sends low confidence back for refinement instead of guessing", async () => {
    const c = await classify(task(), AGENTS, opts(jev({ ...good, agent: { type: "choice", choice: "agent_0", probabilities: { agent_0: 0.5 }, confidence: 0.5 } })));
    // Top-level: back to Hermes as a breakdown request.
    expect(c).toMatchObject({ kind: "refine", split: true });
  });

  it("needs a clear lead over the runner-up, and flags overlapping agents", async () => {
    const close = { type: "choice" as const, choice: "agent_0", probabilities: { agent_0: 0.8, agent_1: 0.6 }, confidence: 0.8 };
    const c = await classify(task(), AGENTS, opts(jev({ ...good, agent: close }), { minConfidence: 0.75 }));
    expect(c.kind).toBe("refine");
    expect((c as any).explanation).toMatch(/leads .* by only 0\.20 < 0\.25/);
    expect((c as any).overlap?.map((a: any) => a.id)).toHaveLength(2);
    const clear = { ...close, probabilities: { agent_0: 0.8, agent_1: 0.1 } };
    expect((await classify(task(), AGENTS, opts(jev({ ...good, agent: clear }), { minConfidence: 0.75 }))).kind).toBe("assign");
  });

  it("rejects a pick outside the offered set", async () => {
    const c = await classify(task(), AGENTS, opts(jev({ ...good, agent: { type: "choice", choice: "agent_9", probabilities: {}, confidence: 0.99 } })));
    expect(c.kind).toBe("refine");
  });

  it("treats a refused agent question as not confident", async () => {
    const c = await classify(task(), AGENTS, opts(jev({ ...good, agent: { type: "refusal" } })));
    expect(c.kind).toBe("refine");
  });

  it("asks for a split when Jev says decompose", async () => {
    const c = await classify(task(), AGENTS, opts(jev({ ...good, decompose: { type: "noul", noul: 0.8 } })));
    expect(c).toMatchObject({ kind: "refine", split: true });
  });

  it("refines an unclear brief", async () => {
    const c = await classify(task(), AGENTS, opts(jev({ ...good, brief_ok: { type: "noul", noul: 0.2 } })));
    expect(c).toMatchObject({ kind: "refine", split: false });
  });

  it("holds risky work for approval, failing closed when risk is unanswered", async () => {
    expect((await classify(task(), AGENTS, opts(jev({ ...good, risky: { type: "noul", noul: 0.7 } })))).kind).toBe("needs-approval");
    expect((await classify(task(), AGENTS, opts(jev({ ...good, risky: { type: "refusal" } })))).kind).toBe("needs-approval");
  });

  it("doesn't re-flag risk once Joe approved", async () => {
    const c = await classify(task(), AGENTS, opts(jev({ ...good, risky: { type: "noul", noul: 0.9 } }), { riskApproved: true }));
    expect(c.kind).toBe("assign");
  });

  it("falls back to the keyword scorer when the API errors", async () => {
    const broken: DecideClient = { decide: async () => { throw new DecisionsApiError("decisions HTTP 503"); } };
    const c = await classify(task(), AGENTS, opts(broken));
    expect(c).toMatchObject({ kind: "assign", agent: { name: "ChatGPT Dot" }, meta: { via: "fallback" } });
  });

  it("pins personal data to ZDR endpoints", async () => {
    const seen: any[] = [];
    await classify(task({ name: "Email sam@example.com" }), AGENTS, opts(jev(good, seen)));
    expect(seen[0].opts).toEqual({ zdr: true });
  });

  it("skips the agent question when only one agent is eligible", () => {
    expect(buildQuestions([AGENTS[0]!]).agent).toBeUndefined();
    expect(Object.keys(buildQuestions(AGENTS))).toContain("agent");
  });
});

describe("Decisions API client", () => {
  it("posts model, state, questions and ZDR provider prefs", async () => {
    let sent: any;
    const f = (async (_u: any, init: any) => {
      sent = JSON.parse(init.body);
      return new Response(JSON.stringify({ model: "typesafe/jev-1.14", answers: { x: { type: "noul", noul: 1 } }, usage: { cost: 0.1 } }), { status: 200 });
    }) as typeof fetch;
    const r = await makeDecideClient({ apiKey: "k", model: "typesafe/jev-1.14", fetch: f }).decide({ a: 1 }, { x: { type: "noul" } }, { zdr: true });
    expect(sent).toMatchObject({ model: "typesafe/jev-1.14", state: { a: 1 }, provider: { zdr: true } });
    expect(r.cost).toBe(0.1);
  });

  it("turns HTTP errors into DecisionsApiError", async () => {
    const f = (async () => new Response(JSON.stringify({ error: { code: 402, message: "Insufficient credits" } }), { status: 402 })) as typeof fetch;
    await expect(makeDecideClient({ apiKey: "k", model: "m", fetch: f }).decide("s", {})).rejects.toThrow("Insufficient credits");
  });
});

describe("sub-tasks", () => {
  it("never re-splits a sub-task, and sends an unclear owner back to be rewritten", async () => {
    const { classify } = await import("../src/classify.ts");
    const agents = [agent({ id: "a", name: "A", goodAt: "research" }), agent({ id: "b", name: "B", goodAt: "code" })];
    const jev = {
      decide: async () => ({ cost: 0, model: "jev", answers: {
        work_kind: { type: "choice", choice: "research", probabilities: {}, confidence: 0.9 },
        difficulty: { type: "score", score: 0.4 },
        brief_ok: { type: "noul", noul: 0.8 },
        decompose: { type: "noul", noul: 0.9 },
        risky: { type: "noul", noul: 0.05 },
        agent: { type: "choice", choice: "agent_0", probabilities: { agent_0: 0.34 }, confidence: 0.34 },
      } }),
    } as any;
    const base = { wake: {}, jev, minConfidence: 0.6 };
    expect((await classify(task({ name: "Compare NZ plans" }), agents, base)).kind).toBe("refine");
    const sub = await classify(task({ name: "Compare NZ plans" }), agents, { ...base, isSubtask: true });
    // Sub-tasks meet the same bar: no "best fit" below the threshold, and never split again.
    expect(sub).toMatchObject({ kind: "refine", split: false });
  });
});

describe("routing signals and split depth", () => {
  it("marks urgent tasks and gives Jev the deadline, urgency and blocking facts", () => {
    const now = new Date("2026-12-14T00:00:00Z");
    expect(routingSignals(task({ name: "URGENT: find a plumber" }), { blocksOthers: false, now }).urgent).toBe(true);
    expect(routingSignals(task({ deadline: "2026-12-14T10:00:00Z" }), { blocksOthers: false, now }).urgent).toBe(true);
    expect(routingSignals(task({ deadline: "2026-12-20" }), { blocksOthers: false, now }).urgent).toBe(false);
    const st = taskState(task({ deadline: "2026-12-20" }), undefined, routingSignals(task({ deadline: "2026-12-20" }), { blocksOthers: true, now }));
    expect(st).toMatchObject({ deadline: "2026-12-20", urgent: "no", blocks_other_tasks: "yes: another task is waiting for this one" });
  });
  it("compares the pick and the runner-up on the same probability scale", async () => {
    // Jev's confidence field says 0.9, but its probabilities put the runner-up ahead.
    const odd = { type: "choice" as const, choice: "agent_0", probabilities: { agent_0: 0.36, agent_1: 0.39 }, confidence: 0.9 };
    const c = await classify(task(), AGENTS, opts(jev({ ...good, agent: odd }), { minConfidence: 0.75 }));
    expect(c.kind).toBe("refine");
    expect((c as any).explanation).toContain("confidence 0.36");
  });
  it("lets a split piece be broken down once more, then only rewritten", async () => {
    const splitty = { ...good, decompose: { type: "noul" as const, noul: 0.82 } };
    expect(await classify(task(), AGENTS, opts(jev(splitty), { isSubtask: true, canSplit: true }))).toMatchObject({ kind: "refine", split: true });
    const deep = await classify(task(), AGENTS, opts(jev({ ...splitty, agent: { type: "choice", choice: "agent_1", probabilities: { agent_1: 0.3 }, confidence: 0.3 } }), { isSubtask: true, canSplit: false }));
    expect(deep).toMatchObject({ kind: "refine", split: false });
  });
});
