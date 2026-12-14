import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { wakeAgent } from "../src/wake.ts";
import { loadAgentWakeConfig, loadConfig } from "../src/config.ts";
import { agent, task } from "./fixtures.ts";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

describe("permissions: Hermes has no web, Kimi has web and no Notion", () => {
  it("no Hermes surface has a tool that can reach the web", () => {
    const cfg = read("hermes/config.yaml");
    const block = cfg.slice(cfg.indexOf("platform_toolsets:"), cfg.indexOf("# Webhook routes"));
    for (const tool of ["web", "terminal", "code_execution", "delegation", "browser"]) {
      expect(block, tool).not.toMatch(new RegExp(`[\\[ ,]${tool}[\\],]`));
    }
    expect(cfg).toContain('default: "anthropic/claude-haiku-5.5"');
  });

  it("Hermes's SOUL says it has no web access and no longer reviews tasks", () => {
    const soul = read("hermes/SOUL.md");
    expect(soul).toContain("You have no web access anywhere");
    expect(soul).not.toContain("Task-routing review");
    expect(soul).not.toMatch(/quick web lookup/);
  });

  it("the Kimi container gets the OpenRouter key and its tokens, and nothing for Notion", () => {
    const compose = read("docker-compose.yml");
    const block = compose.slice(compose.indexOf("  reasoner:"), compose.indexOf("  # pi coding worker"));
    expect(block).toContain("OPENROUTER_API_KEY: ${OPENROUTER_API_KEY:?");
    expect(block).toContain("KIMI_A2A_TOKEN: ${KIMI_A2A_TOKEN:?");
    expect(block).not.toMatch(/NOTION|docker\.sock|volumes:/);
    expect(compose).not.toMatch(/hermes-reasoning|REFINER_AGENT|HERMES_REASONING/);
  });

  it("Kimi's own code calls only OpenRouter, with web search as its one tool", () => {
    const src = read("kimi/server.ts");
    expect(src).not.toMatch(/NOTION_TOKEN|notion\.com|@notionhq/i);
    expect(src.match(/https:\/\/[\w./-]+/g)).toEqual(["https://openrouter.ai/api/v1/chat/completions"]);
    expect(src).toContain('tools: [{ type: "openrouter:web_search"');
  });

  it("Kimi's SOUL names no other agent", () => {
    const soul = read("kimi/SOUL.md");
    for (const name of ["Hermes", "pi ", "Dot", "Duet", "Muse", "Claude"]) expect(soul, name).not.toContain(name);
  });
});

describe("wiring", () => {
  const cfg = loadAgentWakeConfig("agents.config.json");

  it("Kimi (and the old row name, until it is renamed) wakes the Kimi service", async () => {
    for (const name of ["Kimi", "Hermes Reasoning"]) {
      expect(cfg[name]).toEqual({ adapter: "a2a", url: "http://reasoner:8670/", tokenEnv: "KIMI_A2A_TOKEN" });
    }
    const calls: { url: string; init: any }[] = [];
    const f = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ jsonrpc: "2.0", result: { task: { id: "t" } } }), { status: 200 });
    }) as typeof fetch;
    const r = await wakeAgent(agent({ id: "k", name: "Kimi" }), task(), cfg["Kimi"]!, { env: { KIMI_A2A_TOKEN: "k" }, fetch: f });
    expect(r.a2aTaskId).toBe("t");
    expect(calls[0]!.url).toBe("http://reasoner:8670/");
    expect(calls[0]!.init.headers.Authorization).toBe("Bearer k");
  });

  it("the orchestrator refines with a direct call and can ask Kimi; pi gets ask-kimi", () => {
    const compose = read("docker-compose.yml");
    const orch = compose.slice(compose.indexOf("  orchestrator:"));
    expect(orch).toMatch(/REFINER_MODEL: "moonshotai\/kimi-k3\.1-pro"/);
    expect(orch).toContain("KIMI_ASK_URL:");
    expect(orch).toContain("KIMI_A2A_TOKEN: ${KIMI_A2A_TOKEN:-}");
    const pi = compose.slice(compose.indexOf("  pi:"), compose.indexOf("  orchestrator:"));
    expect(pi).toContain("KIMI_PI_TOKEN: ${KIMI_PI_TOKEN:-}");
    // Headless Claude Code never sees pi's Kimi token.
    expect(read("pi/Dockerfile")).toMatch(/env -u NOTION_TOKEN[^\n]*-u KIMI_PI_TOKEN[^\n]*claude-real/);
    expect(read("pi/AGENTS.md")).toContain("## Asking Kimi");
  });

  it("the tokens are generated on redeploy and listed in .env.example", () => {
    expect(read(".env.example")).toMatch(/^KIMI_A2A_TOKEN=$/m);
    expect(read(".env.example")).toMatch(/^KIMI_PI_TOKEN=$/m);
    expect(read("scripts/new-agent-secrets.ps1")).toContain("'KIMI_A2A_TOKEN', 'KIMI_PI_TOKEN'");
    expect(read("scripts/redeploy.ps1")).toContain("docker compose up -d --build reasoner");
  });

  it("loadConfig: refiner defaults to Kimi at low effort; notices stay with Hermes", () => {
    const saved = { ...process.env };
    Object.assign(process.env, { NOTION_TOKEN: "x" });
    for (const k of ["REFINER_MODEL", "REFINER_EFFORT", "REFINER_SPLIT_EFFORT", "KIMI_ASK_URL", "NOTICE_AGENT"]) delete process.env[k];
    try {
      const c = loadConfig();
      expect(c.refinerModel).toBe("moonshotai/kimi-k3.1-pro");
      expect(c.refinerEffort).toBe("low");
      expect(c.refinerSplitEffort).toBe("low");
      expect(c.kimiAskUrl).toBeNull();
      expect(c.noticeAgent).toBe("Hermes");
      process.env.REFINER_SPLIT_EFFORT = "medium";
      expect(loadConfig().refinerSplitEffort).toBe("medium");
      process.env.REFINER_SPLIT_EFFORT = "huge";
      expect(() => loadConfig()).toThrow(/REFINER_SPLIT_EFFORT/);
    } finally {
      process.env = saved;
    }
  });
});

