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
