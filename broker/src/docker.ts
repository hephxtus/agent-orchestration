// Tiny audited Docker client. Only talks HTTP to a docker-socket-proxy (DOCKER_PROXY_URL).
// Never touches the unix socket. Never returns env, mounts, labels, command or logs.
export type FetchLike = (url: string, init?: { method?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface ContainerInfo {
  name: string;
  status: string;
  running: boolean;
  health: string;
  restart_count: number;
}

function str(v: unknown, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}
function rec(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

export function sanitize(raw: unknown): ContainerInfo {
  const r = rec(raw);
  const state = rec(r["State"]);
  const health = rec(state["Health"]);
  const rc = r["RestartCount"];
  return {
    name: str(r["Name"], "").replace(/^\//, ""),
    status: str(state["Status"], "unknown"),
    running: state["Running"] === true,
    health: str(health["Status"], "none"),
    restart_count: typeof rc === "number" && Number.isFinite(rc) ? rc : 0,
  };
}

export class DockerClient {
  private base: string;
  private fetchImpl: FetchLike;
  private timeoutMs: number;
  constructor(proxyUrl: string, fetchImpl: FetchLike = fetch as unknown as FetchLike, timeoutMs = 5000) {
    const u = new URL(proxyUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("DOCKER_PROXY_URL must be http(s)");
    this.base = u.origin;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async inspect(container: string): Promise<ContainerInfo> {
    const res = await this.fetchImpl(`${this.base}/containers/${encodeURIComponent(container)}/json`, {
      method: "GET",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`docker proxy returned ${res.status}`);
    return sanitize(await res.json());
  }

  /** Only called by the broker when RESTART_ENABLED=true and approval passed. */
  async restart(container: string): Promise<void> {
    const res = await this.fetchImpl(`${this.base}/containers/${encodeURIComponent(container)}/restart?t=10`, {
      method: "POST",
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`docker proxy returned ${res.status}`);
  }
}
