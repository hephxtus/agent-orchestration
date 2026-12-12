import { describe, expect, it, vi } from "vitest";
import { Broker } from "../src/broker.ts";
import { DockerClient, type FetchLike } from "../src/docker.ts";
import { makeApprovalToken } from "../src/approval.ts";
import { classify, tighten, type ClassifierFetch } from "../src/classifier.ts";

const SECRET = "test-secret-not-real";
const NOW = 1_800_000_000;

const RAW = {
  Name: "/agent-test-web",
  RestartCount: 2,
  State: { Status: "running", Running: true, Health: { Status: "healthy", Log: [{ Output: "LOGSECRET" }] } },
  Config: { Env: ["API_KEY=hunter2"], Cmd: ["run"], Labels: { a: "b" } },
  Mounts: [{ Source: "/etc" }],
  HostConfig: { Binds: ["/x:/y"] },
};

function fakeProxy(raw: unknown = RAW) {
  const calls: { url: string; method: string }[] = [];
  const impl: FetchLike = async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET" });
    return { ok: true, status: 200, json: async () => raw };
  };
  return { calls, impl };
}
function mk(opts: { restartEnabled?: boolean; secret?: string | undefined } = {}) {
  const p = fakeProxy();
  const broker = new Broker({
    docker: new DockerClient("http://docker-proxy:2375", p.impl),
    approvalSecret: "secret" in opts ? opts.secret : SECRET,
    restartEnabled: opts.restartEnabled ?? false,
    nowSec: () => NOW,
    sleep: async () => {},
  });
  return { broker, calls: p.calls };
}
const validToken = () => makeApprovalToken(SECRET, "test-web", NOW + 60);

describe("broker", () => {
  it("returns only sanitized fields", async () => {
    const { broker, calls } = mk();
    for (const action of ["get_status", "get_health"]) {
      const r = await broker.execute({ action, service: "test-web" });
      expect(r.ok).toBe(true);
      expect(r.info).toEqual({ name: "agent-test-web", status: "running", running: true, health: "healthy", restart_count: 2 });
      const s = JSON.stringify(r);
      for (const bad of ["hunter2", "API_KEY", "LOGSECRET", "/etc", "Binds", "Labels", "Cmd"]) expect(s).not.toContain(bad);
    }
    expect(calls.every((c) => c.method === "GET" && c.url === "http://docker-proxy:2375/containers/agent-test-web/json")).toBe(true);
  });
  it("makes no docker call for denied requests", async () => {
    const { broker, calls } = mk();
    const bad = [
      { action: "exec", service: "test-web" },
      { action: "get_status", service: "x" },
      { action: "restart", service: "test-web" },
    ];
    for (const c of bad) expect((await broker.execute(c)).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
  it("denies a valid restart token when RESTART_ENABLED is off", async () => {
    const { broker, calls } = mk({ restartEnabled: false });
    const r = await broker.execute({ action: "restart", service: "test-web", approval_token: validToken() });
    expect(r.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
  it("restarts with valid token when enabled, then health checks", async () => {
    const { broker, calls } = mk({ restartEnabled: true });
    const r = await broker.execute({ action: "restart", service: "test-web", approval_token: validToken() });
    expect(r.ok).toBe(true);
    expect(r.reason_code).toBe("restarted_healthy");
    expect(calls.map((c) => c.method)).toEqual(["POST", "GET"]);
  });
  it("never restarts without a secret", async () => {
    const { broker, calls } = mk({ restartEnabled: true, secret: undefined });
    const r = await broker.execute({ action: "restart", service: "test-web", approval_token: validToken() });
    expect(r.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe("classifier", () => {
  const task = { name: "n", criteria: "c" };
  const reply = (content: unknown): ClassifierFetch => async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content } }] }),
  });

  it("is off by default and makes no network call", async () => {
    const f = vi.fn();
    const g = vi.spyOn(globalThis, "fetch");
    expect(await classify(task, { fetchImpl: f as never, apiKey: "k" })).toBe("skipped");
    expect(await classify(task, { enabled: "TRUE", fetchImpl: f as never, apiKey: "k" })).toBe("skipped");
    expect(f).not.toHaveBeenCalled();
    expect(g).not.toHaveBeenCalled();
    g.mockRestore();
  });
  it("fails closed on error, bad status, bad output, missing key", async () => {
    const on = { enabled: "true", apiKey: "k" };
    const boom: ClassifierFetch = async () => {
      throw new Error("boom");
    };
    const notOk: ClassifierFetch = async () => ({ ok: false, json: async () => ({}) });
    expect(await classify(task, { ...on, fetchImpl: boom })).toBe("deny");
    expect(await classify(task, { ...on, fetchImpl: notOk })).toBe("deny");
    expect(await classify(task, { ...on, fetchImpl: reply("not json") })).toBe("deny");
    expect(await classify(task, { ...on, fetchImpl: reply('{"decision":"grant"}') })).toBe("deny");
    expect(await classify(task, { enabled: "true", fetchImpl: reply("{}") })).toBe("deny");
  });
  it("parses valid advice", async () => {
    expect(await classify(task, { enabled: "true", apiKey: "k", fetchImpl: reply('{"decision":"queue"}') })).toBe("queue");
  });
  it("can only tighten", () => {
    expect(tighten({ decision: "allow", reason_code: "ok" }, "deny").decision).toBe("deny");
    expect(tighten({ decision: "allow", reason_code: "ok" }, "queue").decision).toBe("queue");
    expect(tighten({ decision: "deny", reason_code: "x" }, "allow").decision).toBe("deny");
    expect(tighten({ decision: "queue", reason_code: "x" }, "allow").decision).toBe("queue");
    expect(tighten({ decision: "deny", reason_code: "x" }, "queue").decision).toBe("deny");
  });
});
