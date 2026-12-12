// route-mcp: a tiny stdio MCP server that gives Hermes one tool, route_task, which asks the
// orchestrator to route an Agent Hub task now instead of waiting for its next poll.
// The bearer token comes from ORCHESTRATOR_ROUTE_TOKEN (set via config.yaml mcp_servers env)
// and never reaches the model or the terminal.
import { createInterface } from "node:readline";

const URL = process.env.ORCHESTRATOR_ROUTE_URL || "http://orchestrator:8660/route";
const TOKEN = process.env.ORCHESTRATOR_ROUTE_TOKEN || "";

const TOOL = {
  name: "route_task",
  description:
    "Call right after creating a Queued Agent Hub task: asks the orchestrator to route and wake it now. " +
    "Pass the new task's Notion page id or URL (not AGTASK-n). Safe to skip if it fails; the orchestrator also polls.",
  inputSchema: {
    type: "object",
    properties: { taskId: { type: "string", description: "Notion page id (dashed or not) or page URL of the task" } },
    required: ["taskId"],
  },
};

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const text = (id, t, isError = false) => reply(id, { content: [{ type: "text", text: t }], isError });

async function route(id, taskId) {
  if (!TOKEN) return text(id, "Instant routing isn't set up (no ORCHESTRATOR_ROUTE_TOKEN). The task will be routed on the next poll.", true);
  if (typeof taskId !== "string" || !taskId.trim()) return text(id, "taskId is required.", true);
  try {
    const res = await fetch(URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: taskId.trim() }),
      signal: AbortSignal.timeout(60_000),
    });
    const body = (await res.text()).slice(0, 1500);
    if (!res.ok) return text(id, `Orchestrator returned ${res.status}: ${body}. The task will still be routed on the next poll.`, true);
    return text(id, `Routed: ${body}`);
  } catch (err) {
    return text(id, `Couldn't reach the orchestrator (${err?.message ?? err}). The task will be routed on the next poll.`, true);
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg ?? {};
  if (id === undefined || id === null) return; // notifications
  if (method === "initialize") {
    return reply(id, {
      protocolVersion: params?.protocolVersion ?? "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "orchestrator-route", version: "1.0.0" },
    });
  }
  if (method === "tools/list") return reply(id, { tools: [TOOL] });
  if (method === "tools/call") {
    if (params?.name !== "route_task") return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown tool" } });
    return void route(id, params?.arguments?.taskId);
  }
  if (method === "ping") return reply(id, {});
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
});
