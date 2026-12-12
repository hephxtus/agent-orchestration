import { describe, it, expect } from "vitest";
import { restartTargets, makeApprovalToken, makeBrokerClient, serviceForUrl, isHealthy, findApprovalToken } from "../src/broker.ts";
import { makeApprovalToken as brokerMint, verifyApprovalToken } from "../broker/src/approval.ts";

describe("broker client helpers", () => {
  it("spots restart requests and orders the orchestrator last", () => {
    expect(restartTargets("Restart pi")).toEqual(["pi"]);
    expect(restartTargets("Restart the containers")).toEqual(["hermes", "pi", "orchestrator"]);
    expect(restartTargets("please restart all agents")).toEqual(["hermes", "pi", "orchestrator"]);
    expect(restartTargets("restart orchestrator and hermes")).toEqual(["hermes", "orchestrator"]);
    expect(restartTargets("Review the pi agent's scope")).toEqual([]);
    expect(restartTargets("Restart my laptop")).toEqual([]);
    expect(restartTargets("Fix pi's restart loop")).toEqual([]);
    expect(restartTargets("Please restart hermes")).toEqual(["hermes"]);
  });
  it("mints tokens the broker accepts, for that service only", () => {
    const exp = Math.floor(Date.now() / 1000) + 300;
    const t = makeApprovalToken("s3cret", "pi", exp);
    expect(t).toBe(brokerMint("s3cret", "pi", exp));
    expect(verifyApprovalToken("s3cret", "pi", t)).toBe(true);
    expect(verifyApprovalToken("s3cret", "hermes", t)).toBe(false);
    expect(findApprovalToken(`token: ${t}`)).toBe(t);
  });
  it("maps wake URLs to services and reads health", async () => {
    expect(serviceForUrl("http://pi:8650/")).toBe("pi");
    expect(serviceForUrl("https://example.com")).toBeNull();
    const f = (async (_u: any, init: any) => {
      expect(JSON.parse(init.body)).toEqual({ action: "get_health", service: "pi" });
      expect(init.headers.Authorization).toBe("Bearer tok");
      return new Response(JSON.stringify({ ok: true, info: { running: true, health: "healthy", state: "running" } }));
    }) as typeof fetch;
    expect(isHealthy(await makeBrokerClient({ url: "http://broker:8670", token: "tok", fetch: f }).health("pi"))).toBe(true);
  });
});
