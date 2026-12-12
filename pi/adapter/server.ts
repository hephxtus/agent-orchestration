// Thin adapter that turns A2A (JSON-RPC) and webhook requests into `pi` runs.
// Runs on Node 24 with built-in type stripping: keep to erasable TypeScript syntax.
//
//   GET  /health                        liveness
//   GET  /.well-known/agent-card.json   A2A Agent Card
//   POST /                              A2A JSON-RPC: SendMessage / message/send, GetTask
//   POST /webhook                       {"task": "...", "taskId"?: "..."}  -> {"status","result"}
//                                       status: done | needs_input | rejected (out of scope) | failed
//
// Auth: every POST needs `Authorization: Bearer <PI_A2A_TOKEN>`. /webhook also accepts an
// HMAC signature instead (X-Webhook-Timestamp + X-Webhook-Signature-V2 = hex HMAC-SHA256 of
// "<timestamp>.<body>" with PI_WEBHOOK_SECRET), the same scheme Hermes uses.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

const PORT = Number(process.env.PI_ADAPTER_PORT ?? 8650);
const TOKEN = process.env.PI_A2A_TOKEN ?? "";
const WEBHOOK_SECRET = process.env.PI_WEBHOOK_SECRET ?? "";
const MODEL = process.env.PI_MODEL ?? "openrouter/anthropic/claude-haiku-5.5";
const WORKDIR = process.env.PI_WORKDIR ?? "/workspace";
const TIMEOUT_MS = Number(process.env.PI_TIMEOUT_SEC ?? 1800) * 1000;
const PUBLIC_URL = process.env.PI_PUBLIC_URL ?? `http://pi:${PORT}/`;
const MAX_BODY = 1_000_000;

if (TOKEN.length < 16) {
  console.error("PI_A2A_TOKEN must be set (16+ chars). Refusing to start.");
  process.exit(1);
}

type RunResult = { ok: boolean; text: string; costUsd?: number; error?: string };
type TaskRecord = { id: string; contextId: string; state: string; text: string; updatedAt: string };

const tasks = new Map<string, TaskRecord>();

// One pi run at a time; others wait their turn.
let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.catch(() => undefined);
  return next;
}

function log(msg: string, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), msg, ...extra }));
}

// Runs `pi --mode json` and returns the final assistant text. JSONL is split on LF only
// (pi's docs: readline also splits on Unicode separators, which breaks records).
function runPi(prompt: string, model: string): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn("pi", ["--mode", "json", "--model", model, prompt], {
      cwd: WORKDIR,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    let lastAssistant = "";
    let lastError = "";
    let costUsd = 0;
    let stderr = "";
    const timer = setTimeout(() => {
      lastError = `timed out after ${TIMEOUT_MS / 1000}s`;
      child.kill("SIGTERM");
    }, TIMEOUT_MS);

    const handle = (line: string): void => {
      if (!line.trim()) return;
      let ev: any;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.type === "message_end" && ev.message?.role === "assistant") {
        const m = ev.message;
        const text = Array.isArray(m.content)
          ? m.content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join("")
          : typeof m.content === "string" ? m.content : "";
        if (text.trim()) lastAssistant = text;
        if (m.errorMessage) lastError = String(m.errorMessage);
        const c = m.usage?.cost?.total;
        if (typeof c === "number") costUsd += c;
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        handle(buf.slice(0, i).replace(/\r$/, ""));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => { stderr = (stderr + c).slice(-4000); });
    child.on("close", (code) => {
      clearTimeout(timer);
      handle(buf);
      const ok = code === 0 && !lastError && lastAssistant.length > 0;
      resolve({
        ok,
        text: lastAssistant || lastError || stderr.trim() || `pi exited with code ${code}`,
        costUsd,
        error: ok ? undefined : lastError || `exit ${code}: ${stderr.trim().slice(-500)}`,
      });
    });
  });
}

type Hints = { work_kind?: unknown; difficulty?: unknown; model?: unknown };

