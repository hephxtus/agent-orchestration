import { describe, it, expect } from "vitest";
import { decide, type LoopContext } from "../src/loop.ts";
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
