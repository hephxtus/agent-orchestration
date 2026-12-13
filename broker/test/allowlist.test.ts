import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SERVICES, containerFor } from "../src/allowlist.ts";
import { authorizeToolCall } from "../src/policy.ts";
import { makeApprovalToken } from "../src/approval.ts";

const root = join(import.meta.dirname, "..", "..");
const mainCompose = readFileSync(join(root, "docker-compose.yml"), "utf8");

/** service name -> container_name for services under `services:` that set one. */
function composeContainers(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let inServices = false;
  let cur: string | null = null;
  for (const line of text.split("\n")) {
    if (/^\S/.test(line)) {
      inServices = /^services:/.test(line);
      cur = null;
      continue;
    }
    if (!inServices) continue;
    const svc = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (svc) {
      cur = svc[1]!;
      continue;
    }
    const cn = /^ {4}container_name:\s*(\S+)\s*$/.exec(line);
    if (cn && cur) out[cur] = cn[1]!;
  }
  return out;
}

describe("allowlist", () => {
  it("matches the long-running services and container names in docker-compose.yml", () => {
    expect(SERVICES).toEqual(composeContainers(mainCompose));
    expect(Object.keys(SERVICES).sort()).toEqual(["hermes", "hermes-reasoning", "orchestrator", "pi"]);
    expect(SERVICES).toEqual({ hermes: "agent-hermes", "hermes-reasoning": "agent-hermes-reasoning", pi: "agent-pi", orchestrator: "agent-orchestrator" });
  });

  it("maps a real service to its container", () => {
    expect(containerFor("pi")).toBe("agent-pi");
  });

  it("refuses the old placeholder, container names, and unknown or odd names", () => {
    const refused = ["test-web", "agent-test-web", "agent-pi", "agent-hermes", "hermes-seed", "PI", " pi", "pi ", "", "__proto__", "constructor", "toString"];
    for (const name of refused) {
      expect(containerFor(name), name).toBeUndefined();
      expect(authorizeToolCall({ action: "get_status", service: name }).decision, name).toBe("deny");
      expect(authorizeToolCall({ action: "get_health", service: name }).decision, name).toBe("deny");
    }
  });

  it("refuses restart of a placeholder even with a valid token", () => {
    const secret = "test-secret-not-real";
    const now = 1_800_000_000;
    const token = makeApprovalToken(secret, "test-web", now + 300);
    const r = authorizeToolCall(
      { action: "restart", service: "test-web", approval_token: token },
      { approvalSecret: secret, restartEnabled: true, nowSec: now },
    );
    expect(r).toMatchObject({ decision: "deny", reason_code: "unknown_service" });
  });
});