// Routing hints from the orchestrator (A2A message metadata or webhook body). The model hint is
// used only when it is an OpenRouter model id; difficulty and work kind are passed to pi as text
// so its instructions can decide whether to hand the work to Claude Code.
function applyHints(prompt: string, hints: Hints | undefined): { prompt: string; model: string } {
  const h = hints ?? {};
  const model = typeof h.model === "string" && /^openrouter\/[\w.-]+\/[\w.:-]+$/.test(h.model) ? h.model : MODEL;
  const bits: string[] = [];
  if (typeof h.difficulty === "string" && /^(trivial|routine|hard|expert)$/.test(h.difficulty)) bits.push(`difficulty=${h.difficulty}`);
  if (typeof h.work_kind === "string" && /^[\w -]{1,40}$/.test(h.work_kind)) bits.push(`work_kind=${h.work_kind}`);
  return { prompt: bits.length ? `[Routing hints: ${bits.join(", ")}]\n\n${prompt}` : prompt, model };
}

async function runTask(rawPrompt: string, contextId: string, id = randomUUID(), hints?: Hints): Promise<TaskRecord> {
  const { prompt, model } = applyHints(rawPrompt, hints);
  const rec: TaskRecord = { id, contextId, state: "TASK_STATE_WORKING", text: "", updatedAt: new Date().toISOString() };
  tasks.set(id, rec);
  log("task start", { id, chars: prompt.length, model, difficulty: hints?.difficulty ?? null });
  const t0 = Date.now();
  const r = await enqueue(() => runPi(prompt, model));
  rec.text = r.text;
  rec.state = !r.ok ? "TASK_STATE_FAILED"
    : /^\s*OUT OF SCOPE:/i.test(r.text) ? "TASK_STATE_REJECTED"
    : /^\s*NEEDS INPUT:/i.test(r.text) ? "TASK_STATE_INPUT_REQUIRED" : "TASK_STATE_COMPLETED";
  rec.updatedAt = new Date().toISOString();
  log("task end", { id, state: rec.state, ms: Date.now() - t0, costUsd: r.costUsd, error: r.error });
  if (tasks.size > 500) tasks.delete(tasks.keys().next().value as string);
  return rec;
}

function a2aTask(rec: TaskRecord): Record<string, unknown> {
  const msg = { role: "ROLE_AGENT", parts: [{ text: rec.text }], messageId: randomUUID(), contextId: rec.contextId, taskId: rec.id };
  return {
    id: rec.id,
    contextId: rec.contextId,
    status: { state: rec.state, message: msg, timestamp: rec.updatedAt },
    artifacts: rec.state === "TASK_STATE_COMPLETED" ? [{ artifactId: randomUUID(), name: "result", parts: [{ text: rec.text }] }] : [],
  };
}

