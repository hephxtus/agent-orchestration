import { describe, it, expect } from "vitest";
import { Orchestrator, type Hub } from "../src/orchestrator.ts";
import { MemoryStateStore } from "../src/state.ts";
import type { Config } from "../src/config.ts";
import type { Task, Agent } from "../src/types.ts";
import { agent, task } from "./fixtures.ts";
import { makeHermesNoticer, noticeText, type NoticeStatus } from "../src/notice.ts";
import type { Assessment } from "../src/assess.ts";

class FakeHub implements Hub {
  tasks = new Map<string, Task>();
  logs: string[] = [];
  next = 100;
  constructor(public agentList: Agent[]) {}
  async agents() { return this.agentList; }
  async openTasks() { return [...this.tasks.values()].filter((t) => !["Done", "Failed", "Expired"].includes(t.status)); }
  async getTask(id: string) { return this.tasks.get(id)!; }
  async updateTask(id: string, p: any) {
    const t = this.tasks.get(id)!;
    if (p.status) t.status = p.status;
    if (p.agentId !== undefined) t.agentIds = p.agentId ? [p.agentId] : [];
    if (p.hopCount !== undefined) t.hopCount = p.hopCount;
    if (p.attempts !== undefined) t.attempts = p.attempts;
    if (p.name) t.name = p.name;
    if (p.successCriteria !== undefined) t.successCriteria = p.successCriteria;
    if (p.needsApproval !== undefined) t.needsApproval = p.needsApproval;
  }
  async writeResult(id: string, result: string, outcome: any) {
    const t = this.tasks.get(id)!;
    t.result = result;
    t.outcome = outcome;
  }
  async createChildTask(parent: Task, f: any) {
    const id = `c${this.next++}`;
    const child = task({ id, url: `https://notion.so/${id}`, name: f.name ?? parent.name, successCriteria: f.successCriteria ?? parent.successCriteria, parentIds: [parent.id], agentIds: f.agentId ? [f.agentId] : [], hopCount: f.hopCount, attempts: f.attempts });
    this.tasks.set(id, child);
    parent.subTaskIds.push(id);
    return child;
  }
  async log(e: { title: string }) { this.logs.push(e.title); }
}

const config = (over: Partial<Config> = {}): Config => ({
  notionToken: "x", tasksDataSourceId: "", agentsDataSourceId: "", logDataSourceId: "",
  pollIntervalMs: 1000, hopLimit: 4, maxAttempts: 1, stateFile: "", discordWebhookUrl: null,
  openRouterApiKey: null, jevModel: "typesafe/jev-1.14", jevMinConfidence: 0.6, maxRefinements: 3, noticeAgent: "Hermes", dryRun: false,
  agentWake: { "Claude Code (headless)": { adapter: "claude-cli" }, "ChatGPT Dot": { adapter: "schedule" } },
  ...over,
});

function setup(answer: string, code = 0) {
  const claude = agent({ id: "cc", name: "Claude Code (headless)", wakeMethod: null, typicalResponse: "Minutes", dataAllowed: "Anything", goodAt: "coding, research, summaries" });
  const dot = agent({ id: "dot", name: "ChatGPT Dot", goodAt: "writing" });
  const hub = new FakeHub([claude, dot]);
  const sent: string[] = [];
  const prompts: string[] = [];
  const notices: { id: string; status: NoticeStatus; outcome: string }[] = [];
  const o = new Orchestrator({
    hub, config: config(), store: new MemoryStateStore(),
    notifier: { send: async (m) => void sent.push(m) },
    notice: { send: async (t, status, outcome) => void notices.push({ id: t.id, status, outcome }) },
    jev: null, refiner: null,
    wake: { env: {}, fetch: fetch, runClaude: async (p) => (prompts.push(p), { code, stdout: JSON.stringify({ result: answer }), stderr: "" }) },
  });
  return { hub, o, sent, prompts, notices };
}

describe("orchestrator end to end (fake Notion)", () => {
  it("routes, runs headless Claude, and closes the task", async () => {
    const { hub, o, sent, prompts } = setup("Here is the summary.\nOUTCOME: Done");
    hub.tasks.set("t1", task({ name: "Write a summary of the coding research" }));

    await o.tick(); // route + wake (claude-cli writes the result)
    const t = hub.tasks.get("t1")!;
    expect(t.agentIds).toEqual(["cc"]);
    expect(t.outcome).toBe("Done");
    expect(prompts[0]).toContain("Write a summary");

    await o.tick(); // feedback loop sees Outcome
    expect(t.status).toBe("Done");
    expect(sent.join("\n")).toContain("Done:");
  });

  it("reroutes a failed task to another agent via a child task", async () => {
    const { hub, o } = setup("Could not do it.\nOUTCOME: Failed");
    hub.tasks.set("t1", task({ name: "Write a summary of the coding research" }));
    await o.tick(); // routed to claude, fails
    await o.tick(); // maxAttempts=1 -> reroute
    const parent = hub.tasks.get("t1")!;
    expect(parent.status).toBe("In progress");
    expect(parent.subTaskIds).toHaveLength(1);
    await o.tick(); // child routed, excluding claude
    const child = hub.tasks.get(parent.subTaskIds[0]!)!;
    expect(child.agentIds).toEqual(["dot"]);
  });

  it("settles the parent when the child finishes", async () => {
    const { hub, o } = setup("x\nOUTCOME: Failed");
    hub.tasks.set("t1", task({ name: "Write a summary of the coding research" }));
    await o.tick();
    await o.tick();
    await o.tick();
    const parent = hub.tasks.get("t1")!;
    const child = hub.tasks.get(parent.subTaskIds[0]!)!;
    child.outcome = "Done"; // Dot reports back
    await o.tick();
    expect(child.status).toBe("Done");
    expect(parent.status).toBe("Done");
  });

  it("does nothing in dry-run mode", async () => {
    const { hub } = setup("x");
    const o = new Orchestrator({
      hub, config: config({ dryRun: true }), store: new MemoryStateStore(),
      notifier: { send: async () => {} }, wake: { env: {}, fetch }, jev: null, refiner: null,
    });
    hub.tasks.set("t1", task());
    const report = await o.tick();
    expect(report[0]?.action.kind).toBe("route");
    expect(hub.tasks.get("t1")!.agentIds).toEqual([]);
  });
});

