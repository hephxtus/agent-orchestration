import { containerFor } from "./allowlist.ts";
import type { ContainerInfo, DockerClient } from "./docker.ts";
import { authorizeToolCall, type PolicyContext } from "./policy.ts";

export interface BrokerResult {
  ok: boolean;
  reason_code: string;
  info?: ContainerInfo;
}

export interface BrokerDeps {
  docker: Pick<DockerClient, "inspect" | "restart">;
  approvalSecret?: string | undefined;
  restartEnabled?: boolean;
  restartAuth?: "approval" | "bearer";
  nowSec?: () => number;
  sleep?: (ms: number) => Promise<void>;
  healthChecks?: number;
}

export class Broker {
  private deps: BrokerDeps;
  constructor(deps: BrokerDeps) {
    this.deps = deps;
  }

  async execute(call: unknown): Promise<BrokerResult> {
    const ctx: PolicyContext = {
      approvalSecret: this.deps.approvalSecret,
      restartEnabled: this.deps.restartEnabled === true,
      restartAuth: this.deps.restartAuth,
      nowSec: this.deps.nowSec?.(),
    };
    const auth = authorizeToolCall(call, ctx); // always first, before any docker call
    if (auth.decision !== "allow" || !auth.call) return { ok: false, reason_code: auth.reason_code };
    const container = containerFor(auth.call.service);
    if (!container) return { ok: false, reason_code: "unknown_service" };
    try {
      if (auth.call.action !== "restart") {
        return { ok: true, reason_code: auth.reason_code, info: await this.deps.docker.inspect(container) };
      }
      await this.deps.docker.restart(container);
      const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      let info: ContainerInfo | undefined;
      for (let i = 0; i < (this.deps.healthChecks ?? 5); i++) {
        await sleep(2000);
        info = await this.deps.docker.inspect(container);
        if (info.running && (info.health === "healthy" || info.health === "none")) {
          return { ok: true, reason_code: "restarted_healthy", info };
        }
      }
      return { ok: false, reason_code: "unhealthy_after_restart", ...(info ? { info } : {}) };
    } catch {
      return { ok: false, reason_code: "docker_error" };
    }
  }
}
