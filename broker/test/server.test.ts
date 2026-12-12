import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Broker } from "../src/broker.ts";
import { createBrokerServer } from "../src/server.ts";

const TOKEN = "t".repeat(24);
let server: Server;
let base: string;

beforeAll(async () => {
  const docker = {
    inspect: async () => ({ name: "agent-test-web", status: "running", running: true, health: "none", restart_count: 0 }),
    restart: async () => {},
  };
  // Policy-only tests: the classifier is explicitly off here. Its default-on behaviour is tested below.
  server = createBrokerServer({
    token: TOKEN,
    broker: new Broker({ docker }),
    maxBodyBytes: 1024,
    classifier: { enabled: "false" },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(
  () =>
    new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    }),
);

const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const post = (path: string, body: string, headers: Record<string, string> = auth) =>
  fetch(base + path, { method: "POST", headers, body });

describe("server", () => {
  it("classifier is on by default: with no key, check-task fails closed with no network call", async () => {
    const f = vi.fn();
    const docker = { inspect: async () => ({}), restart: async () => {} };
    const s = createBrokerServer({
      token: TOKEN,
      broker: new Broker({ docker: docker as never }),
      maxBodyBytes: 1024,
      classifier: { fetchImpl: f as never }, // no apiKey, no enabled flag: default on
    });
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/check-task`;
      const r = await fetch(url, { method: "POST", headers: auth, body: JSON.stringify({ name: "n", criteria: "c" }) });
      expect(await r.json()).toEqual({ decision: "deny", reason_code: "classifier_deny" });
      expect(f).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections(); });
    }
  });
  it("refuses to start without a token", () => {
    const broker = new Broker({ docker: {} as never });
    expect(() => createBrokerServer({ token: undefined, broker })).toThrow();
    expect(() => createBrokerServer({ token: "", broker })).toThrow();
  });
  it("401 without or with wrong token", async () => {
    expect((await post("/action", "{}", { "content-type": "application/json" })).status).toBe(401);
    expect((await post("/action", "{}", { ...auth, authorization: "Bearer nope" })).status).toBe(401);
    expect((await fetch(base + "/action")).status).toBe(401);
  });
  it("404 unknown path, 405 GET on /action", async () => {
    expect((await fetch(base + "/nope", { headers: auth })).status).toBe(404);
    expect((await fetch(base + "/action", { headers: auth })).status).toBe(405);
  });
  it("400 on bad JSON or non-JSON content type", async () => {
    expect((await post("/action", "{nope")).status).toBe(400);
    expect((await post("/action", "{}", { ...auth, "content-type": "text/plain" })).status).toBe(400);
  });
  it("413 on oversize body", async () => {
    expect((await post("/action", JSON.stringify({ pad: "x".repeat(5000) }))).status).toBe(413);
  });
  it("403 on denied action, 200 on allowed", async () => {
    expect((await post("/action", JSON.stringify({ action: "exec", service: "test-web" }))).status).toBe(403);
    expect((await post("/action", JSON.stringify({ action: "get_status", service: "test-web" }))).status).toBe(200);
  });
  it("check-task returns a decision", async () => {
    const r = await post("/check-task", JSON.stringify({ name: "n", criteria: "c" }));
    expect(await r.json()).toEqual({ decision: "allow", reason_code: "ok" });
    const d = await post("/check-task", JSON.stringify({ name: "" }));
    expect(((await d.json()) as { decision: string }).decision).toBe("deny");
  });
});