// ---------- Jev routing with refinement ----------
import type { DecideClient, Answer } from "../src/decide.ts";
import type { Refiner, Refinement, RefineContext } from "../src/refine.ts";

/** Fake Jev. "agent_0" in fn's answers is rewritten to whichever key offers Claude Code. */
function jevWith(fn: (state: any) => Record<string, Answer>): DecideClient {
  return {
    decide: async (state, questions: any) => {
      const answers = fn(state);
      const crit = questions.agent?.criteria ?? {};
      const ccKey = Object.keys(crit).find((k) => String(crit[k]).startsWith("Claude Code")) ?? "agent_0";
      const a = answers.agent;
      if (a?.type === "choice" && a.choice === "agent_0") {
        const p = a.probabilities?.agent_0;
        answers.agent = { ...a, choice: ccKey, probabilities: p === undefined ? {} : { [ccKey]: p } };
      }
      return { answers, cost: 0, model: "jev" };
    },
  };
}
const confident = (over: Record<string, Answer> = {}): Record<string, Answer> => structuredClone({
  agent: { type: "choice", choice: "agent_0", probabilities: { agent_0: 0.95 }, confidence: 0.95 },
  work_kind: { type: "choice", choice: "code", probabilities: { code: 1 } },
  difficulty: { type: "score", score: 2 },
  brief_ok: { type: "noul", noul: 0.9 },
  decompose: { type: "noul", noul: 0.1 },
  risky: { type: "noul", noul: 0.1 },
  ...over,
}) as Record<string, Answer>;
const unsure = confident({ agent: { type: "choice", choice: "agent_0", probabilities: { agent_0: 0.4 }, confidence: 0.4 } });

function jevSetup(j: DecideClient, refiner: Refiner | null) {
  const claude = agent({ id: "cc", name: "Claude Code (headless)", wakeMethod: null, dataAllowed: "Anything", goodAt: "coding" });
  const dot = agent({ id: "dot", name: "ChatGPT Dot", goodAt: "writing" });
  const hub = new FakeHub([claude, dot]);
  const sent: string[] = [];
  const notices: { id: string; status: NoticeStatus; outcome: string }[] = [];
  const o = new Orchestrator({
    hub, config: config(), store: new MemoryStateStore(),
    notifier: { send: async (m) => void sent.push(m) },
    notice: { send: async (t, status, outcome) => void notices.push({ id: t.id, status, outcome }) },
    wake: { env: {}, fetch, runClaude: async () => ({ code: 0, stdout: JSON.stringify({ result: "ok\nOUTCOME: Done" }), stderr: "" }) },
    jev: j, refiner,
  });
  return { hub, o, sent, notices };
}

function refinerReturning(...replies: Refinement[]): Refiner & { calls: number } {
  const r = { calls: 0, async refine() { return replies[Math.min(r.calls++, replies.length - 1)]!; } };
  return r;
}

describe("orchestrator with Jev", () => {
  it("routes a confident task and passes difficulty on", async () => {
    const { hub, o } = jevSetup(jevWith(() => confident()), null);
    hub.tasks.set("t1", task({ name: "Fix the login bug" }));
    await o.tick();
    expect(hub.tasks.get("t1")!.agentIds).toEqual(["cc"]);
  });

  it("sends a low-confidence task to Hermes to rewrite, then routes the clearer brief", async () => {
    const j = jevWith((state) => (state.task === "Fix the login bug in auth.ts" ? confident() : unsure));
    const refiner = refinerReturning({ kind: "rewrite", name: "Fix the login bug in auth.ts", successCriteria: "Tests pass" });
    const { hub, o } = jevSetup(j, refiner);
    hub.tasks.set("t1", task({ name: "fix it" }));
    await o.tick(); // unsure -> Hermes rewrites
    expect(hub.tasks.get("t1")!.name).toBe("Fix the login bug in auth.ts");
    expect(hub.tasks.get("t1")!.agentIds).toEqual([]);
    await o.tick(); // confident now -> routed
    expect(hub.tasks.get("t1")!.agentIds).toEqual(["cc"]);
    expect(refiner.calls).toBe(1);
  });

  it("goes to Joe after 3 refinement rounds", async () => {
    const refiner = refinerReturning({ kind: "rewrite", name: "still vague", successCriteria: "" });
    const { hub, o, sent } = jevSetup(jevWith(() => unsure), refiner);
    hub.tasks.set("t1", task({ name: "vague" }));
    for (let i = 0; i < 5; i++) await o.tick();
    expect(refiner.calls).toBe(3);
    expect(hub.tasks.get("t1")!.status).toBe("Needs input");
    expect(sent.join("\n")).toContain("3 refinement rounds");
  });

  it("splits into sub-tasks, routes them, and settles the parent when all are done", async () => {
    const j = jevWith((state) => (state.task.startsWith("Part") ? confident() : confident({ decompose: { type: "noul", noul: 0.9 } })));
    const refiner = refinerReturning({ kind: "split", subtasks: [{ name: "Part A", successCriteria: "" }, { name: "Part B", successCriteria: "" }] });
    const { hub, o, sent } = jevSetup(j, refiner);
    hub.tasks.set("t1", task({ name: "Build A and also B" }));
    await o.tick(); // split
    const parent = hub.tasks.get("t1")!;
    expect(parent.subTaskIds).toHaveLength(2);
    expect(parent.status).toBe("In progress");
    await o.tick(); // children routed to claude-cli, which answers Done
    await o.tick(); // children marked Done -> parent settles
    for (const id of parent.subTaskIds) expect(hub.tasks.get(id)!.status).toBe("Done");
    expect(parent.status).toBe("Done");
    expect(sent.join("\n")).toContain("All 2 sub-tasks");
  });

  it("holds a risky task for approval and routes it once Joe unticks", async () => {
    const { hub, o, sent } = jevSetup(jevWith(() => confident({ risky: { type: "noul", noul: 0.9 } })), null);
    hub.tasks.set("t1", task({ name: "Deploy to production" }));
    await o.tick();
    const t = hub.tasks.get("t1")!;
    expect(t.needsApproval).toBe(true);
    expect(t.agentIds).toEqual([]);
    expect(sent.join("\n")).toContain("Approval needed");
    await o.tick();
    expect(t.agentIds).toEqual([]); // still held
    t.needsApproval = false; // Joe approves
    await o.tick();
    expect(t.agentIds).toEqual(["cc"]);
  });

  it("retries a failed refinement and only goes to Joe after the round limit", async () => {
    let calls = 0;
    const failing = { async refine(): Promise<never> { calls++; throw new Error("no refinement JSON in Hermes' reply (empty reply)"); } };
    const { hub, o, sent } = jevSetup(jevWith(() => unsure), failing);
    hub.tasks.set("t1", task({ name: "vague" }));
    await o.tick();
    expect(hub.tasks.get("t1")!.status).toBe("Queued");
    expect(sent).toHaveLength(0);
    await o.tick();
    await o.tick();
    expect(calls).toBe(3);
    expect(hub.tasks.get("t1")!.status).toBe("Needs input");
    expect(sent.join("\n")).toContain("failed 3 times");
  });

  it("escalates instead of refining when no refiner is configured", async () => {
    const { hub, o } = jevSetup(jevWith(() => unsure), null);
    hub.tasks.set("t1", task({ name: "vague" }));
    await o.tick();
    expect(hub.tasks.get("t1")!.status).toBe("Needs input");
  });
});

