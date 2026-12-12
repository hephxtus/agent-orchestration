import { createHmac } from "node:crypto";

/**
 * Client for the Docker broker (broker/). The orchestrator is its only caller: it checks agent
 * containers' health and, only with a restart approval token from Joe, asks for a restart.
 * The broker enforces its own allowlist and approval rules; this client never holds the secret.
 */
export interface ContainerInfo {
  name?: string;
  state?: string;
  /** The broker reports state as "status" and the restart count as "restart_count". */
  status?: string;
  restart_count?: number;
  running?: boolean;
  health?: string;
  restartCount?: number;
}

export interface BrokerResult {
  ok: boolean;
  reason_code?: string;
  info?: ContainerInfo;
}

export interface BrokerClient {
  health(service: string): Promise<BrokerResult>;
  /** approvalToken only when the broker runs in approval-token mode. */
  restart(service: string, approvalToken?: string): Promise<BrokerResult>;
}

/** Broker-allowlisted compose services (broker/src/allowlist.ts). */
export const BROKER_SERVICES = ["hermes", "pi", "orchestrator"] as const;

/** An agent's compose service, from its wake URL host (http://pi:8650/ -> "pi"). */
export function serviceForUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const host = new URL(url).hostname;
    return (BROKER_SERVICES as readonly string[]).includes(host) ? host : null;
  } catch {
    return null;
  }
}

/** A container is fine when it runs and its healthcheck (if any) passes. */
export function isHealthy(r: BrokerResult): boolean {
  return Boolean(r.ok && r.info?.running && (r.info.health === "healthy" || r.info.health === "none" || !r.info.health));
}

export function describe(r: BrokerResult): string {
  if (!r.ok) return `broker said ${r.reason_code ?? "error"}`;
  const i = r.info ?? {};
  const restarts = i.restartCount ?? i.restart_count;
  return `${i.state ?? i.status ?? "unknown"}${i.health && i.health !== "none" ? `, ${i.health}` : ""}${restarts ? `, ${restarts} restarts` : ""}`;
}

export function makeBrokerClient(opts: { url: string; token: string; fetch?: typeof fetch; timeoutMs?: number }): BrokerClient {
  const f = opts.fetch ?? fetch;
  async function call(body: Record<string, unknown>, timeoutMs = opts.timeoutMs ?? 10_000): Promise<BrokerResult> {
    try {
      const res = await f(new URL("/action", opts.url), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = (await res.json().catch(() => null)) as BrokerResult | null;
      return json && typeof json.ok === "boolean" ? json : { ok: false, reason_code: `http_${res.status}` };
    } catch (err) {
      return { ok: false, reason_code: `unreachable: ${String(err instanceof Error ? err.message : err).slice(0, 80)}` };
    }
  }
  return {
    health: (service) => call({ action: "get_health", service }),
    restart: (service, approval_token) => call({ action: "restart", service, ...(approval_token ? { approval_token } : {}) }, 120_000),
  };
}

/** Restart approval tokens look like "<expiresAt>.<64 hex>" (broker/src/approval.ts). */
export function findApprovalToken(text: string): string | null {
  return text.match(/\b\d{1,12}\.[0-9a-f]{64}\b/)?.[0] ?? null;
}

/**
 * "Restart pi" -> ["pi"]; "restart the containers" / "restart all agents" -> every service.
 * The orchestrator always goes last (restarting it ends this process). Not a restart task -> [].
 */
export function restartTargets(text: string): string[] {
  // Only a request that STARTS with the verb ("Restart pi", "Please restart the containers"),
  // so "Fix pi's restart loop" stays an ordinary task for an agent.
  if (!/^\s*(please\s+|can you\s+|could you\s+)?(re-?start|reboot)\b/i.test(text)) return [];
  const named = BROKER_SERVICES.filter((s) => new RegExp(`\\b${s}\\b`, "i").test(text) || (s === "pi" && /\bpi agent\b/i.test(text)));
  const all = /\b(all|every|the)\s+(the\s+)?(containers|agents|services)\b|\b(containers|services)\b/i.test(text);
  const out = named.length ? named : all ? [...BROKER_SERVICES] : [];
  return [...out.filter((s) => s !== "orchestrator"), ...out.filter((s) => s === "orchestrator")];
}

/** Mint a short-lived restart approval token (same scheme as broker/src/approval.ts). */
export function makeApprovalToken(secret: string, service: string, expiresAt: number): string {
  return `${expiresAt}.${createHmac("sha256", secret).update(`restart:${service}:${expiresAt}`).digest("hex")}`;
}
