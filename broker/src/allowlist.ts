// Server-owned allowlist: service ID -> Docker container name. Hard-coded on purpose;
// nothing from a request or the environment can add to it. Placeholders until Joe edits.
export const SERVICES: Readonly<Record<string, string>> = Object.freeze({
  "test-web": "agent-test-web",
});

export function containerFor(service: unknown): string | undefined {
  if (typeof service !== "string") return undefined;
  return Object.hasOwn(SERVICES, service) ? SERVICES[service] : undefined;
}
