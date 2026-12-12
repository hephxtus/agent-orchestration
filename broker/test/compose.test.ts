import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..", "..");
const mainCompose = readFileSync(join(root, "docker-compose.yml"), "utf8");
const brokerCompose = readFileSync(join(root, "broker", "docker-compose.broker.yml"), "utf8");

/** Text blocks of each service under `services:` (2-space indented keys). */
function serviceBlocks(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let inServices = false;
  let cur: string | null = null;
  for (const line of text.split("\n")) {
    if (/^\S/.test(line)) {
      inServices = /^services:/.test(line);
      cur = null;
      continue;
    }
    if (!inServices) continue;
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) {
      cur = m[1]!;
      out[cur] = "";
      continue;
    }
    if (cur) out[cur] += line + "\n";
  }
  return out;
}
const code = (s: string) =>
  s
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n");

describe("main docker-compose.yml", () => {
  it("never mounts docker.sock or references the broker", () => {
    const c = code(mainCompose);
    expect(c).not.toMatch(/docker\.sock/);
    expect(c).not.toMatch(/broker/i);
    expect(c).not.toMatch(/socket-proxy/);
  });
  it("hermes has no docker.sock or docker CLI", () => {
    const blocks = serviceBlocks(mainCompose);
    expect(Object.keys(blocks)).toContain("hermes");
    for (const name of Object.keys(blocks).filter((n) => n.startsWith("hermes"))) {
      const b = code(blocks[name]!);
      expect(b).not.toMatch(/docker\.sock|DOCKER_HOST|\/usr\/bin\/docker/);
      expect(b).not.toMatch(/\bdocker\b/i);
    }
  });
});

describe("broker compose", () => {
  const blocks = serviceBlocks(brokerCompose);
  it("has no hermes service and no published ports", () => {
    expect(Object.keys(blocks).sort()).toEqual(["broker", "docker-proxy"]);
    expect(code(brokerCompose)).not.toMatch(/^\s*ports:/m);
    expect(code(brokerCompose)).not.toMatch(/hermes/i);
  });
  it("only the proxy mounts docker.sock", () => {
    expect(code(blocks["docker-proxy"]!)).toMatch(/\/var\/run\/docker\.sock/);
    expect(code(blocks["broker"]!)).not.toMatch(/docker\.sock/);
    expect(code(brokerCompose).split("\n").filter((l) => /docker\.sock/.test(l))).toHaveLength(1);
  });
  it("proxy is pinned and locked down", () => {
    const p = blocks["docker-proxy"]!;
    expect(p).toMatch(/image: tecnativa\/docker-socket-proxy:\d/);
    expect(p).toContain('CONTAINERS: "1"');
    for (const k of ["POST", "IMAGES", "EXEC", "VOLUMES", "NETWORKS", "BUILD", "SECRETS", "SERVICES", "SWARM", "AUTH", "SYSTEM"]) {
      expect(p).toContain(`${k}: "0"`);
    }
  });
  it("proxy keeps read_only and has a writable haproxy config path", () => {
    const p = code(blocks["docker-proxy"]!);
    expect(p).toMatch(/read_only: true/);
    expect(p).toMatch(/tmpfs: \[.*\/run.*\]/);
    expect(p).toContain("/run/haproxy.cfg");
    expect(p).not.toMatch(/tmpfs: \[.*\/usr\/local\/etc\/haproxy.*\]/); // would hide the template
  });
  it("the docker socket is mounted into no service except docker-proxy", () => {
    for (const [name, block] of Object.entries(blocks)) {
      if (name === "docker-proxy") continue;
      expect(code(block), name).not.toMatch(/docker\.sock/);
    }
  });
  it("network is internal", () => {
    expect(brokerCompose).toMatch(/internal: true/);
  });
});

describe("broker source", () => {
  const dir = join(root, "broker", "src");
  it("never references docker.sock or a unix socket directly", () => {
    for (const f of readdirSync(dir)) {
      const t = readFileSync(join(dir, f), "utf8");
      expect(t, f).not.toMatch(/docker\.sock|socketPath|\/var\/run/);
      expect(t, f).not.toMatch(/child_process|createConnection/);
    }
  });
  it("hard-codes no model name or classifier endpoint in src or compose", () => {
    // Built from parts so this test file does not match its own pattern.
    const bad = new RegExp(["ki" + "mi", "moon" + "shot", "openrouter" + "\\.ai", "type" + "safe"].join("|"), "i");
    // classifier-config.ts is the one place the classifier's public URL and model defaults live.
    for (const f of readdirSync(dir)) {
      if (f === "classifier-config.ts") continue;
      expect(readFileSync(join(dir, f), "utf8"), f).not.toMatch(bad);
    }
    expect(brokerCompose).not.toMatch(bad);
  });
  it("passes the classifier key as OPENROUTER_API_KEY only, never CLASSIFIER_API_KEY", () => {
    expect(brokerCompose).not.toMatch(/CLASSIFIER_API_KEY/);
    expect(brokerCompose).toMatch(/OPENROUTER_API_KEY: \$\{OPENROUTER_API_KEY:-\}/);
    expect(brokerCompose).toMatch(/CLASSIFIER_ENABLED: "false"/);
  });
  it("has no hardcoded secrets", () => {
    for (const f of readdirSync(dir)) {
      expect(readFileSync(join(dir, f), "utf8"), f).not.toMatch(/sk-[A-Za-z0-9]{10,}/);
    }
  });
});