describe("Kimi service", () => {
  const ORCH = "orch-token-0123456789";
  const PI = "pi-token-0123456789ab";
  let mod: typeof import("../kimi/server.ts");
  let base = "";
  const realFetch = globalThis.fetch;
  const sent: any[] = [];
  let reply: any = { choices: [{ message: { content: "Answer." } }], usage: {} };

  beforeAll(async () => {
    Object.assign(process.env, { KIMI_A2A_TOKEN: ORCH, KIMI_PI_TOKEN: PI, OPENROUTER_API_KEY: "or-key", KIMI_NO_LISTEN: "1" });
    // OpenRouter is faked; calls to the local test server go through.
    globalThis.fetch = (async (url: any, init: any) => {
      if (String(url).startsWith("https://openrouter.ai/")) {
        sent.push(JSON.parse(init.body));
        return new Response(JSON.stringify(reply), { status: 200 });
      }
      return realFetch(url, init);
    }) as typeof fetch;
    mod = await import("../kimi/server.ts");
    await new Promise<void>((r) => mod.server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(mod.server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    mod.server.close();
    globalThis.fetch = realFetch;
  });

  const post = (path: string, token: string, body: unknown) =>
    realFetch(`${base}${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });

  it("picks reasoning effort from Jev's difficulty", () => {
    expect([mod.effortFor("trivial"), mod.effortFor("routine"), mod.effortFor(undefined), mod.effortFor("hard"), mod.effortFor("expert")]).toEqual(["low", "low", "low", "medium", "high"]);
  });

  it("adds cited sources the answer doesn't already show", () => {
    const ann = [{ type: "url_citation", url_citation: { url: "https://a.example" } }, { type: "url_citation", url_citation: { url: "https://b.example" } }];
    expect(mod.withSources("See https://a.example.", ann)).toBe("See https://a.example.\n\nSources:\n- https://b.example");
    expect(mod.withSources("Plain.", undefined)).toBe("Plain.");
  });

  it("maps reply prefixes to A2A states", () => {
    expect(mod.stateFor({ ok: true, text: "OUT OF SCOPE: long research" })).toBe("TASK_STATE_REJECTED");
    expect(mod.stateFor({ ok: true, text: "NEEDS INPUT: which city?" })).toBe("TASK_STATE_INPUT_REQUIRED");
    expect(mod.stateFor({ ok: true, text: "Done." })).toBe("TASK_STATE_COMPLETED");
    expect(mod.stateFor({ ok: false, text: "x" })).toBe("TASK_STATE_FAILED");
  });

  it("refuses unknown tokens, and pi's token outside /ask", async () => {
    expect((await post("/ask", "nope", { question: "q" })).status).toBe(401);
    expect((await post("/", PI, { jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "x" } })).status).toBe(404);
  });

  it("answers pi's quick question with one web-search call", async () => {
    sent.length = 0;
    reply = { choices: [{ message: { content: "Use a worktree." } }], usage: { prompt_tokens: 900, cost: 0.002 } };
    const res = await post("/ask", PI, { question: "How do I avoid touching main?", effort: "medium" });
    expect(await res.json()).toEqual({ answer: "Use a worktree." });
    expect(sent).toHaveLength(1);
    expect(sent[0].tools).toEqual([{ type: "openrouter:web_search", parameters: { max_results: 5 } }]);
    expect(sent[0].reasoning).toEqual({ effort: "medium" });
    expect(sent[0].messages[1].content).toContain("Quick question from the coding agent");
  });

  it("runs an orchestrator task over A2A and reports it via GetTask", async () => {
    reply = { choices: [{ message: { content: "Plan: 1. ..." } }], usage: {} };
    const send = await post("/", ORCH, {
      jsonrpc: "2.0", id: 1, method: "SendMessage",
      params: { message: { parts: [{ text: "Plan the migration" }], contextId: "c1", metadata: { difficulty: "hard" } }, configuration: { blocking: true } },
    });
    const t = (await send.json()).result.task;
    expect(t.status.state).toBe("TASK_STATE_COMPLETED");
    expect(t.artifacts[0].parts[0].text).toBe("Plan: 1. ...");
    expect(sent.at(-1).reasoning).toEqual({ effort: "medium" });
    const get = await post("/", ORCH, { jsonrpc: "2.0", id: 2, method: "GetTask", params: { id: t.id } });
    expect((await get.json()).result.status.state).toBe("TASK_STATE_COMPLETED");
  });
});
