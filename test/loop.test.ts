import { describe, it, expect } from "vitest";
import { decide, nextStep, type LoopContext, type TreeBudget } from "../src/loop.ts";
import { task } from "./fixtures.ts";

const ctx = (over: Partial<LoopContext> = {}): LoopContext => ({
  now: new Date("2026-12-12T03:00:00Z"),
  hopLimit: 3,
  maxAttempts: 2,
  woken: false,
  handled: false,
  ...over,
});

describe("feedback loop", () => {
  it("routes a new unassigned task", () => {
    expect(decide(task(), ctx()).kind).toBe("route");
  });
  it("wakes an assigned agent once", () => {
    expect(decide(task({ agentIds: ["a"] }), ctx()).kind).toBe("wake");
    expect(decide(task({ agentIds: ["a"] }), ctx({ woken: true })).kind).toBe("none");
  });
  it("marks Done when the agent reports Done", () => {
    const a = decide(task({ agentIds: ["a"], outcome: "Done" }), ctx({ woken: true }));
    expect(a).toMatchObject({ kind: "set-status", status: "Done", notify: true });
  });
  it("passes Needs input to Joe", () => {
    expect(decide(task({ outcome: "Needs input" }), ctx())).toMatchObject({ kind: "set-status", status: "Needs input" });
  });
  it("retries a failure, then reroutes, then escalates", () => {
    expect(decide(task({ outcome: "Failed", attempts: 0 }), ctx()).kind).toBe("retry");
    expect(decide(task({ outcome: "Failed", attempts: 1 }), ctx()).kind).toBe("reroute");
    expect(decide(task({ outcome: "Failed", attempts: 1, hopCount: 2 }), ctx()).kind).toBe("escalate");
  });
  it("reroutes when blocked, escalates at the hop limit", () => {
    expect(decide(task({ outcome: "Blocked", hopCount: 1 }), ctx()).kind).toBe("reroute");
    expect(decide(task({ outcome: "Blocked", hopCount: 2 }), ctx()).kind).toBe("escalate");
  });
  it("holds tasks that need approval and never wakes for them", () => {
    expect(decide(task({ needsApproval: true }), ctx()).kind).toBe("hold-for-approval");
    expect(decide(task({ needsApproval: true }), ctx({ approvalNotified: true })).kind).toBe("none");
  });
  it("expires past-deadline tasks", () => {
    expect(decide(task({ agentIds: ["a"], deadline: "2026-12-11" }), ctx({ woken: true }))).toMatchObject({ status: "Expired" });
  });
  it("ignores complete and already-handled tasks", () => {
    expect(decide(task({ status: "Done", outcome: "Done" }), ctx()).kind).toBe("none");
    expect(decide(task({ outcome: "Failed" }), ctx({ handled: true })).kind).toBe("none");
  });
  it("escalates an unassigned task already at the hop limit", () => {
    expect(decide(task({ hopCount: 3 }), ctx()).kind).toBe("escalate");
  });
});

describe("out of scope", () => {
  it("reroutes instead of retrying, and escalates at the hop limit", () => {
    expect(decide(task({ outcome: "Failed", result: "OUT OF SCOPE: not code", attempts: 0 }), ctx()).kind).toBe("reroute");
    expect(decide(task({ outcome: "Blocked", result: "out of scope: not code", hopCount: 2 }), ctx()).kind).toBe("escalate");
  });
});

describe("a later Done supersedes Needs input / Failed", () => {
  it("moves Status to Done", () => {
    expect(decide(task({ status: "Needs input", outcome: "Done" }), ctx({ handled: true }))).toMatchObject({ kind: "set-status", status: "Done" });
    expect(decide(task({ status: "Failed", outcome: "Done" }), ctx({ handled: true }))).toMatchObject({ kind: "set-status", status: "Done" });
  });
  it("leaves tasks whose work moved to a child alone", () => {
    expect(decide(task({ status: "Failed", outcome: "Done" }), ctx({ handled: true, spawned: true })).kind).toBe("none");
  });
  it("doesn't change an escalated task whose Outcome is still not Done", () => {
    expect(decide(task({ status: "Needs input", outcome: "Blocked" }), ctx({ handled: true })).kind).toBe("none");
  });
});