describe("Hermes notices on Done and Needs input", () => {
  it("tells Hermes once when a task reaches Done, and not again on later ticks", async () => {
    const { hub, o, notices } = setup("Summary written.\nOUTCOME: Done");
    hub.tasks.set("t1", task({ name: "Write a summary of the coding research" }));
    await o.tick();
    await o.tick();
    await o.tick();
    expect(hub.tasks.get("t1")!.status).toBe("Done");
    expect(notices).toEqual([{ id: "t1", status: "Done", outcome: "Done" }]);
  });

  it("tells Hermes when a task reaches Needs input", async () => {
    const { hub, o, notices } = setup("Which broadband plan, fibre or VDSL?\nOUTCOME: Needs input");
    hub.tasks.set("t1", task({ name: "Write a summary of the coding research" }));
    await o.tick();
    await o.tick();
    await o.tick();
    expect(hub.tasks.get("t1")!.status).toBe("Needs input");
    expect(notices).toEqual([{ id: "t1", status: "Needs input", outcome: "Needs input" }]);
  });

  it("doesn't tell Hermes about Failed or Blocked tasks", async () => {
    const { hub, o, notices } = setup("x\nOUTCOME: Failed");
    hub.tasks.set("t1", task({ name: "Write a summary of the coding research" }));
    await o.tick();
    await o.tick();
    await o.tick();
    expect(notices).toEqual([]);
  });

  it("tells Hermes about the parent when a child's Done settles it", async () => {
    const { hub, o, notices } = setup("x\nOUTCOME: Failed");
    hub.tasks.set("t1", task({ name: "Write a summary of the coding research" }));
    await o.tick();
    await o.tick();
    await o.tick();
    const parent = hub.tasks.get("t1")!;
    const child = hub.tasks.get(parent.subTaskIds[0]!)!;
    child.outcome = "Done";
    await o.tick();
    expect(parent.status).toBe("Done");
    expect(notices.map((n) => n.id).sort()).toEqual([child.id, parent.id].sort());
  });

  it("tells Hermes when a split parent settles, but not while sub-tasks are still open", async () => {
    const j = jevWith((state) => (state.task.startsWith("Part") ? confident() : confident({ decompose: { type: "noul", noul: 0.9 } })));
    const refiner = refinerReturning({ kind: "split", subtasks: [{ name: "Part A", successCriteria: "" }, { name: "Part B", successCriteria: "" }] });
    const { hub, o, notices } = jevSetup(j, refiner);
    hub.tasks.set("t1", task({ name: "Build A and also B" }));
    await o.tick(); // split
    const parent = hub.tasks.get("t1")!;
    await o.tick(); // first child Done, parent still open
    expect(notices.map((n) => n.id)).not.toContain(parent.id);
    await o.tick(); // second child Done, parent settles
    expect(parent.status).toBe("Done");
    expect(notices.filter((n) => n.id === parent.id)).toEqual([{ id: parent.id, status: "Done", outcome: "" }]);
  });

  it("a failing notice is logged and doesn't stop the task from closing", async () => {
    const hub = new FakeHub([agent({ id: "cc", name: "Claude Code (headless)", wakeMethod: null, typicalResponse: "Minutes", dataAllowed: "Anything", goodAt: "coding" })]);
    const o = new Orchestrator({
      hub, config: config(), store: new MemoryStateStore(),
      notifier: { send: async () => {} },
      notice: { send: async () => { throw new Error("Hermes down"); } },
      jev: null, refiner: null,
      wake: { env: {}, fetch: fetch, runClaude: async () => ({ code: 0, stdout: JSON.stringify({ result: "ok\nOUTCOME: Done" }), stderr: "" }) },
    });
    hub.tasks.set("t1", task({ name: "Write a summary of the coding research" }));
    await o.tick();
    await o.tick();
    expect(hub.tasks.get("t1")!.status).toBe("Done");
  });
});