const card = {
  name: "pi",
  description: "pi coding agent: code changes, scripts, repo work and debugging. Can hand large jobs to headless Claude Code.",
  version: "1.0.0",
  url: PUBLIC_URL,
  supportedInterfaces: [{ url: PUBLIC_URL, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  capabilities: { streaming: false, pushNotifications: false },
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
  security: [{ bearer: [] }],
  skills: [
    { id: "coding", name: "Coding", description: "Write, fix, refactor and review code in a workspace.", tags: ["code", "git", "debug"] },
    { id: "claude-code", name: "Claude Code delegation", description: "Runs headless Claude Code for substantial coding tasks.", tags: ["claude", "code"] },
  ],
};

function send(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
  res.end(data);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error("too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function bearerOk(req: IncomingMessage): boolean {
  const h = req.headers.authorization ?? "";
  return h.startsWith("Bearer ") && safeEqual(h.slice(7).trim(), TOKEN);
}

function hmacOk(req: IncomingMessage, body: string): boolean {
  if (!WEBHOOK_SECRET) return false;
  const ts = String(req.headers["x-webhook-timestamp"] ?? "");
  const sig = String(req.headers["x-webhook-signature-v2"] ?? "").replace(/^sha256=/, "");
  if (!ts || !sig || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const want = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
  return safeEqual(sig, want);
}

function textFromMessage(msg: any): string {
  const parts: any[] = Array.isArray(msg?.parts) ? msg.parts : [];
  return parts.map((p) => (typeof p?.text === "string" ? p.text : p?.data !== undefined ? JSON.stringify(p.data) : "")).join("\n").trim();
}

async function handleRpc(body: string, res: ServerResponse): Promise<void> {
  let rpc: any;
  try { rpc = JSON.parse(body); } catch { return send(res, 200, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
  const id = rpc?.id ?? null;
  const method = String(rpc?.method ?? "");
  const params = rpc?.params ?? {};
  const fail = (code: number, message: string) => send(res, 200, { jsonrpc: "2.0", id, error: { code, message } });

  if (method === "SendMessage" || method === "message/send") {
    const msg = params.message ?? {};
    const text = textFromMessage(msg);
    if (!text) return fail(-32602, "message has no text parts");
    const contextId = String(msg.contextId ?? params.contextId ?? randomUUID());
    // A context already being worked on (e.g. the same Agent Hub task woken twice) is not
    // started again: the caller gets the running task back.
    const running = [...tasks.values()].find((t) => t.contextId === contextId && t.state === "TASK_STATE_WORKING");
    if (running) {
      log("duplicate wake ignored", { id: running.id, contextId });
      return send(res, 200, { jsonrpc: "2.0", id, result: { task: a2aTask(running) } });
    }
    const taskId = randomUUID();
    const run = runTask(text, contextId, taskId, msg.metadata ?? params.metadata);
    // Non-blocking callers (configuration.blocking=false or returnImmediately) get the working
    // task now and poll GetTask with its id.
    const cfgParams = params.configuration ?? {};
    if (cfgParams.blocking === false || cfgParams.returnImmediately === true) {
      run.catch((err) => log("task error", { id: taskId, error: String(err) }));
      return send(res, 200, { jsonrpc: "2.0", id, result: { task: a2aTask(tasks.get(taskId)!) } });
    }
    const rec = await run;
    return send(res, 200, { jsonrpc: "2.0", id, result: { task: a2aTask(rec) } });
  }
  if (method === "GetTask" || method === "tasks/get") {
    const rec = tasks.get(String(params.id ?? ""));
    return rec ? send(res, 200, { jsonrpc: "2.0", id, result: a2aTask(rec) }) : fail(-32001, "Task not found");
  }
  return fail(-32601, `Method not supported: ${method}`);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/v1/health")) {
      return send(res, 200, { status: "ok", agent: "pi", busy: tasks.size > 0 && [...tasks.values()].some((t) => t.state === "TASK_STATE_WORKING") });
    }
    if (req.method === "GET" && (url.pathname === "/.well-known/agent-card.json" || url.pathname === "/.well-known/agent.json")) {
      return send(res, 200, card);
    }
    if (req.method !== "POST") return send(res, 404, { error: "not found" });

    let body: string;
    try { body = await readBody(req); } catch { return send(res, 413, { error: "body too large" }); }

    if (url.pathname === "/") {
      if (!bearerOk(req)) return send(res, 401, { error: "unauthorized" });
      return await handleRpc(body, res);
    }
    if (url.pathname === "/webhook") {
      if (!bearerOk(req) && !hmacOk(req, body)) return send(res, 401, { error: "unauthorized" });
      let payload: any;
      try { payload = JSON.parse(body); } catch { return send(res, 400, { error: "bad json" }); }
      const task = String(payload?.task ?? payload?.prompt ?? "").trim();
      if (!task) return send(res, 400, { error: "missing task" });
      const rec = await runTask(task, String(payload?.contextId ?? randomUUID()), String(payload?.taskId ?? randomUUID()), payload?.metadata ?? payload);
      const status = rec.state === "TASK_STATE_COMPLETED" ? "done" : rec.state === "TASK_STATE_INPUT_REQUIRED" ? "needs_input"
        : rec.state === "TASK_STATE_REJECTED" ? "rejected" : "failed";
      return send(res, 200, { taskId: rec.id, status, result: rec.text });
    }
    return send(res, 404, { error: "not found" });
  } catch (err) {
    log("request error", { error: String(err) });
    if (!res.headersSent) send(res, 500, { error: "internal error" });
  }
});

// Long pi runs: don't let Node's default timeouts cut the response.
server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.listen(PORT, "0.0.0.0", () => log("pi adapter listening", { port: PORT, model: MODEL }));
