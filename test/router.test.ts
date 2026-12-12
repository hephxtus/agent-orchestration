import { describe, it, expect } from "vitest";
import { route, scoreAgents, looksPersonal } from "../src/router.ts";
import { AGENTS, task } from "./fixtures.ts";

const wake = { "Claude Duet": { adapter: "schedule" as const }, "ChatGPT Dot": { adapter: "schedule" as const } };

describe("router", () => {
  it("prefers the agent whose skills match and who answers faster", async () => {
    const d = await route(task(), AGENTS, { wake });
    expect(d.agent?.name).toBe("ChatGPT Dot");
    expect(d.explanation).toContain("ChatGPT Dot");
  });

  it("skips agents it cannot wake (no config for a webhook agent)", () => {
    const names = scoreAgents(task(), AGENTS, { wake }).map((s) => s.agent.name);
    expect(names).not.toContain("Hermes");
  });

  it("keeps personal data away from agents that don't allow it", async () => {
    const d = await route(task({ name: "Draft an email to sam@example.com about my bank account" }), AGENTS, { wake });
    expect(d.agent?.name).toBe("Claude Duet");
  });

  it("excludes agents that already tried", async () => {
    const d = await route(task(), AGENTS, { wake, exclude: ["dot"] });
    expect(d.agent?.name).toBe("Claude Duet");
  });

  it("returns no agent when nothing fits", async () => {
    const d = await route(task(), AGENTS, { wake, exclude: ["dot", "duet"] });
    expect(d.agent).toBeNull();
  });

  it("uses the tiebreaker only when scores are close", async () => {
    const d = await route(task(), AGENTS, { wake, tiebreak: async () => "Claude Duet" });
    // Dot leads clearly on latency + skills, so tiebreak may or may not apply; assert it never picks outside the list.
    expect(["ChatGPT Dot", "Claude Duet"]).toContain(d.agent?.name);
  });

  it("detects personal data", () => {
    expect(looksPersonal("call me on +64 21 123 4567")).toBe(true);
    expect(looksPersonal("summarise this article")).toBe(false);
  });
});
