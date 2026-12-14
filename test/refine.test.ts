import { describe, it, expect } from "vitest";
import { parseRefinement, a2aReplyText, makeHermesRefiner } from "../src/refine.ts";
import { task } from "./fixtures.ts";

describe("Hermes refinement", () => {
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

  it("reads A2A task artifacts and direct messages", () => {
    expect(a2aReplyText({ result: { task: { artifacts: [{ parts: [{ text: "x" }] }] } } })).toBe("x");
    expect(a2aReplyText({ result: { message: { parts: [{ text: "y" }] } } })).toBe("y");
  });

  it("calls Hermes over A2A with the bearer token and parses its answer", async () => {
    let req: any;
    const f = (async (url: any, init: any) => {
      req = { url, init, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ jsonrpc: "2.0", result: { task: { status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ parts: [{ text: '{"kind":"rewrite","name":"N","successCriteria":"C"}' }] }] } } }), { status: 200 });
    }) as typeof fetch;
    const r = await makeHermesRefiner({ adapter: "a2a", url: "http://hermes:9900/", tokenEnv: "T" }, { T: "tok" }, f).refine(task(), "unclear", false, 1);
    expect(r).toMatchObject({ kind: "rewrite", name: "N" });
    expect(req.init.headers.Authorization).toBe("Bearer tok");
    expect(req.body.method).toBe("SendMessage");
  });
});

describe("Hermes refinement, robustness", () => {
  const rw = '{"kind":"rewrite","name":"Write a {short} overview","successCriteria":"300 words"}';
  it("reads a reply where artifact and status message repeat the same JSON", () => {
    const json = { result: { task: { status: { state: "TASK_STATE_COMPLETED", message: { parts: [{ text: rw }] } }, artifacts: [{ parts: [{ text: rw }] }] } } };
    expect(parseRefinement(a2aReplyText(json))).toMatchObject({ kind: "rewrite", name: "Write a {short} overview" });
  });
  it("skips non-refinement JSON and says what it got when there is none", () => {
    expect(parseRefinement('note {"a":1} then ' + rw)).toMatchObject({ kind: "rewrite" });
    expect(() => parseRefinement("Sure, I'll look into it")).toThrow(/Sure, I'll look/);
    expect(() => parseRefinement("")).toThrow(/empty reply/);
  });
  it("polls GetTask when Hermes returns a task still working", async () => {
    const replies = [
      { result: { task: { id: "h1", status: { state: "TASK_STATE_WORKING" } } } },
      { result: { id: "h1", status: { state: "TASK_STATE_WORKING" } } },
      { result: { id: "h1", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ parts: [{ text: rw }] }] } },
    ];
    let i = 0;
    const f = (async () => new Response(JSON.stringify({ jsonrpc: "2.0", ...replies[i++] }), { status: 200 })) as unknown as typeof fetch;
    const r = await makeHermesRefiner({ adapter: "a2a", url: "http://hermes:9900/" }, {}, f, 1).refine(task(), "unsure", false, 1);
    expect(r.kind).toBe("rewrite");
    expect(i).toBe(3);
  });
});

describe("refine prompt", () => {
  it("says agent names don't route, and to ask Joe when a task needs one specific agent", async () => {
    const { refinePrompt } = await import("../src/refine.ts");
    const p = refinePrompt(task({ successCriteria: "one Agent Log entry from Meta Muse" }), "unclear owner", true, 1);
    expect(p).toContain("has no effect: the router picks only from each agent's own description");
    expect(p).toContain("reply ask-joe now");
  });
});
