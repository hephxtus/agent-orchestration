import { describe, it, expect } from "vitest";
import { wakeAgent, parseClaudeAnswer, claudeEnv } from "../src/wake.ts";
import { agent, task } from "./fixtures.ts";

function fakeFetch(calls: { url: string; init: any }[]): typeof fetch {
  return (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
}

describe("wake adapters", () => {
  it("webhook posts the task link with a bearer token from env", async () => {
    const calls: any[] = [];
    const r = await wakeAgent(agent({ id: "h", name: "Hermes" }), task(), { adapter: "webhook", url: "http://hermes/hook", tokenEnv: "HT" }, { env: { HT: "secret" }, fetch: fakeFetch(calls) });
    expect(r.ok).toBe(true);
    expect(calls[0].init.headers.Authorization).toBe("Bearer secret");
    expect(JSON.parse(calls[0].init.body).task.url).toBe("https://notion.so/t1");
  });

  it("a2a sends a v1.0 JSON-RPC SendMessage", async () => {
    const calls: any[] = [];
    await wakeAgent(agent({ id: "o", name: "Hermes" }), task(), { adapter: "a2a", url: "http://hermes:9900/" }, { env: {}, fetch: fakeFetch(calls) });
    const body = JSON.parse(calls[0].init.body);
    expect(body.method).toBe("SendMessage");
    expect(body.params.message.role).toBe("ROLE_USER");
    expect(body.params.message.parts[0].text).toContain("https://notion.so/t1");
  });

  it("treats a JSON-RPC error reply as a failed wake", async () => {
    const f = (async () => new Response(JSON.stringify({ jsonrpc: "2.0", error: { message: "unauthorized" } }), { status: 200 })) as typeof fetch;
    const r = await wakeAgent(agent({ id: "o", name: "Hermes" }), task(), { adapter: "a2a", url: "http://hermes:9900/" }, { env: {}, fetch: f });
    expect(r).toMatchObject({ ok: false, detail: "JSON-RPC error: unauthorized" });
  });

  it("schedule-only agents need no call", async () => {
    const r = await wakeAgent(agent({ id: "d", name: "Dot" }), task(), undefined, { env: {}, fetch: fakeFetch([]) });
    expect(r.ok).toBe(true);
  });

  it("fails clearly when a token env var is missing", async () => {
    await expect(
      wakeAgent(agent({ id: "h", name: "Hermes" }), task(), { adapter: "webhook", url: "http://x", tokenEnv: "NOPE" }, { env: {}, fetch: fakeFetch([]) }),
    ).rejects.toThrow("NOPE is not set");
  });

  it("parses claude -p JSON output and the OUTCOME line", () => {
    expect(parseClaudeAnswer({ code: 0, stdout: JSON.stringify({ result: "All good\nOUTCOME: Done" }), stderr: "" })).toEqual({ text: "All good", outcome: "Done" });
    expect(parseClaudeAnswer({ code: 1, stdout: "", stderr: "boom" }).outcome).toBe("Failed");
    expect(parseClaudeAnswer({ code: 0, stdout: "no marker", stderr: "" }).outcome).toBe("Needs input");
  });

  it("passes only the Claude token, not other secrets, to the CLI", () => {
    const env = claudeEnv({ PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "t", NOTION_TOKEN: "n", OPENROUTER_API_KEY: "o" });
    expect(env).toEqual({ PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "t" });
  });
});

import { pollA2ATask } from "../src/wake.ts";

describe("non-blocking A2A", () => {
  const cfg = { adapter: "a2a" as const, url: "http://pi:8650/" };

  it("asks for a non-blocking reply and returns the agent's task id", async () => {
    let body: any;
    const f = (async (_u: any, init: any) => {
      body = JSON.parse(init.body);
      return new Response(JSON.stringify({ jsonrpc: "2.0", result: { task: { id: "pi-1", status: { state: "TASK_STATE_WORKING" } } } }), { status: 200 });
    }) as typeof fetch;
    const r = await wakeAgent(agent({ id: "p", name: "My pi agent" }), task(), cfg, { env: {}, fetch: f });
    expect(body.params.configuration).toMatchObject({ blocking: false });
    expect(r).toMatchObject({ ok: true, a2aTaskId: "pi-1" });
  });

  it("treats a timeout as sent and running, not as a failure", async () => {
    const f = (async () => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); }) as typeof fetch;
    const r = await wakeAgent(agent({ id: "p", name: "My pi agent" }), task(), cfg, { env: {}, fetch: f });
    expect(r.ok).toBe(true);
  });

  it("treats a refused connection as a failed wake", async () => {
    const f = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    const r = await wakeAgent(agent({ id: "p", name: "My pi agent" }), task(), cfg, { env: {}, fetch: f });
    expect(r.ok).toBe(false);
  });

  const reply = (result: unknown) => (async () => new Response(JSON.stringify({ jsonrpc: "2.0", result }), { status: 200 })) as unknown as typeof fetch;
  it("maps GetTask states to outcomes", async () => {
    expect(await pollA2ATask(cfg, "x", { env: {}, fetch: reply({ id: "x", status: { state: "TASK_STATE_WORKING" } }) })).toEqual({ done: false });
    expect(await pollA2ATask(cfg, "x", { env: {}, fetch: reply({ id: "x", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ parts: [{ text: "PR opened" }] }] }) })).toEqual({ done: true, text: "PR opened", outcome: "Done" });
    expect(await pollA2ATask(cfg, "x", { env: {}, fetch: reply({ id: "x", status: { state: "TASK_STATE_INPUT_REQUIRED", message: { parts: [{ text: "NEEDS INPUT: which repo?" }] } } }) })).toMatchObject({ outcome: "Needs input", text: "NEEDS INPUT: which repo?" });
    expect(await pollA2ATask(cfg, "x", { env: {}, fetch: reply({ id: "x", status: { state: "TASK_STATE_FAILED" } }) })).toMatchObject({ outcome: "Failed" });
  });

  it("counts a task the agent no longer knows as failed", async () => {
    const f = (async () => new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Task not found" } }), { status: 200 })) as unknown as typeof fetch;
    expect(await pollA2ATask(cfg, "x", { env: {}, fetch: f })).toMatchObject({ done: true, outcome: "Failed" });
  });
});

import { wakeMessage } from "../src/wake.ts";

describe("wake brief", () => {
  it("carries the whole brief and tells the agent to reply, not to edit Notion", () => {
    const m = wakeMessage(task({ taskId: 18, successCriteria: "A table" }), agent({ id: "p", name: "My pi agent" }), "Step 1: read the repo");
    expect(m).toContain("AGTASK-18");
    expect(m).toContain("Success criteria: A table");
    expect(m).toContain("Step 1: read the repo");
    expect(m).toContain("reply with your result");
    expect(m).not.toContain("write Result and Outcome");
  });

  it("takes a webhook agent's immediate answer", async () => {
    const f = (async () => new Response(JSON.stringify({ taskId: "w1", status: "rejected", result: "this is travel booking" }), { status: 200 })) as unknown as typeof fetch;
    const r = await wakeAgent(agent({ id: "p", name: "pi" }), task(), { adapter: "webhook", url: "http://pi:8650/webhook" }, { env: {}, fetch: f });
    expect(r.result).toEqual({ text: "OUT OF SCOPE: this is travel booking", outcome: "Blocked" });
  });
});
