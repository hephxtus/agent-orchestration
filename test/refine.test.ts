import { describe, it, expect } from "vitest";
import {
  parseRefinement, refinePrompt, refineSystemPrompt, agentList, makeDirectRefiner, makeHubReader, makeKimiAsker, CRITERIA_WORDS,
} from "../src/refine.ts";
import { agent, task } from "./fixtures.ts";

describe("parsing the refiner's answer", () => {
  it("parses rewrite, split and ask-joe replies, tolerating prose around the JSON", () => {
    expect(parseRefinement('Sure:\n```json\n{"kind":"rewrite","name":"Compare 3 NZ fibre plans","successCriteria":"Table"}\n```')).toMatchObject({ kind: "rewrite", name: "Compare 3 NZ fibre plans" });
    expect(parseRefinement('{"kind":"split","subtasks":[{"name":"A"},{"name":"B"}]}')).toMatchObject({ kind: "split", subtasks: [{ name: "A" }, { name: "B" }] });
    expect(parseRefinement('{"kind":"ask-joe","question":"Which suburb?"}')).toEqual({ kind: "ask-joe", question: "Which suburb?" });
  });

  it("turns a one-item split into a rewrite and rejects junk", () => {
    expect(parseRefinement('{"kind":"split","subtasks":[{"name":"Only one"}]}').kind).toBe("rewrite");
    expect(() => parseRefinement("no idea")).toThrow();
    expect(() => parseRefinement('{"kind":"delete-everything"}')).toThrow();
  });

  it("skips non-refinement JSON and says what it got when there is none", () => {
    const rw = '{"kind":"rewrite","name":"Write a {short} overview","successCriteria":"300 words"}';
    expect(parseRefinement('note {"a":1} then ' + rw)).toMatchObject({ kind: "rewrite", name: "Write a {short} overview" });
    expect(() => parseRefinement("Sure, I'll look into it")).toThrow(/Sure, I'll look/);
    expect(() => parseRefinement("")).toThrow(/empty reply/);
  });
});

describe("refine prompts", () => {
  it("keeps the agent-name rule and asks Joe when a task needs one specific agent", () => {
    const sys = refineSystemPrompt(true);
    expect(sys).toContain("Naming an agent has no effect: the router reads only agent descriptions");
    expect(sys).toContain("reply ask-joe naming the agent and why");
  });

  it("caps criteria but keeps each task's own limits", () => {
    const sys = refineSystemPrompt(false);
    expect(sys).toContain(`At most ${CRITERIA_WORDS} words`);
    expect(sys).toMatch(/Always keep the task's own specifics and limits/);
  });

  it("split mode offers a split; rewrite mode and the depth limit don't", () => {
    expect(refineSystemPrompt(true, true)).toContain('{"kind":"split"');
    expect(refineSystemPrompt(true, true)).toContain("Split mode");
    expect(refineSystemPrompt(false, true)).not.toContain('{"kind":"split"');
    expect(refineSystemPrompt(true, false)).not.toContain('{"kind":"split"');
    expect(refineSystemPrompt(true, false)).toContain("Rewrite mode");
  });

  it("shows agents by description only, never by name", () => {
    const agents = [
      agent({ id: "a", name: "Meta Muse", goodAt: "Facebook Marketplace searches.", notFor: "Coding." }),
      agent({ id: "b", name: "My pi agent", goodAt: "Code changes and PRs.", typicalResponse: "Minutes" }),
      agent({ id: "c", name: "Undescribed" }),
    ];
    const list = agentList(agents);
    expect(list).toBe("1. Good at: Facebook Marketplace searches. Not for: Coding. Responds in: Minutes.\n2. Good at: Code changes and PRs. Responds in: Minutes.");
    const p = refinePrompt(task(), "Jev can't name one clear owner (top pick X 0.6)", true, 2, { agents });
    expect(p).toContain("round 2");
    expect(p).toContain("top pick X 0.6");
    expect(p).not.toMatch(/Meta Muse|My pi agent/);
  });
});

/** A fake OpenRouter: returns the queued replies in order and records each request body. */
function fakeOpenRouter(...replies: any[]) {
  const bodies: any[] = [];
  const f = (async (_url: any, init: any) => {
    bodies.push(JSON.parse(init.body));
    const r = replies[Math.min(bodies.length - 1, replies.length - 1)];
    return new Response(JSON.stringify(r), { status: 200 });
  }) as typeof fetch;
  return { f, bodies };
}
const answer = (content: string, usage: any = {}) => ({ choices: [{ message: { content } }], usage });
const toolCall = (name: string, args: object, id = "c1") => ({ choices: [{ message: { content: "", tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }], usage: { prompt_tokens: 10 } });

describe("direct refiner", () => {
  it("makes one low-effort call with no tools by default and parses the answer", async () => {
    const { f, bodies } = fakeOpenRouter(answer('{"kind":"rewrite","name":"N","successCriteria":"C"}', { prompt_tokens: 900, completion_tokens: 300, cost: 0.004 }));
    const usage: any[] = [];
    const r = await makeDirectRefiner({ apiKey: "k", model: "moonshotai/kimi-k3.1-pro", fetch: f, onUsage: (u) => usage.push(u) }).refine(task(), "unclear", false, 1);
    expect(r).toMatchObject({ kind: "rewrite", name: "N" });
    expect(bodies).toHaveLength(1);
    expect(bodies[0].model).toBe("moonshotai/kimi-k3.1-pro");
    expect(bodies[0].reasoning).toEqual({ effort: "low" });
    expect(bodies[0].tools).toBeUndefined();
    expect(usage[0]).toMatchObject({ promptTokens: 900, completionTokens: 300, cost: 0.004, toolCalls: 0 });
  });

  it("uses the split effort only in split mode", async () => {
    const { f, bodies } = fakeOpenRouter(answer('{"kind":"ask-joe","question":"Q?"}'));
    const ref = makeDirectRefiner({ apiKey: "k", model: "m", effort: "low", splitEffort: "medium", fetch: f });
    await ref.refine(task(), "split it", true, 1);
    await ref.refine(task(), "split it", true, 1, { canSplit: false });
    expect(bodies.map((b) => b.reasoning.effort)).toEqual(["medium", "low"]);
  });

  it("runs read-only tools for the model, then returns its answer", async () => {
    const { f, bodies } = fakeOpenRouter(
      toolCall("read_agent_hub", { ref: "AGTASK-12" }),
      toolCall("ask_kimi", { question: "What is Punch the Monkey?" }, "c2"),
      answer('{"kind":"rewrite","name":"N","successCriteria":"C"}'),
    );
    const asked: string[] = [];
    const ref = makeDirectRefiner({
      apiKey: "k", model: "m", fetch: f,
      tools: { readPage: async (r) => `page ${r}`, askKimi: async (q) => { asked.push(q); return "a viral zoo monkey"; } },
    });
    const r = await ref.refine(task(), "unclear", false, 1);
    expect(r.kind).toBe("rewrite");
    expect(asked).toEqual(["What is Punch the Monkey?"]);
    expect(bodies[0].tools.map((t: any) => t.function.name)).toEqual(["read_agent_hub", "ask_kimi"]);
    const msgs = bodies[2].messages;
    expect(msgs.filter((m: any) => m.role === "tool").map((m: any) => m.content)).toEqual(["page AGTASK-12", "a viral zoo monkey"]);
  });

  it("stops offering tools after the limit, so it must answer", async () => {
    const { f, bodies } = fakeOpenRouter(toolCall("read_agent_hub", { ref: "1" }), toolCall("read_agent_hub", { ref: "2" }), answer('{"kind":"ask-joe","question":"Q?"}'));
    const r = await makeDirectRefiner({ apiKey: "k", model: "m", fetch: f, maxToolCalls: 2, tools: { readPage: async () => "x" } }).refine(task(), "unclear", false, 1);
    expect(r.kind).toBe("ask-joe");
    expect(bodies.map((b) => b.tool_choice ?? "auto")).toEqual(["auto", "auto", "none"]);
  });

  it("reports a tool error to the model instead of failing the refine", async () => {
    const { f, bodies } = fakeOpenRouter(toolCall("ask_kimi", { question: "q" }), answer('{"kind":"ask-joe","question":"Q?"}'));
    await makeDirectRefiner({ apiKey: "k", model: "m", fetch: f, tools: { askKimi: async () => { throw new Error("down"); } } }).refine(task(), "x", false, 1);
    expect(bodies[1].messages.at(-1)).toMatchObject({ role: "tool", content: "error: down" });
  });

  it("throws on an API error, so the round counts as failed", async () => {
    const f = (async () => new Response(JSON.stringify({ error: { message: "no credits" } }), { status: 402 })) as unknown as typeof fetch;
    await expect(makeDirectRefiner({ apiKey: "k", model: "m", fetch: f }).refine(task(), "x", false, 1)).rejects.toThrow(/no credits/);
  });
});

describe("refiner tools", () => {
  const t12 = task({ id: "abcdefabcdefabcdefabcdefabcdefab", taskId: 12, name: "Old task", status: "Done", result: "It worked" });
  const hub = {
    findTaskByNumber: async (n: number) => (n === 12 ? t12 : null),
    getTask: async (id: string) => { if (id === t12.id) return t12; throw new Error("nope"); },
    pageText: async () => "Body text",
  };

  it("reads a task by AGTASK number or id, read-only", async () => {
    const read = makeHubReader(hub);
    const out = await read("AGTASK-12");
    expect(out).toContain("Task: Old task");
    expect(out).toContain("Result: It worked");
    expect(out).toContain("Body text");
    expect(await read(`https://www.notion.so/x-${t12.id}`)).toContain("Task: Old task");
    expect(await read("#99")).toBe("not found");
    expect(await read("hello")).toMatch(/^error:/);
  });

  it("asks Kimi's /ask endpoint with the orchestrator's token", async () => {
    let req: any;
    const f = (async (url: any, init: any) => { req = { url: String(url), init }; return new Response(JSON.stringify({ answer: "42" }), { status: 200 }); }) as typeof fetch;
    expect(await makeKimiAsker("http://reasoner:8670/ask", "tok", f)("q?")).toBe("42");
    expect(req.url).toBe("http://reasoner:8670/ask");
    expect(req.init.headers.Authorization).toBe("Bearer tok");
    expect(JSON.parse(req.init.body)).toEqual({ question: "q?", from: "refiner" });
  });
});
