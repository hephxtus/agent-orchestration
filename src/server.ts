import { createServer, type Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { Orchestrator } from "./orchestrator.ts";

/**
 * POST /route {"taskId": "<Notion page id or URL>"} with "Authorization: Bearer <ORCHESTRATOR_ROUTE_TOKEN>".
 * Acts on that task right away instead of at the next poll. Polling stays as the backup.
 * Only on the compose network (no published port).
 */
export function pageIdFrom(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const hex = input.replace(/-/g, "").match(/[0-9a-f]{32}(?![0-9a-f])/i)?.[0];
  if (!hex) return null;
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function tokenOk(header: string | undefined, token: string): boolean {
  const got = Buffer.from((header ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

export function makeRouteServer(orch: Pick<Orchestrator, "routeNow">, token: string): Server {
  return createServer(async (req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && req.url === "/health") return send(200, { ok: true });
    if (req.method !== "POST" || req.url !== "/route") return send(404, { error: "not found" });
    if (!tokenOk(req.headers.authorization, token)) return send(401, { error: "unauthorized" });
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 10_000) return send(413, { error: "too large" });
    }
    let taskId: string | null = null;
    try {
      taskId = pageIdFrom(JSON.parse(raw || "{}").taskId);
    } catch {
      return send(400, { error: "body must be JSON" });
    }
    if (!taskId) return send(400, { error: "taskId must be a Notion page id or URL" });
    try {
      const r = await orch.routeNow(taskId);
      console.log(`[route] ${r.task}: ${r.action.kind}${"why" in r.action ? ` (${r.action.why})` : ""}`);
      send(200, { ok: true, task: r.task, action: r.action.kind });
    } catch (err) {
      console.error("[route] failed:", err);
      send(502, { error: String(err instanceof Error ? err.message : err).slice(0, 200) });
    }
  });
}
