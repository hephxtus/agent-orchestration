import { createServer, type Server } from "node:http";
import { timingSafeEqual, createHash } from "node:crypto";
import type { Broker } from "./broker.ts";
import { classify, tighten, type ClassifierConfig } from "./classifier.ts";
import { checkTask } from "./policy.ts";

export interface ServerDeps {
  token: string | undefined;
  broker: Pick<Broker, "execute">;
  classifier?: ClassifierConfig;
  maxBodyBytes?: number;
}

function tokenOk(given: string | undefined, expected: string): boolean {
  const h = (s: string) => createHash("sha256").update(s).digest();
  const m = /^Bearer (.+)$/.exec(given ?? "");
  const eq = timingSafeEqual(h(m?.[1] ?? ""), h(expected));
  return eq && m !== null;
}

export function createBrokerServer(deps: ServerDeps): Server {
  const expected = deps.token;
  if (!expected) throw new Error("BROKER_TOKEN is not set; refusing to start");
  const max = deps.maxBodyBytes ?? 16 * 1024;

  return createServer((req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify(body));
    };
    if (!tokenOk(req.headers.authorization, expected)) return send(401, { error: "unauthorized" });
    const path = (req.url ?? "").split("?")[0];
    if (path !== "/action" && path !== "/check-task") return send(404, { error: "not_found" });
    if (req.method !== "POST") return send(405, { error: "method_not_allowed" });
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return send(400, { error: "json_only" });
    if (Number(req.headers["content-length"] ?? 0) > max) return send(413, { error: "too_large" });

    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on("data", (c: Buffer) => {
      if (aborted) return;
      size += c.length;
      if (size > max) {
        aborted = true;
        send(413, { error: "too_large" });
        return;
      }
      chunks.push(c);
    });
    req.on("end", async () => {
      if (aborted) return;
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return send(400, { error: "bad_json" });
      }
      try {
        if (path === "/action") {
          const r = await deps.broker.execute(body);
          const bad = r.reason_code === "docker_error" || r.reason_code === "unhealthy_after_restart";
          return send(r.ok ? 200 : bad ? 502 : 403, r);
        }
        const base = checkTask(body);
        if (base.decision !== "allow") return send(200, base);
        const advice = await classify(body as { name: string; criteria: string }, deps.classifier ?? {});
        return send(200, tighten(base, advice));
      } catch {
        return send(500, { error: "internal" });
      }
    });
  });
}
