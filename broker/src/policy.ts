import { containerFor } from "./allowlist.ts";
import { verifyApprovalToken } from "./approval.ts";

export type Decision = "allow" | "deny" | "queue";
export interface PolicyResult {
  decision: Decision;
  reason_code: string;
}
export interface ToolCall {
  action: "get_status" | "get_health" | "restart";
  service: string;
  approval_token?: string;
}
export interface AuthResult extends PolicyResult {
  call?: ToolCall;
}
export interface PolicyContext {
  approvalSecret?: string | undefined;
  restartEnabled?: boolean | undefined;
  /**
   * "approval" (default): a restart needs an HMAC approval token. "bearer": BROKER_TOKEN alone
   * may restart allowlisted services (Joe's choice, 2026-12-12); the caller, the orchestrator,
   * enforces Joe's approval of the restart task before it asks. Still needs RESTART_ENABLED.
   */
  restartAuth?: "approval" | "bearer" | undefined;
  nowSec?: number | undefined;
}

const deny = (reason_code: string): PolicyResult => ({ decision: "deny", reason_code });

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

/** Own property names, including a literal "__proto__" key made by JSON.parse. */
function keysOf(o: object): string[] {
  return Object.getOwnPropertyNames(o);
}

export function authorizeToolCall(call: unknown, ctx: PolicyContext = {}): AuthResult {
  if (!isPlainObject(call)) return deny("invalid_shape");
  const allowed = new Set(["action", "service", "approval_token"]);
  if (keysOf(call).some((k) => !allowed.has(k))) return deny("unexpected_field");
  const action = call["action"];
  const service = call["service"];
  if (typeof action !== "string") return deny("invalid_action_type");
  if (action !== "get_status" && action !== "get_health" && action !== "restart") return deny("unknown_action");
  if (typeof service !== "string") return deny("invalid_service_type");
  if (!containerFor(service)) return deny("unknown_service");
  const token = call["approval_token"];

  if (action !== "restart") {
    if (token !== undefined) return deny("unexpected_field");
    return { decision: "allow", reason_code: "read_only_ok", call: { action, service } };
  }
  if (ctx.restartAuth === "bearer") {
    if (!ctx.restartEnabled) return deny("restart_disabled");
    if (token !== undefined) return deny("unexpected_field");
    return { decision: "allow", reason_code: "restart_bearer", call: { action, service } };
  }
  if (typeof token !== "string") return deny("approval_required");
  if (!ctx.restartEnabled) return deny("restart_disabled");
  if (!verifyApprovalToken(ctx.approvalSecret, service, token, ctx.nowSec)) return deny("approval_invalid");
  return { decision: "allow", reason_code: "restart_approved", call: { action, service, approval_token: token } };
}

const MAX_NAME = 200;
const MAX_CRITERIA = 4000;

/** Validates a task before it goes anywhere. Fail closed on any doubt. */
export function checkTask(input: unknown): PolicyResult {
  if (!isPlainObject(input)) return deny("invalid_shape");
  if (keysOf(input).some((k) => k !== "name" && k !== "criteria" && k !== "routing_hints")) return deny("unexpected_field");
  const name = input["name"];
  const criteria = input["criteria"];
  if (typeof name !== "string" || typeof criteria !== "string") return deny("invalid_field_type");
  if (!name.trim() || !criteria.trim()) return deny("empty_field");
  if (name.length > MAX_NAME || criteria.length > MAX_CRITERIA) return deny("too_long");
  const hints = input["routing_hints"];
  if (hints === undefined) return { decision: "allow", reason_code: "ok" };
  if (!isPlainObject(hints)) return deny("invalid_hints");
  if (keysOf(hints).some((k) => k !== "agent" && k !== "needs_approval")) return deny("unexpected_hint");
  const agent = hints["agent"];
  const needsApproval = hints["needs_approval"];
  if (agent !== undefined && (typeof agent !== "string" || agent.length > 100)) return deny("invalid_hints");
  if (needsApproval !== undefined && typeof needsApproval !== "boolean") return deny("invalid_hints");
  if (needsApproval === true) return { decision: "queue", reason_code: "needs_approval" };
  return { decision: "allow", reason_code: "ok" };
}