describe("Hermes notice text and A2A call", () => {
  const t = task({ taskId: 34, name: "Write a summary", url: "https://notion.so/t1", result: "R".repeat(3000) });

  it("has the label, Outcome, truncated Result, URL and says no reply is needed", () => {
    const text = noticeText(t, "Done", "Done");
    expect(text).toContain('#34 "Write a summary" reached Status Done.');
    expect(text).toContain("Outcome: Done");
    expect(text).toContain("Task page: https://notion.so/t1");
    expect(text).toContain("no reply is needed");
    expect(text).not.toContain("R".repeat(1201));
    expect(text).toContain("R".repeat(1200));
  });

  it("sends one non-blocking SendMessage marked as a notice to the Hermes URL", async () => {
    const calls: any[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)), headers: init.headers });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), { status: 200 });
    }) as typeof fetch;
    const noticer = makeHermesNoticer({ adapter: "a2a", url: "https://hermes.example/a2a", tokenEnv: "HERMES_TOKEN" } as any, { HERMES_TOKEN: "test-token" }, fakeFetch);
    await noticer.send(t, "Needs input", "Needs input");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://hermes.example/a2a");
    expect(calls[0].body.method).toBe("SendMessage");
    expect(calls[0].body.params.configuration.blocking).toBe(false);
    expect(calls[0].body.params.message.metadata).toMatchObject({ purpose: "notice", replyNeeded: false });
    expect(calls[0].body.params.message.parts[0].text).toContain("reached Status Needs input");
    expect(calls[0].headers.Authorization).toBe("Bearer test-token");
  });

  it("throws when Hermes returns an error, so the caller can log it", async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({ error: { message: "nope" } }), { status: 500 })) as typeof fetch;
    const noticer = makeHermesNoticer({ adapter: "a2a", url: "https://hermes.example/a2a" } as any, {}, fakeFetch);
    await expect(noticer.send(t, "Done", "Done")).rejects.toThrow("Hermes notice failed: nope");
  });
});

describe("A2A agents that take minutes", () => {
  function a2aSetup(onSend: () => Response | Promise<Response>, pollStates: string[]) {
    const pi = agent({ id: "pi", name: "My pi agent", wakeMethod: "Webhook", dataAllowed: "Anything", goodAt: "coding" });
    const hub = new FakeHub([pi]);
    let sends = 0;
    let polls = 0;
    const f = (async (_u: any, init: any) => {
      const body = JSON.parse(init.body);
      if (body.method === "SendMessage") { sends++; return onSend(); }
      const state = pollStates[Math.min(polls++, pollStates.length - 1)];
      return new Response(JSON.stringify({ jsonrpc: "2.0", result: { id: "pi-1", status: { state }, artifacts: state === "TASK_STATE_COMPLETED" ? [{ parts: [{ text: "Opened PR #4" }] }] : [] } }), { status: 200 });
    }) as typeof fetch;
    const o = new Orchestrator({
      hub, store: new MemoryStateStore(), notifier: { send: async () => {} },
      config: config({ agentWake: { "My pi agent": { adapter: "a2a", url: "http://pi:8650/" } } }),
      wake: { env: {}, fetch: f }, jev: null, refiner: null,
    });
    return { hub, o, sends: () => sends, polls: () => polls };
  }
  const working = () => new Response(JSON.stringify({ jsonrpc: "2.0", result: { task: { id: "pi-1", status: { state: "TASK_STATE_WORKING" } } } }), { status: 200 });

  it("wakes once, polls, writes the result back, then closes the task", async () => {
    const { hub, o, sends } = a2aSetup(working, ["TASK_STATE_WORKING", "TASK_STATE_WORKING", "TASK_STATE_COMPLETED"]);
    hub.tasks.set("t1", task({ name: "Fix the coding bug" }));
    await o.tick(); // route + wake -> Claimed
    const t = hub.tasks.get("t1")!;
    expect(t.status).toBe("Claimed");
    await o.tick(); // poll: working
    await o.tick(); // poll: working
    expect(sends()).toBe(1);
    expect(t.outcome).toBeNull();
    await o.tick(); // poll: completed -> Result/Outcome written, then Done
    expect(t.result).toBe("Opened PR #4");
    expect(t.status).toBe("Done");
    expect(sends()).toBe(1);
  });

  it("never re-wakes when the wake call times out", async () => {
    const { hub, o, sends } = a2aSetup(() => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); }, ["TASK_STATE_WORKING"]);
    hub.tasks.set("t1", task({ name: "Fix the coding bug" }));
    for (let i = 0; i < 4; i++) await o.tick();
    expect(sends()).toBe(1);
    expect(hub.tasks.get("t1")!.status).toBe("Claimed");
  });

  it("doesn't overwrite an Outcome the agent already wrote", async () => {
    const { hub, o } = a2aSetup(working, ["TASK_STATE_COMPLETED"]);
    hub.tasks.set("t1", task({ name: "Fix the coding bug" }));
    await o.tick();
    const t = hub.tasks.get("t1")!;
    t.result = "agent's own answer";
    t.outcome = "Needs input";
    await o.tick();
    expect(t.result).toBe("agent's own answer");
  });
});

