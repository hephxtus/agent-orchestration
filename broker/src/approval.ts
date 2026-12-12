import { createHmac, timingSafeEqual } from "node:crypto";

// Token format: "<expiresAt>.<hex hmac>", expiresAt = unix seconds.
// HMAC-SHA256(secret, "restart:" + service + ":" + expiresAt)
function mac(secret: string, service: string, expiresAt: number): Buffer {
  return createHmac("sha256", secret).update(`restart:${service}:${expiresAt}`).digest();
}

export function makeApprovalToken(secret: string, service: string, expiresAt: number): string {
  return `${expiresAt}.${mac(secret, service, expiresAt).toString("hex")}`;
}

const TOKEN_RE = /^(\d{1,12})\.([0-9a-f]{64})$/;

export function verifyApprovalToken(
  secret: string | undefined,
  service: string,
  token: unknown,
  nowSec: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!secret || typeof token !== "string") return false; // no secret => always deny
  const m = TOKEN_RE.exec(token);
  if (!m) return false;
  const expiresAt = Number(m[1]);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= nowSec) return false;
  const given = Buffer.from(m[2]!, "hex");
  const expected = mac(secret, service, expiresAt);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
