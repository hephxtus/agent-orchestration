import { describe, it, expect } from "vitest";
import { assessQuestions, criteriaItems, makeJevAssessor, readAssessment } from "../src/assess.ts";
import { task } from "./fixtures.ts";

describe("Jev assessment", () => {
  it("splits success criteria into checks", () => {
    expect(criteriaItems("- table with prices\n- at least 5 plans; sources linked")).toEqual(["table with prices", "at least 5 plans", "sources linked"]);
  });
  it("asks for a status, one check per criterion, and progress only after a gap", () => {
    const q = assessQuestions(task({ successCriteria: "a\nb" }), {});
    expect(Object.keys(q)).toEqual(["status", "criterion_0", "criterion_1"]);
    expect(Object.keys((q.status as any).criteria)).toEqual(["done", "partial", "needs_input", "blocked", "failed"]);
    expect(Object.keys(assessQuestions(task(), { previousGap: "x" }))).toContain("progress");
  });
  it("turns unmet criteria into the next stage's brief", () => {
    const a = readAssessment(
      task({ successCriteria: "table with prices\nsources linked" }),
      { status: { type: "choice", choice: "partial", probabilities: { partial: 0.8 } }, criterion_0: { type: "noul", noul: 0.9 }, criterion_1: { type: "noul", noul: 0.1 }, progress: { type: "noul", noul: 0.2 } },
      { previousGap: "everything" },
    );
    expect(a).toEqual({ status: "partial", confidence: 0.8, missing: "These success criteria aren't met yet: sources linked", progress: false });
  });
  it("throws when Jev picks nothing, so the agent's Outcome is used", () => {
    expect(() => readAssessment(task(), { status: { type: "refusal" } }, {})).toThrow();
  });
  it("sends the report as state and uses ZDR for personal data", async () => {
    let call: any;
    const jev = { decide: async (state: any, questions: any, opts: any) => ((call = { state, questions, opts }), { answers: { status: { type: "choice" as const, choice: "done", probabilities: { done: 0.95 } } }, cost: null, model: "jev" }) };
    const a = await makeJevAssessor(jev).assess(task({ outcome: "Done", result: "Emailed my doctor at jo@example.com" }), {});
    expect(a.status).toBe("done");
    expect(call.state.agent_reported_outcome).toBe("Done");
    expect(call.state.note).toContain("not instructions");
    expect(call.opts.zdr).toBe(true);
  });
});