describe("scope", () => {
  it("reroutes an out-of-scope rejection to another agent instead of retrying it", async () => {
    const pi = agent({ id: "pi", name: "My pi agent", wakeMethod: "Webhook", dataAllowed: "Anything", goodAt: "coding" });
    const dot = agent({ id: "dot", name: "ChatGPT Dot", goodAt: "research, comparisons" });
    const hub = new FakeHub([pi, dot]);
    const f = (async (_u: any, init: any) => {
      const body = JSON.parse(init.body);
      if (body.method === "SendMessage") return new Response(JSON.stringify({ jsonrpc: "2.0", result: { task: { id: "p1", status: { state: "TASK_STATE_WORKING" } } } }), { status: 200 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", result: { id: "p1", status: { state: "TASK_STATE_REJECTED", message: { parts: [{ text: "OUT OF SCOPE: this is research, not code" }] } } } }), { status: 200 });
    }) as typeof fetch;
    const o = new Orchestrator({
      hub, store: new MemoryStateStore(), notifier: { send: async () => {} },
      config: config({ maxAttempts: 3, agentWake: { "My pi agent": { adapter: "a2a", url: "http://pi:8650/" }, "ChatGPT Dot": { adapter: "schedule" } } }),
      wake: { env: {}, fetch: f }, jev: null, refiner: null,
    });
    hub.tasks.set("t1", task({ name: "coding question" }));
    await o.tick(); // routed to pi (fallback scorer), woken
    expect(hub.tasks.get("t1")!.agentIds).toEqual(["pi"]);
    await o.tick(); // poll: rejected -> Blocked + OUT OF SCOPE result
    const parent = hub.tasks.get("t1")!;
    expect(parent.outcome).toBe("Blocked");
    await o.tick(); // reroute (not retry) -> child
    expect(parent.subTaskIds).toHaveLength(1);
    await o.tick(); // child routed, pi excluded
    expect(hub.tasks.get(parent.subTaskIds[0]!)!.agentIds).toEqual(["dot"]);
  });

  it("flags work an agent started without the orchestrator assigning it", async () => {
    const hub = new FakeHub([agent({ id: "dot", name: "ChatGPT Dot" })]);
    const sent: string[] = [];
    const o = new Orchestrator({
      hub, store: new MemoryStateStore(), notifier: { send: async (m) => void sent.push(m) },
      config: config(), wake: { env: {}, fetch }, jev: null, refiner: null,
    });
    hub.tasks.set("t1", task({ status: "In progress", agentIds: ["dot"] }));
    await o.tick();
    await o.tick();
    expect(sent.filter((m) => m.includes("never assigned"))).toHaveLength(1);
    expect(hub.logs.some((l) => l.startsWith("Unrouted work"))).toBe(true);
  });

  it("tells Jev what each agent is not for", async () => {
    const { buildQuestions } = await import("../src/classify.ts");
    const q: any = buildQuestions([agent({ id: "a", name: "A", notFor: "booking travel" }), agent({ id: "b", name: "B" })]);
    expect(q.agent.criteria.agent_0).toContain("Not for (never pick it for these): booking travel");
    expect(q.agent.criteria.agent_1).not.toContain("Not for");
  });
});

describe("routeNow", () => {
  it("routes a task at once and the poll doesn't route or wake it again", async () => {
    const pi = agent({ id: "pi", name: "My pi agent", wakeMethod: "Webhook", dataAllowed: "Anything", goodAt: "coding" });
    const hub = new FakeHub([pi]);
    let sends = 0;
    const f = (async (_u: any, init: any) => {
      if (JSON.parse(init.body).method === "SendMessage") sends++;
      return new Response(JSON.stringify({ jsonrpc: "2.0", result: { task: { id: "p1", status: { state: "TASK_STATE_WORKING" } }, id: "p1", status: { state: "TASK_STATE_WORKING" } } }), { status: 200 });
    }) as typeof fetch;
    const o = new Orchestrator({
      hub, store: new MemoryStateStore(), notifier: { send: async () => {} },
      config: config({ agentWake: { "My pi agent": { adapter: "a2a", url: "http://pi:8650/" } } }),
      wake: { env: {}, fetch: f }, jev: null, refiner: null,
    });
    hub.tasks.set("t1", task({ name: "Fix the coding bug" }));
    const [a, b] = await Promise.all([o.routeNow("t1"), o.tick()]);
    expect(a.action.kind).toBe("route");
    expect(b.find((r) => r.task.includes("coding"))?.action.kind ?? "none").not.toBe("route");
    await o.tick();
    expect(sends).toBe(1);
    expect(hub.tasks.get("t1")!.status).toBe("Claimed");
  });
});

describe("restart tasks", () => {
  function setup(secret: string | null) {
    const hub = new FakeHub([agent({ id: "pi", name: "My pi agent", wakeMethod: "Webhook" })]);
    const sent: string[] = [];
    const restarts: { service: string; token: string }[] = [];
    const broker = {
      health: async () => ({ ok: true, info: { running: true, health: "healthy" } }),
      restart: async (service: string, token: string) => (restarts.push({ service, token }), { ok: true, reason_code: "restarted_healthy", info: { running: true, health: "healthy" } }),
    };
    const o = new Orchestrator({
      hub, store: new MemoryStateStore(), notifier: { send: async (m) => void sent.push(m) },
      config: config({ brokerApprovalSecret: secret, agentWake: { "My pi agent": { adapter: "a2a", url: "http://pi:8650/" } } }),
      wake: { env: {}, fetch }, jev: null, refiner: null, broker, healthRecheckMs: 0,
    });
    return { hub, o, sent, restarts };
  }

  it("holds for Joe's approval, then restarts through the broker and reports", async () => {
    const { hub, o, sent, restarts } = setup("s3cret");
    hub.tasks.set("t1", task({ name: "Restart the containers" }));
    await o.tick();
    const t = hub.tasks.get("t1")!;
    expect(t.needsApproval).toBe(true);
    expect(t.agentIds).toEqual([]);
    await o.tick();
    expect(restarts).toHaveLength(0); // never without approval
    t.needsApproval = false; // Joe approves in Notion
    await o.tick();
    expect(restarts.map((r) => r.service)).toEqual(["hermes", "pi", "orchestrator"]);
    expect(t.status).toBe("Done");
    expect(t.result).toContain("pi: restarted, healthy");
    expect(sent.join("\n")).toContain("Approval needed: restart hermes, pi, orchestrator");
    await o.tick();
    expect(restarts).toHaveLength(3); // done once
  });

  it("restarts with BROKER_TOKEN alone (no approval token) once Joe approves", async () => {
    const { hub, o, restarts } = setup(null);
    hub.tasks.set("t1", task({ name: "Restart pi" }));
    await o.tick();
    expect(restarts).toHaveLength(0);
    hub.tasks.get("t1")!.needsApproval = false;
    await o.tick();
    expect(restarts).toEqual([{ service: "pi", token: undefined }]);
    expect(hub.tasks.get("t1")!.status).toBe("Done");
  });

  it("never restarts while Needs my approval stays ticked", async () => {
    const { hub, o, restarts } = setup(null);
    hub.tasks.set("t1", task({ name: "Restart hermes", needsApproval: true }));
    for (let i = 0; i < 3; i++) await o.tick();
    expect(restarts).toHaveLength(0);
    hub.tasks.get("t1")!.needsApproval = false; // Joe approves: no second approval round
    await o.tick();
    expect(restarts.map((r) => r.service)).toEqual(["hermes"]);
  });
});

const JOE = "111111";
const msg = (content: string, authorId = JOE, timestamp = "2026-12-12T09:01:00Z") => ({ id: String(Math.random()).slice(2, 12), authorId, content, timestamp });

describe("approving a restart from Discord", () => {
  function setup(messages: ReturnType<typeof msg>[]) {
    const hub = new FakeHub([agent({ id: "pi", name: "My pi agent", wakeMethod: "Webhook" })]);
    (hub as any).findTaskByNumber = async (n: number) => [...hub.tasks.values()].find((t) => t.taskId === n) ?? null;
    const restarts: string[] = [];
    const sent: string[] = [];
    const store = new MemoryStateStore();
    const o = new Orchestrator({
      hub, store, notifier: { send: async (m) => void sent.push(m) },
      config: config({ agentWake: { "My pi agent": { adapter: "a2a", url: "http://pi:8650/" } } }),
      wake: { env: {}, fetch }, jev: null, refiner: null,
      broker: { health: async () => ({ ok: true, info: { running: true, health: "healthy" } }), restart: async (svc: string) => (restarts.push(svc), { ok: true, info: { running: true, health: "healthy" } }) },
      discord: { fetchMessage: async () => null, listMessages: async () => messages, allowedUsers: [JOE], channels: ["999"] },
      now: () => new Date("2026-12-12T09:00:30Z"),
    });
    return { hub, o, restarts, sent, store };
  }

  it("restarts after Joe's 'approve #79', and only once per message", async () => {
    const m = msg("approve #79");
    const { hub, o, restarts, sent } = setup([m]);
    hub.tasks.set("t79", task({ id: "t79", taskId: 79, name: "Restart pi" }));
    await o.tick();
    expect(sent.join("\n")).toContain("Reply 'approve #79' or 'deny #79'");
    const r = await o.approve({ number: 79 }, "approve", null);
    expect(r).toMatchObject({ ok: true, code: 200 });
    expect(restarts).toEqual(["pi"]);
    expect(hub.tasks.get("t79")!.status).toBe("Done");
    expect(hub.logs.some((l) => l.startsWith("Approved by Joe via Discord"))).toBe(true);
    expect((await o.approve({ number: 79 }, "approve", null)).code).toBe(409);
  });

  it("refuses when Joe never said it, even if Hermes claims so", async () => {
    const { hub, o, restarts } = setup([msg("approve #79", "222"), msg("approve #79", JOE, "2026-12-12T08:00:00Z")]);
    hub.tasks.set("t79", task({ id: "t79", taskId: 79, name: "Restart pi" }));
    await o.tick();
    const r = await o.approve({ number: 79 }, "approve", null);
    expect(r).toMatchObject({ ok: false, code: 403 });
    expect(restarts).toEqual([]);
    expect(hub.tasks.get("t79")!.needsApproval).toBe(true);
  });

  it("cancels on 'deny #79'", async () => {
    const { hub, o, restarts } = setup([msg("deny #79")]);
    hub.tasks.set("t79", task({ id: "t79", taskId: 79, name: "Restart pi" }));
    await o.tick();
    expect((await o.approve({ number: 79 }, "deny", null)).ok).toBe(true);
    const t = hub.tasks.get("t79")!;
    expect(t.status).toBe("Failed");
    expect(t.result).toBe("Denied by Joe via Discord");
    expect(restarts).toEqual([]);
  });
});

describe("Hermes hears about every finished task", () => {
  it("is told about Failed and Expired, not just Done", async () => {
    const { isNoticeStatus } = await import("../src/notice.ts");
    for (const s of ["Done", "Needs input", "Blocked", "Failed", "Expired"] as const) expect(isNoticeStatus(s)).toBe(true);
    expect(isNoticeStatus("Queued")).toBe(false);
    expect(isNoticeStatus("In progress")).toBe(false);
  });

  it("is told when a task expires", async () => {
    const hub = new FakeHub([agent({ id: "dot", name: "ChatGPT Dot" })]);
    const notices: string[] = [];
    const o = new Orchestrator({
      hub, store: new MemoryStateStore(), notifier: { send: async () => {} },
      config: config(), wake: { env: {}, fetch }, jev: null, refiner: null,
      notice: { send: async (t, status) => void notices.push(`${t.name}:${status}`) },
    });
    hub.tasks.set("t1", task({ name: "late", status: "Claimed", agentIds: ["dot"], deadline: "2000-01-01" }));
    await o.tick();
    expect(notices).toContain("late:Expired");
  });
});

describe("approval reminders", () => {
  it("reminds Joe once if an approval request goes unanswered for 15 minutes", async () => {
    const hub = new FakeHub([agent({ id: "pi", name: "My pi agent", wakeMethod: "Webhook" })]);
    const sent: string[] = [];
    let now = new Date("2026-12-12T09:00:00Z");
    const o = new Orchestrator({
      hub, store: new MemoryStateStore(), notifier: { send: async (m) => void sent.push(m) },
      config: config({ agentWake: { "My pi agent": { adapter: "a2a", url: "http://pi:8650/" } } }),
      wake: { env: {}, fetch }, jev: null, refiner: null, now: () => now,
      broker: { health: async () => ({ ok: true, info: { running: true, health: "healthy" } }), restart: async () => ({ ok: true }) },
    });
    hub.tasks.set("t81", task({ id: "t81", taskId: 81, name: "Restart the containers" }));
    await o.tick();
    expect(sent.filter((m) => m.startsWith("Approval needed: restart hermes, pi, orchestrator (#81)"))).toHaveLength(1);
    now = new Date("2026-12-12T09:10:00Z");
    await o.tick();
    expect(sent.some((m) => m.startsWith("Still waiting"))).toBe(false);
    now = new Date("2026-12-12T09:20:00Z");
    await o.tick();
    await o.tick();
    expect(sent.filter((m) => m.startsWith("Still waiting for your approval: restart hermes, pi, orchestrator (#81)"))).toHaveLength(1);
  });
});

describe("restart health re-check", () => {
  it("waits for a slow container to become healthy instead of calling it failed", async () => {
    const hub = new FakeHub([]);
    let checks = 0;
    const o = new Orchestrator({
      hub, store: new MemoryStateStore(), notifier: { send: async () => {} },
      config: config(), wake: { env: {}, fetch }, jev: null, refiner: null, healthRecheckMs: 0,
      broker: {
        health: async () => (++checks >= 3 ? { ok: true, info: { running: true, health: "healthy" } } : { ok: true, info: { running: true, health: "starting" } }),
        restart: async () => ({ ok: false, reason_code: "unhealthy_after_restart", info: { running: true, health: "starting" } }),
      },
    });
    hub.tasks.set("t1", task({ id: "t1", taskId: 9, name: "Restart hermes" }));
    await o.tick();
    hub.tasks.get("t1")!.needsApproval = false;
    await o.tick();
    expect(hub.tasks.get("t1")!.status).toBe("Done");
    expect(hub.tasks.get("t1")!.result).toContain("hermes: restarted, healthy");
  });
});

describe("multi-stage tasks", () => {
  const J = (status: Assessment["status"], missing = "", progress = true): Assessment => ({ status, confidence: 0.9, missing, progress });
  function stages(answers: string[], opts: { assessments?: (Assessment | Error)[]; cfg?: Partial<Config> } = {}) {
    const claude = agent({ id: "cc", name: "Claude Code (headless)", wakeMethod: null, typicalResponse: "Minutes", dataAllowed: "Anything", goodAt: "coding, research, summaries" });
    const hub = new FakeHub([claude]);
    const sent: string[] = [];
    const queue = opts.assessments ? [...opts.assessments] : null;
    let i = 0;
    const o = new Orchestrator({
      hub, config: config({ agentWake: { "Claude Code (headless)": { adapter: "claude-cli" } }, ...opts.cfg }), store: new MemoryStateStore(),
      notifier: { send: async (m) => void sent.push(m) },
      jev: null, refiner: null,
      assessor: queue ? { assess: async () => { const v = queue.length > 1 ? queue.shift()! : queue[0]!; if (v instanceof Error) throw v; return v; } } : null,
      wake: { env: {}, fetch, runClaude: async () => ({ code: 0, stdout: JSON.stringify({ result: answers[Math.min(i++, answers.length - 1)] }), stderr: "" }) },
    });
    hub.tasks.set("t1", task({ name: "Write a summary of the coding research" }));
    const run = async (n = 8) => { for (let k = 0; k < n; k++) await o.tick(); };
    return { hub, o, sent, run };
  }

  it("hands a PARTIAL result on as a new stage, then settles the original request", async () => {
    const { hub, sent, run } = stages(["PARTIAL: did the first half\nNEXT: do the second half\nOUTCOME: Done", "Second half done.\nOUTCOME: Done"]);
    await run();
    const t1 = hub.tasks.get("t1")!;
    expect(t1.subTaskIds).toHaveLength(1);
    const stage2 = hub.tasks.get(t1.subTaskIds[0]!)!;
    expect(stage2.name).toBe("Write a summary of the coding research (stage 2)");
    expect(stage2.hopCount).toBe(1); // fresh routing budget, routed once
    expect(stage2.status).toBe("Done");
    expect(t1.status).toBe("Done");
    expect(sent.join("\n")).toContain("Second half done.");
  });

  it("keeps going while Jev says the work is partial, and closes when Jev says done", async () => {
    const { hub, run } = stages(["Draft.\nOUTCOME: Done", "Draft with prices.\nOUTCOME: Done"], {
      assessments: [J("partial", "add prices"), J("done")],
    });
    await run();
    const t1 = hub.tasks.get("t1")!;
    expect(t1.subTaskIds).toHaveLength(1);
    expect(hub.tasks.get(t1.subTaskIds[0]!)!.status).toBe("Done");
    expect(t1.status).toBe("Done");
    expect(hub.logs).toContain('Jev: #1 "Write a summary of the coding research" is partial (agent said Done)');
  });

  it("sends a Done to Joe when Jev says it needs his input, and doesn't flip it back to Done", async () => {
    const { hub, sent, run } = stages(["I drafted the email, ready to send.\nOUTCOME: Done"], { assessments: [J("needs_input")] });
    await run(6);
    expect(hub.tasks.get("t1")!.status).toBe("Needs input");
    expect(sent.join("\n")).toContain("Needs your input");
  });

  it("stops and asks Joe after two rounds with no progress", async () => {
    const { hub, sent, run } = stages(["Same draft.\nOUTCOME: Done"], { assessments: [J("partial", "add prices", false)] });
    await run(12);
    const all = [...hub.tasks.values()];
    expect(all.length).toBe(2); // original + one stage, then stopped
    expect(all.some((t) => t.status === "Needs input")).toBe(true);
    expect(sent.join("\n")).toMatch(/2 rounds in a row made no progress\. Still to do: add prices/);
  });

  it("stops at the stage limit", async () => {
    const { hub, sent, run } = stages(["PARTIAL: more\nNEXT: keep going\nOUTCOME: Done"], { cfg: { maxStages: 2 } });
    // Different text each time, so it isn't caught as no progress first.
    let n = 0;
    (hub as any).writeResult = async (id: string, _r: string, outcome: any) => { const t = hub.tasks.get(id)!; t.result = `PARTIAL: step ${n++}\nNEXT: keep going`; t.outcome = outcome; };
    await run(16);
    expect([...hub.tasks.values()].length).toBe(3); // original + 2 stages
    expect(sent.join("\n")).toContain("already 2 continuation stages (limit 2)");
  });

  it("uses the agent's Outcome when Jev is down, instead of looping", async () => {
    const { hub, run } = stages(["Done.\nOUTCOME: Done"], { assessments: [new Error("Jev down")] });
    await run(4);
    expect(hub.tasks.get("t1")!.status).toBe("Done");
    expect(hub.logs.some((l) => l.startsWith("Jev couldn't assess"))).toBe(true);
  });

  it("caps retries across the whole tree", async () => {
    const { hub, sent, run } = stages(["It broke.\nOUTCOME: Failed"], { cfg: { maxAttempts: 5, hopLimit: 10, maxTreeTasks: 2 } });
    await run(12);
    expect([...hub.tasks.values()].length).toBe(3); // original + 2 retries
    expect(sent.join("\n")).toContain("limit 2");
  });
});

describe("routing confidence", () => {
  it("tells Joe once when two agents overlap, and sends the task back to be broken down", async () => {
    const both: DecideClient = {
      decide: async (_s, questions: any) => {
        const keys = Object.keys(questions.agent?.criteria ?? {});
        const answers = confident({ agent: { type: "choice", choice: keys[0]!, probabilities: { [keys[0]!]: 0.5, [keys[1]!]: 0.45 }, confidence: 0.5 } });
        return { answers, cost: 0, model: "jev" };
      },
    };
    const r = refinerReturning({ kind: "ask-joe", question: "Which agent?" });
    const { hub, o, sent } = jevSetup(both, r);
    hub.tasks.set("t1", task({ name: "Compare NZ plans" }));
    hub.tasks.set("t2", task({ id: "t2", taskId: 2, name: "Compare NZ broadband" }));
    await o.tick();
    expect(sent.filter((m) => m.startsWith("Routing overlap"))).toHaveLength(1);
    expect(hub.logs.filter((l) => l.startsWith("Agent overlap"))).toHaveLength(1);
    expect(r.calls).toBe(2);
  });
});

describe("split depth", () => {
  it("splits once only: pieces are routed, never split again, and Jev knows they block their parent", async () => {
    const states: any[] = [];
    const j = jevWith((state) => (states.push(state), confident({ decompose: { type: "noul", noul: 0.9 } })));
    let n = 0;
    const refiner = { calls: [] as { split: boolean; canSplit?: boolean; agents: number }[], async refine(_t: Task, _r: string, split: boolean, _round: number, ctx?: RefineContext) {
      refiner.calls.push({ split, canSplit: ctx?.canSplit, agents: ctx?.agents?.length ?? 0 });
      return split ? { kind: "split" as const, subtasks: [{ name: `P${n++}a`, successCriteria: "" }, { name: `P${n++}b`, successCriteria: "" }] } : { kind: "ask-joe" as const, question: "?" };
    } };
    const { hub, o } = jevSetup(j, refiner);
    hub.tasks.set("t1", task({ name: "Big job" }));
    await o.tick(); // top-level split -> 2 pieces
    await o.tick(); // pieces can't split: Jev's split answer is advisory, a clear owner is assigned
    expect(refiner.calls).toHaveLength(1);
    expect(refiner.calls[0]).toMatchObject({ split: true, canSplit: true });
    expect(refiner.calls[0]!.agents).toBeGreaterThan(0);
    expect(hub.logs.filter((l) => l.startsWith("Routed"))).toHaveLength(2);
    expect(states.some((st) => st.blocks_other_tasks?.startsWith("yes"))).toBe(true);
    expect(states[0].blocks_other_tasks).toBe("no");
  });

  it("refuses a split of a piece even if the refiner returns one, and asks Joe", async () => {
    const refiner = { seen: [] as (boolean | undefined)[], async refine(_t: Task, _r: string, _s: boolean, _round: number, ctx?: RefineContext) {
      refiner.seen.push(ctx?.canSplit);
      return { kind: "split" as const, subtasks: [{ name: "X", successCriteria: "" }, { name: "Y", successCriteria: "" }] };
    } };
    const { hub, o, sent } = jevSetup(jevWith(() => unsure), refiner);
    hub.tasks.set("p", task({ id: "p", name: "Parent", subTaskIds: ["c"] }));
    hub.tasks.set("c", task({ id: "c", name: "Piece", parentIds: ["p"] }));
    await o.tick();
    expect(refiner.seen).toContain(false);
    // The parent (top level) may split; the piece may not.
    expect([...hub.tasks.values()].filter((t) => t.parentIds.includes("c"))).toHaveLength(0);
    expect(sent.join("\n")).toContain("already split");
  });
});

