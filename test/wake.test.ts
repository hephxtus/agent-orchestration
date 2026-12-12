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

  it("a2a sends a JSON-RPC message/send", async () => {
    const calls: any[] = [];
    await wakeAgent(agent({ id: "o", name: "OpenClaw" }), task(), { adapter: "a2a", url: "http://oc/a2a" }, { env: {}, fetch: fakeFetch(calls) });
    expect(JSON.parse(calls[0].init.body).method).toBe("message/send");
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
