import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { wakeAgent } from "../src/wake.ts";
import { loadAgentWakeConfig, loadConfig } from "../src/config.ts";
import { agent, task } from "./fixtures.ts";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const MAIN_MODEL = "anthropic/claude-haiku-5.5";
const REASONING_MODEL = "moonshotai/kimi-k3.1-pro";

// The config lines without comments, so the two Hermes configs can be compared structurally.
const strip = (yaml: string) => yaml.split("\n").map((l) => l.replace(/\s+#.*$/, "").trim()).filter((l) => l && !l.startsWith("#"));

describe("default Hermes model is unchanged", () => {
  it("hermes/config.yaml still defaults to Haiku and has no reasoning model", () => {
    const main = read("hermes/config.yaml");
    expect(main).toContain(`default: "${MAIN_MODEL}"`);
    expect(main).not.toContain("kimi");
  });

  it("the reasoning config differs from the default only in the model line", () => {
    const main = strip(read("hermes/config.yaml"));
    const reasoning = strip(read("hermes/reasoning/config.yaml"));
    expect(reasoning).toContain(`default: "${REASONING_MODEL}"`);
    const diff = (a: string[], b: string[]) => a.filter((l) => !b.includes(l));
    expect(diff(main, reasoning)).toEqual([`default: "${MAIN_MODEL}"`]);
    expect(diff(reasoning, main)).toEqual([`default: "${REASONING_MODEL}"`]);
  });
});

describe("reasoning route is used only for the new agent name", () => {
  const cfg = loadAgentWakeConfig("agents.config.json");

  it("Hermes still wakes on the default Hermes endpoint with its own token", async () => {
    expect(cfg["Hermes"]).toEqual({ adapter: "a2a", url: "http://hermes:9900/", tokenEnv: "HERMES_A2A_TOKEN" });
    const calls: { url: string; init: any }[] = [];
    const f = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ jsonrpc: "2.0", result: { id: "t" } }), { status: 200 });
    }) as typeof fetch;
    await wakeAgent(agent({ id: "h", name: "Hermes" }), task(), cfg["Hermes"]!, { env: { HERMES_A2A_TOKEN: "a" }, fetch: f });
    expect(calls[0]!.url).toBe("http://hermes:9900/");
    expect(calls[0]!.init.headers.Authorization).toBe("Bearer a");
  });

  it("Hermes Reasoning wakes on the reasoning Hermes only", async () => {
    expect(cfg["Hermes Reasoning"]).toEqual({
      adapter: "a2a",
      url: "http://hermes-reasoning:9900/",
      tokenEnv: "HERMES_REASONING_A2A_TOKEN",
    });
    const calls: { url: string; init: any }[] = [];
    const f = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ jsonrpc: "2.0", result: { id: "t" } }), { status: 200 });
    }) as typeof fetch;
    await wakeAgent(agent({ id: "r", name: "Hermes Reasoning" }), task(), cfg["Hermes Reasoning"]!, {
      env: { HERMES_REASONING_A2A_TOKEN: "r" },
      fetch: f,
    });
    expect(calls[0]!.url).toBe("http://hermes-reasoning:9900/");
    expect(calls[0]!.init.headers.Authorization).toBe("Bearer r");
  });

  it("only the new name points at the reasoning container", () => {
    const urls = Object.entries(cfg).filter(([, v]) => v.url?.includes("hermes-reasoning"));
    expect(urls.map(([k]) => k)).toEqual(["Hermes Reasoning"]);
  });
});

describe("Docker rules for the reasoning service", () => {
  const compose = read("docker-compose.yml");
  const block = compose.slice(compose.indexOf("  hermes-reasoning:"), compose.indexOf("  # pi coding worker"));

  it("has no docker socket and no Docker CLI", () => {
    expect(block).not.toMatch(/docker\.sock/);
    expect(compose).not.toMatch(/docker\.sock/);
    expect(block).not.toMatch(/\bdocker\s+(run|exec|ps|compose)\b/);
  });

  it("keeps the SOUL.md and route-mcp.mjs mounts read-only on both Hermes services", () => {
    const route = "./hermes/route-mcp.mjs:/opt/data/route-mcp.mjs:ro";
    expect(compose).toContain(`- ${route}`);
    expect(block).toContain(`- ${route}`);
    // Each Hermes gets its own SOUL.md: the main one on Discord, the reasoning one for hard work.
    expect(compose).toContain("- ./hermes/SOUL.md:/opt/data/SOUL.md:ro");
    expect(block).toContain("- ./hermes/reasoning/SOUL.md:/opt/data/SOUL.md:ro");
    expect(block).not.toContain("- ./hermes/SOUL.md:");
    expect(compose).not.toMatch(/\/opt\/data\/(SOUL\.md|route-mcp\.mjs):(?!ro)/);
  });

  it("reads the OpenRouter key from the environment and keeps the model name out of secrets", () => {
    expect(block).toContain("OPENROUTER_API_KEY: ${OPENROUTER_API_KEY:?");
    expect(block).not.toContain(REASONING_MODEL);
    expect(compose).not.toContain(REASONING_MODEL.split("/")[1]);
    expect(read(".env.example")).toMatch(/^HERMES_REASONING_A2A_TOKEN=$/m);
  });
});

describe("refining goes to the reasoning Hermes, notices stay with the Discord Hermes", () => {
  const compose = read("docker-compose.yml");
  const orch = compose.slice(compose.indexOf("  orchestrator:"));

  it("the orchestrator uses Hermes Reasoning as refiner and Hermes for notices", () => {
    expect(orch).toMatch(/REFINER_AGENT: "Hermes Reasoning"/);
    expect(orch).toMatch(/NOTICE_AGENT: "Hermes"/);
  });

  it("both names resolve to a2a wake configs", () => {
    const cfg = loadAgentWakeConfig("agents.config.json");
    expect(cfg["Hermes Reasoning"]?.adapter).toBe("a2a");
    expect(cfg["Hermes"]?.adapter).toBe("a2a");
  });

  it("the reasoning SOUL.md takes hard work and keeps the refine reply format", () => {
    const soul = read("hermes/reasoning/SOUL.md");
    expect(soul).toContain("Task-routing review, round N");
    expect(soul).toContain('{"kind":"rewrite"');
    expect(soul).toContain('{"kind":"split"');
    expect(soul).toContain('{"kind":"ask-joe"');
    expect(soul).toMatch(/don't reply `OUT OF SCOPE:` just\s+because a task is hard/);
  });
});

describe("loadConfig: refiner and notice agents are separate settings", () => {
  const withEnv = async (env: Record<string, string | undefined>, fn: () => Promise<void> | void) => {
    const saved = { ...process.env };
    Object.assign(process.env, { NOTION_TOKEN: "x" }, env);
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
    try { await fn(); } finally { process.env = saved; }
  };

  it("both default to Hermes", async () => {
    await withEnv({ REFINER_AGENT: undefined, NOTICE_AGENT: undefined }, () => {
      const c = loadConfig();
      expect(c.refinerAgent).toBe("Hermes");
      expect(c.noticeAgent).toBe("Hermes");
    });
  });

  it("REFINER_AGENT does not move notices", async () => {
    await withEnv({ REFINER_AGENT: "Hermes Reasoning", NOTICE_AGENT: undefined }, () => {
      const c = loadConfig();
      expect(c.refinerAgent).toBe("Hermes Reasoning");
      expect(c.noticeAgent).toBe("Hermes");
    });
  });
});
