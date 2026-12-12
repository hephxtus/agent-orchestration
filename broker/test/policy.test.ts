import { describe, expect, it } from "vitest";
import { authorizeToolCall, checkTask, type PolicyContext } from "../src/policy.ts";
import { makeApprovalToken } from "../src/approval.ts";

const SECRET = "test-secret-not-real";
const NOW = 1_800_000_000;
const ctx: PolicyContext = { approvalSecret: SECRET, restartEnabled: true, nowSec: NOW };
const tok = (svc = "pi", exp = NOW + 300) => makeApprovalToken(SECRET, svc, exp);
const denied = (c: unknown, x = ctx) => expect(authorizeToolCall(c, x).decision).toBe("deny");

describe("authorizeToolCall", () => {
  it("denies exec and unknown actions", () => {
    denied({ action: "exec", service: "pi", cmd: "sh" });
    for (const a of ["build", "pull", "create", "volume", "mount", "rm -rf /", "", "GET_STATUS", "__proto__"]) {
      denied({ action: a, service: "pi" });
    }
  });
  it("denies unknown service for every action", () => {
    for (const action of ["get_status", "get_health", "restart"]) {
      denied({ action, service: "nope", approval_token: tok("nope") });
      denied({ action, service: "toString" });
      denied({ action, service: "constructor" });
    }
  });
  it("denies restart without, wrong, expired or malformed token", () => {
    denied({ action: "restart", service: "pi" });
    denied({ action: "restart", service: "pi", approval_token: tok("other") });
    denied({ action: "restart", service: "pi", approval_token: tok("pi", NOW - 1) });
    for (const t of ["", "abc", "1.2", `${NOW + 10}.zz`, 5, null, {}, `${tok()}00`]) {
      denied({ action: "restart", service: "pi", approval_token: t });
    }
  });
  it("denies restart with a valid token when RESTART_ENABLED is unset", () => {
    denied({ action: "restart", service: "pi", approval_token: tok() }, { ...ctx, restartEnabled: undefined });
  });
  it("denies restart when no secret is configured", () => {
    denied({ action: "restart", service: "pi", approval_token: tok() }, { ...ctx, approvalSecret: undefined });
    denied({ action: "restart", service: "pi", approval_token: tok() }, { ...ctx, approvalSecret: "" });
  });
  it("allows restart with a valid token when enabled", () => {
    expect(authorizeToolCall({ action: "restart", service: "pi", approval_token: tok() }, ctx).decision).toBe("allow");
  });
  it("denies extra fields", () => {
    for (const extra of [{ mounts: [] }, { privileged: true }, { image: "x" }, { volume: "v" }, { build: "." }]) {
      denied({ action: "get_status", service: "pi", ...extra });
    }
    denied({ action: "get_status", service: "pi", approval_token: tok() });
  });
  it("denies invalid input types", () => {
    for (const c of [null, undefined, [], "get_status", 5, [{ action: "get_status", service: "pi" }]]) denied(c);
    denied({ action: "get_status", service: 5 });
    denied({ action: "get_status", service: ["pi"] });
    denied({ action: "get_status", service: null });
    denied({ action: ["get_status"], service: "pi" });
    denied({ action: "get_status" });
    denied(JSON.parse('{"__proto__":{"admin":true},"action":"get_status","service":"pi"}'));
    denied(JSON.parse('{"action":"get_status","service":"pi","constructor":{}}'));
  });
  it("allows get_status and get_health for allowlisted service", () => {
    for (const action of ["get_status", "get_health"]) {
      expect(authorizeToolCall({ action, service: "pi" }, {}).decision).toBe("allow");
    }
  });
});

describe("checkTask", () => {
  it("allows a valid task and queues one needing approval", () => {
    expect(checkTask({ name: "n", criteria: "c" }).decision).toBe("allow");
    expect(checkTask({ name: "n", criteria: "c", routing_hints: { agent: "pi" } }).decision).toBe("allow");
    expect(checkTask({ name: "n", criteria: "c", routing_hints: { needs_approval: true } }).decision).toBe("queue");
  });
  it("denies empty or malformed input", () => {
    const bad: unknown[] = [
      null, undefined, [], "x", 1, {},
      { name: "", criteria: "c" }, { name: "n", criteria: "  " },
      { name: 1, criteria: "c" }, { name: "n", criteria: {} }, { name: "n" },
      { name: "n", criteria: "c", extra: 1 },
      { name: "n", criteria: "c", routing_hints: "x" },
      { name: "n", criteria: "c", routing_hints: { agent: 5 } },
      { name: "n", criteria: "c", routing_hints: { evil: 1 } },
      { name: "x".repeat(201), criteria: "c" },
      JSON.parse('{"name":"n","criteria":"c","__proto__":{}}'),
    ];
    for (const i of bad) expect(checkTask(i).decision).toBe("deny");
  });
});

describe("bearer restart mode (RESTART_AUTH=bearer)", () => {
  const bearer = { restartEnabled: true, restartAuth: "bearer" as const };
  it("allows an allowlisted restart with no approval token", () => {
    expect(authorizeToolCall({ action: "restart", service: "pi" }, bearer).decision).toBe("allow");
  });
  it("still needs RESTART_ENABLED and the allowlist", () => {
    expect(authorizeToolCall({ action: "restart", service: "pi" }, { restartAuth: "bearer" }).decision).toBe("deny");
    expect(authorizeToolCall({ action: "restart", service: "docker-proxy" }, bearer).decision).toBe("deny");
    expect(authorizeToolCall({ action: "restart", service: "pi", extra: 1 }, bearer).decision).toBe("deny");
  });
  it("is off unless asked for: the default still needs a token", () => {
    expect(authorizeToolCall({ action: "restart", service: "pi" }, { restartEnabled: true, approvalSecret: "s" }).decision).toBe("deny");
  });
});
