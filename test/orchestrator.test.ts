import { describe, it, expect } from "vitest";
import { Orchestrator, type Hub } from "../src/orchestrator.ts";
import { MemoryStateStore } from "../src/state.ts";
import type { Config } from "../src/config.ts";
import type { Task, Agent } from "../src/types.ts";
import { agent, task } from "./fixtures.ts";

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
  }
  async writeResult(id: string, result: string, outcome: any) {
    const t = this.tasks.get(id)!;
    t.result = result;
    t.outcome = outcome;
  }
  async createChildTask(parent: Task, f: any) {
    const id = `c${this.next++}`;
    const child = task({ id, url: `https://notion.so/${id}`, name: parent.name, parentIds: [parent.id], agentIds: f.agentId ? [f.agentId] : [], hopCount: f.hopCount, attempts: f.attempts });
    this.tasks.set(id, child);
    parent.subTaskIds.push(id);
    return child;
  }
  async log(e: { title: string }) { this.logs.push(e.title); }
}

const config = (over: Partial<Config> = {}): Config => ({
  notionToken: "x", tasksDataSourceId: "", agentsDataSourceId: "", logDataSourceId: "",
  pollIntervalMs: 1000, hopLimit: 4, maxAttempts: 1, stateFile: "", discordWebhookUrl: null,
  openRouterApiKey: null, routerModel: "", dryRun: false,
  agentWake: { "Claude Code (headless)": { adapter: "claude-cli" }, "ChatGPT Dot": { adapter: "schedule" } },
  ...over,
});

function setup(answer: string, code = 0) {
  const claude = agent({ id: "cc", name: "Claude Code (headless)", wakeMethod: null, typicalResponse: "Minutes", dataAllowed: "Anything", goodAt: "coding, research, summaries" });
  const dot = agent({ id: "dot", name: "ChatGPT Dot", goodAt: "writing" });
  const hub = new FakeHub([claude, dot]);
  const sent: string[] = [];
  const prompts: string[] = [];
  const o = new Orchestrator({
    hub, config: config(), store: new MemoryStateStore(),
    notifier: { send: async (m) => void sent.push(m) },
    wake: { env: {}, fetch: fetch, runClaude: async (p) => (prompts.push(p), { code, stdout: JSON.stringify({ result: answer }), stderr: "" }) },
  });
  return { hub, o, sent, prompts };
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
      notifier: { send: async () => {} }, wake: { env: {}, fetch },
    });
    hub.tasks.set("t1", task());
    const report = await o.tick();
    expect(report[0]?.action.kind).toBe("route");
    expect(hub.tasks.get("t1")!.agentIds).toEqual([]);
  });
});
