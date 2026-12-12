import { describe, it, expect } from "vitest";
import type { AddressInfo } from "node:net";
import { makeRouteServer, pageIdFrom } from "../src/server.ts";

describe("POST /route", () => {
  async function serve() {
    const calls: string[] = [];
    const srv = makeRouteServer({ routeNow: async (id: string) => (calls.push(id), { task: "#1 x", action: { kind: "route" } as any }), approve: async () => ({ ok: true, code: 200, why: "approved" }) }, "secret-token");
    await new Promise<void>((r) => srv.listen(0, r));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/route`;
    return { calls, url, close: () => srv.close() };
  }

  it("routes with the right token", async () => {
    const s = await serve();
    const r = await fetch(s.url, { method: "POST", headers: { authorization: "Bearer secret-token" }, body: JSON.stringify({ taskId: "https://app.notion.com/p/Name-434f1b97e24b81d0ab39d26e35892f84" }) });
    expect(r.status).toBe(200);
    expect(s.calls).toEqual(["434f1b97-e24b-81d0-ab39-d26e35892f84"]);
    s.close();
  });

  it("refuses a wrong token and a bad id", async () => {
    const s = await serve();
    expect((await fetch(s.url, { method: "POST", headers: { authorization: "Bearer nope" }, body: "{}" })).status).toBe(401);
    expect((await fetch(s.url, { method: "POST", headers: { authorization: "Bearer secret-token" }, body: JSON.stringify({ taskId: "AGTASK-5" }) })).status).toBe(400);
    expect(s.calls).toEqual([]);
    s.close();
  });

  it("parses dashed and undashed page ids", () => {
    expect(pageIdFrom("434f1b97-e24b-81d0-ab39-d26e35892f84")).toBe("434f1b97-e24b-81d0-ab39-d26e35892f84");
    expect(pageIdFrom("434f1b97e24b81d0ab39d26e35892f84")).toBe("434f1b97-e24b-81d0-ab39-d26e35892f84");
  });
});
