// Server-owned allowlist: compose service name -> Docker container name, taken from the
// long-running services in docker-compose.yml. Hard-coded on purpose; nothing from a request
// or the environment can add to it. hermes-seed is a one-shot copy job and is left out.
// test/allowlist.test.ts checks this list against docker-compose.yml so they cannot drift.
export const SERVICES: Readonly<Record<string, string>> = Object.freeze({
  hermes: "agent-hermes",
  "hermes-reasoning": "agent-hermes-reasoning",
  pi: "agent-pi",
  orchestrator: "agent-orchestrator",
});

export function containerFor(service: unknown): string | undefined {
  if (typeof service !== "string") return undefined;
  return Object.hasOwn(SERVICES, service) ? SERVICES[service] : undefined;
}
