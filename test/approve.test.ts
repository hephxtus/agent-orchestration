import { describe, it, expect } from "vitest";
import { checkApprovalMessage } from "../src/approve.ts";
import { signHermesWebhook, makeNotifier } from "../src/notify.ts";

const JOE = "111111";
const asked = "2026-12-12T09:00:00Z";
const msg = (content: string, authorId = JOE, timestamp = "2026-12-12T09:01:00Z") => ({ id: String(Math.random()).slice(2, 12), authorId, content, timestamp });

describe("checkApprovalMessage", () => {
  const opts = { decision: "approve" as const, taskNumber: 79, allowedUsers: [JOE], askedAt: asked };
  it("accepts Joe's own, later message naming the task", () => {
    expect(checkApprovalMessage(msg("approve #79"), opts)).toBeNull();
  });
  it("refuses someone else, an older message, a vague or contradictory one, or the wrong task", () => {
    expect(checkApprovalMessage(msg("approve #79", "222"), opts)).toMatch(/Joe/);
    expect(checkApprovalMessage(msg("approve #79", JOE, "2026-12-12T08:00:00Z"), opts)).toMatch(/older/);
    expect(checkApprovalMessage(msg("approve"), opts)).toMatch(/name task 79/);
    expect(checkApprovalMessage(msg("approve #179"), opts)).toMatch(/name task 79/);
    expect(checkApprovalMessage(msg("don't approve #79"), opts)).toMatch(/clearly/);
    expect(checkApprovalMessage(msg("approve #79"), { ...opts, askedAt: undefined })).toMatch(/no approval/);
  });
});

describe("notifier via Hermes", () => {
  it("signs the body for Hermes and falls back to the Discord webhook", async () => {
    const calls: { url: string; init: any }[] = [];
    let hermesUp = true;
    const f = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return new Response("{}", { status: String(url).includes("hermes") && !hermesUp ? 503 : 200 });
    }) as typeof fetch;
    const n = makeNotifier({ hermesNotifyUrl: "http://hermes:8644/webhooks/notify", hermesWebhookSecret: "s", discordWebhookUrl: "https://discord.test/wh", fetch: f, now: () => 1700000000 });
    await n.send("hello");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.headers["X-Webhook-Signature-V2"]).toBe(signHermesWebhook("s", 1700000000, calls[0]!.init.body));
    hermesUp = false;
    await n.send("again");
    expect(calls.map((c) => c.url)).toEqual(["http://hermes:8644/webhooks/notify", "http://hermes:8644/webhooks/notify", "https://discord.test/wh"]);
  });
});


describe("notifier outbox", () => {
  it("keeps a message Hermes couldn't take and delivers it later", async () => {
    let up = false;
    const got: string[] = [];
    const f = (async (_u: any, init: any) => {
      if (!up) return new Response("", { status: 503 });
      got.push(JSON.parse(init.body).message);
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const n = makeNotifier({ hermesNotifyUrl: "http://hermes:8644/webhooks/notify", hermesWebhookSecret: "s", fetch: f, now: () => 1700000000 });
    await n.send("Approval needed: restart pi (#81)");
    expect(got).toEqual([]);
    up = true;
    await n.flush!();
    expect(got).toEqual(["Approval needed: restart pi (#81)"]);
    await n.flush!();
    expect(got).toHaveLength(1);
  });
});
