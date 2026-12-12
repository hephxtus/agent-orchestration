import { describe, expect, it, vi } from "vitest";
import { Broker } from "../src/broker.ts";
import { DockerClient, type FetchLike } from "../src/docker.ts";
import { makeApprovalToken } from "../src/approval.ts";
import { classify, tighten, type ClassifierFetch } from "../src/classifier.ts";
import { classifierConfigFromEnv } from "../src/classifier-config.ts";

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
  const reply = (route: unknown): ClassifierFetch => async () => ({
    ok: true,
    json: async () => ({ answers: { route } }),
  });
  const choice = (c: string) => reply({ type: "choice", choice: c, probabilities: { [c]: 1 }, confidence: 1 });
  const full = { enabled: "true", apiKey: "k", url: "https://classifier.test/decide", model: "test-model" };

  it("runs by default: unset CLASSIFIER_ENABLED calls the endpoint when the key is set", async () => {
    const f = vi.fn(async () => ({ ok: true, json: async () => ({ answers: { route: { type: "choice", choice: "queue" } } }) }));
    const cfg = classifierConfigFromEnv({ OPENROUTER_API_KEY: "k" });
    expect(cfg.enabled).toBe("true");
    expect(await classify(task, { ...cfg, fetchImpl: f as never })).toBe("queue");
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("runs by default with no flag at all (server deps with no classifier config)", async () => {
    const f = vi.fn(async () => ({ ok: true, json: async () => ({ answers: { route: { type: "choice", choice: "allow" } } }) }));
    expect(await classify(task, { apiKey: "k", fetchImpl: f as never })).toBe("allow");
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("is skipped only when CLASSIFIER_ENABLED is explicitly false, with no network call", async () => {
    const f = vi.fn();
    const g = vi.spyOn(globalThis, "fetch");
    expect(await classify(task, { enabled: "false", fetchImpl: f as never, apiKey: "k" })).toBe("skipped");
    expect(await classify(task, { enabled: " FALSE ", fetchImpl: f as never, apiKey: "k" })).toBe("skipped");
    expect(classifierConfigFromEnv({ CLASSIFIER_ENABLED: "false", OPENROUTER_API_KEY: "k" }).enabled).toBe("false");
    expect(f).not.toHaveBeenCalled();
    expect(g).not.toHaveBeenCalled();
    g.mockRestore();
  });
  it("fails closed on error, bad status, bad output, missing key", async () => {
    const boom: ClassifierFetch = async () => {
      throw new Error("boom");
    };
    const notOk: ClassifierFetch = async () => ({ ok: false, json: async () => ({}) });
    expect(await classify(task, { ...full, fetchImpl: boom })).toBe("deny");
    expect(await classify(task, { ...full, fetchImpl: notOk })).toBe("deny");
    expect(await classify(task, { ...full, fetchImpl: reply(undefined) })).toBe("deny");
    const noKey = vi.fn();
    expect(await classify(task, { ...full, apiKey: undefined, fetchImpl: noKey as never })).toBe("deny");
    expect(noKey).not.toHaveBeenCalled();
  });
  it("reads its key from OPENROUTER_API_KEY only, never CLASSIFIER_API_KEY", () => {
    expect(classifierConfigFromEnv({ OPENROUTER_API_KEY: "k" }).apiKey).toBe("k");
    expect(classifierConfigFromEnv({ CLASSIFIER_API_KEY: "old" }).apiKey).toBeUndefined();
  });
  it("a missing OPENROUTER_API_KEY denies with no network call, even when enabled", async () => {
    const f = vi.fn();
    const g = vi.spyOn(globalThis, "fetch");
    const cfg = classifierConfigFromEnv({ CLASSIFIER_ENABLED: "true", CLASSIFIER_API_KEY: "old" });
    expect(await classify(task, { ...cfg, fetchImpl: f as never })).toBe("deny");
    expect(f).not.toHaveBeenCalled();
    expect(g).not.toHaveBeenCalled();
    g.mockRestore();
  });
  it("denies by default when OPENROUTER_API_KEY is missing, with no network call", async () => {
    const f = vi.fn();
    const g = vi.spyOn(globalThis, "fetch");
    const cfg = classifierConfigFromEnv({});
    expect(cfg.enabled).toBe("true");
    expect(await classify(task, { ...cfg, fetchImpl: f as never })).toBe("deny");
    expect(f).not.toHaveBeenCalled();
    expect(g).not.toHaveBeenCalled();
    g.mockRestore();
  });
  it("uses the code defaults for url and model when env leaves them unset or empty", async () => {
    const f = vi.fn(async () => ({ ok: true, json: async () => ({ answers: { route: { type: "choice", choice: "allow" } } }) }));
    expect(await classify(task, { enabled: "true", apiKey: "k", fetchImpl: f as never })).toBe("allow");
    expect(await classify(task, { ...full, url: "", model: "", fetchImpl: f as never })).toBe("allow");
    for (const [url, init] of f.mock.calls as unknown as [string, { body: string }][]) {
      expect(url).toBe("https://openrouter.ai/api/alpha/decisions");
      expect(JSON.parse(init.body).model).toBe("typesafe/jev-1.14");
    }
  });
  it("a missing key denies with no network call, even with default url and model", async () => {
    const f = vi.fn();
    const g = vi.spyOn(globalThis, "fetch");
    expect(await classify(task, { enabled: "true", fetchImpl: f as never })).toBe("deny");
    expect(await classify(task, { enabled: "true", apiKey: "", fetchImpl: f as never })).toBe("deny");
    expect(f).not.toHaveBeenCalled();
    expect(g).not.toHaveBeenCalled();
    g.mockRestore();
  });
  it("sends the configured url and model with Decisions request shape", async () => {
    const f = vi.fn(async () => ({ ok: true, json: async () => ({ answers: { route: { type: "choice", choice: "allow" } } }) }));
    expect(await classify(task, { ...full, fetchImpl: f as never })).toBe("allow");
    const [url, init] = f.mock.calls[0] as unknown as [string, { headers: Record<string, string>; body: string }];
    const body = JSON.parse(init.body);
    expect(url).toBe(full.url);
    expect(body.model).toBe(full.model);
    expect(body.state).toEqual(task);
    expect(Object.keys(body.questions.route.criteria).sort()).toEqual(["allow", "deny", "queue"]);
    expect(body.provider).toEqual({ zdr: true, data_collection: "deny" });
    expect(init.headers["Authorization"]).toBe("Bearer k");
  });
  it("denies grant-like, refusal or wrong-type replies", async () => {
    expect(await classify(task, { ...full, fetchImpl: async () => ({ ok: true, json: async () => ({ decision: "grant" }) }) })).toBe("deny");
    expect(await classify(task, { ...full, fetchImpl: choice("grant") })).toBe("deny");
    expect(await classify(task, { ...full, fetchImpl: reply({ type: "refusal" }) })).toBe("deny");
    expect(await classify(task, { ...full, fetchImpl: reply({ type: "score", score: 1 }) })).toBe("deny");
    expect(await classify(task, { ...full, fetchImpl: reply({ type: "choice" }) })).toBe("deny");
  });
  it("parses valid advice", async () => {
    expect(await classify(task, { ...full, fetchImpl: choice("queue") })).toBe("queue");
    expect(await classify(task, { ...full, fetchImpl: choice("deny") })).toBe("deny");
  });
  it("can only tighten", () => {
    expect(tighten({ decision: "allow", reason_code: "ok" }, "deny").decision).toBe("deny");
    expect(tighten({ decision: "allow", reason_code: "ok" }, "queue").decision).toBe("queue");
    expect(tighten({ decision: "deny", reason_code: "x" }, "allow").decision).toBe("deny");
    expect(tighten({ decision: "queue", reason_code: "x" }, "allow").decision).toBe("queue");
    expect(tighten({ decision: "deny", reason_code: "x" }, "queue").decision).toBe("deny");
  });
});