describe("multi-stage loop", () => {
  const tree = (over: Partial<TreeBudget> = {}): TreeBudget => ({ tasks: 0, stages: 0, maxTasks: 12, maxStages: 5, expired: false, ...over });
  const done = (result: string) => task({ agentIds: ["a"], outcome: "Done", status: "Claimed", result });

  it("continues a PARTIAL result with its NEXT line", () => {
    const a = decide(done("PARTIAL: wrote the parser\nNEXT: add tests for it"), ctx({ woken: true, tree: tree() }));
    expect(a).toEqual({ kind: "continue", why: "agent reported the task partly done", next: "add tests for it" });
    expect(nextStep("PARTIAL: only did half")).toBe("only did half");
  });
  it("asks Jev to assess a report, then acts on Jev's status", () => {
    const j = (status: any, confidence = 0.9, missing = "") => ({ status, confidence, missing });
    expect(decide(done("all done"), ctx({ canAssess: true })).kind).toBe("assess");
    expect(decide(done("all done"), ctx({ canAssess: true, assessment: j("done") }))).toMatchObject({ kind: "set-status", status: "Done" });
    expect(decide(done("half"), ctx({ canAssess: true, assessment: j("partial", 0.9, "add prices"), tree: tree() }))).toMatchObject({ kind: "continue", next: "add prices" });
    expect(decide(done("need a login"), ctx({ canAssess: true, assessment: j("needs_input") }))).toMatchObject({ kind: "set-status", status: "Needs input" });
    expect(decide(done("no repo access"), ctx({ canAssess: true, assessment: j("blocked") })).kind).toBe("reroute");
    expect(decide(done("stack trace"), ctx({ canAssess: true, assessment: j("failed") })).kind).toBe("retry");
    // Jev can also find a reported failure was actually done.
    expect(decide(task({ outcome: "Failed", result: "exit 1 but table written" }), ctx({ canAssess: true, assessment: j("done") }))).toMatchObject({ status: "Done" });
  });
  it("uses the agent's own Outcome when Jev isn't confident", () => {
    const a = decide(done("all done"), ctx({ canAssess: true, minConfidence: 0.6, assessment: { status: "failed", confidence: 0.4, missing: "" } }));
    expect(a).toMatchObject({ kind: "set-status", status: "Done", why: "agent reported Done" });
  });
  it("never overrides an agent asking Joe, and doesn't assess out-of-scope replies", () => {
    expect(decide(task({ outcome: "Needs input", result: "approve sending?" }), ctx({ canAssess: true }))).toMatchObject({ kind: "set-status", status: "Needs input" });
    expect(decide(task({ outcome: "Needs input" }), ctx({ canAssess: true, assessment: { status: "done", confidence: 1, missing: "" } }))).toMatchObject({ status: "Needs input" });
    expect(decide(task({ outcome: "Blocked", result: "OUT OF SCOPE: research" }), ctx({ canAssess: true })).kind).toBe("reroute");
  });
  it("stops at the stage limit and says what is left", () => {
    const a = decide(done("PARTIAL: x\nNEXT: y"), ctx({ tree: tree({ stages: 5 }) }));
    expect(a.kind).toBe("escalate");
    expect((a as any).why).toContain("Still to do: y");
  });
  it("tree-wide caps also stop retries and reroutes", () => {
    expect(decide(task({ outcome: "Failed" }), ctx({ tree: tree({ tasks: 12 }) })).kind).toBe("escalate");
    expect(decide(task({ outcome: "Blocked" }), ctx({ tree: tree({ expired: true }) })).kind).toBe("escalate");
    expect(decide(task({ outcome: "Failed" }), ctx({ tree: tree({ tasks: 11 }) })).kind).toBe("retry");
  });
  it("a Needs input with PARTIAL still goes to Joe", () => {
    expect(decide(task({ outcome: "Needs input", result: "PARTIAL: x" }), ctx({ tree: tree() }))).toMatchObject({ kind: "set-status", status: "Needs input" });
  });
});
