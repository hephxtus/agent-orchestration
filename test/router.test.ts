import { describe, it, expect } from "vitest";
import { scoreAgents, looksPersonal } from "../src/router.ts";
import { AGENTS, task } from "./fixtures.ts";

// The keyword scorer: hard filters plus the fallback ranking used when Jev is unavailable.
const wake = { "Claude Duet": { adapter: "schedule" as const }, "ChatGPT Dot": { adapter: "schedule" as const } };
const names = (opts: Parameters<typeof scoreAgents>[2], t = task()) => scoreAgents(t, AGENTS, opts).map((s) => s.agent.name);

describe("rule filters and fallback scorer", () => {
  it("ranks the agent whose skills match and who answers faster first", () => {
    expect(names({ wake })[0]).toBe("ChatGPT Dot");
  });
  it("skips agents it cannot wake (no config for a webhook agent)", () => {
    expect(names({ wake })).not.toContain("Hermes");
  });
  it("keeps personal data away from agents that don't allow it", () => {
    expect(names({ wake }, task({ name: "Draft an email to sam@example.com about my bank account" }))).toEqual(["Claude Duet"]);
  });
  it("excludes agents that already tried", () => {
    expect(names({ wake, exclude: ["dot"] })).toEqual(["Claude Duet"]);
    expect(names({ wake, exclude: ["dot", "duet"] })).toEqual([]);
  });
  it("detects personal data", () => {
    expect(looksPersonal("call me on +64 21 123 4567")).toBe(true);
    expect(looksPersonal("summarise this article")).toBe(false);
  });
});
