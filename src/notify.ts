import { createHmac } from "node:crypto";

/**
 * Tells Joe about results, questions and approvals. Primary: Hermes's notify webhook, which posts
 * to Joe in Discord. Fallback: a Discord webhook. Always logged to stdout.
 */
export interface Notifier {
  send(message: string): Promise<void>;
  /** Retry messages that couldn't be delivered yet (e.g. Hermes restarting). Called every tick. */
  flush?(): Promise<void>;
}

export interface NotifierOptions {
  discordWebhookUrl?: string | null;
  /** e.g. http://hermes:8644/webhooks/notify, signed with HERMES_WEBHOOK_SECRET */
  hermesNotifyUrl?: string | null;
  hermesWebhookSecret?: string | null;
  fetch?: typeof fetch;
  now?: () => number;
  /** Keep undelivered messages across restarts (the orchestrator may restart itself). */
  persist?: { load(): { message: string; since: number }[]; save(items: { message: string; since: number }[]): void };
}

export function signHermesWebhook(secret: string, ts: number, body: string): string {
  return createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
}

export function makeNotifier(opts: NotifierOptions | string | null, legacyFetch?: typeof fetch): Notifier {
  const o: NotifierOptions = typeof opts === "string" || opts === null ? { discordWebhookUrl: opts, fetch: legacyFetch } : opts;
  const f = o.fetch ?? fetch;
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));

  async function viaHermes(message: string): Promise<boolean> {
    if (!o.hermesNotifyUrl || !o.hermesWebhookSecret) return false;
    try {
      const body = JSON.stringify({ message: message.slice(0, 1900) });
      const ts = now();
      const res = await f(o.hermesNotifyUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Webhook-Timestamp": String(ts),
          "X-Webhook-Signature-V2": signHermesWebhook(o.hermesWebhookSecret, ts, body),
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) console.error(`[notify] Hermes notify returned HTTP ${res.status}`);
      return res.ok;
    } catch (err) {
      console.error("[notify] Hermes notify failed:", String(err));
      return false;
    }
  }

  async function viaDiscord(message: string): Promise<void> {
    if (!o.discordWebhookUrl) return;
    const res = await f(o.discordWebhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // allowed_mentions: none, so task text can never ping anyone
      body: JSON.stringify({ content: message.slice(0, 1900), allowed_mentions: { parse: [] } }),
    });
    if (!res.ok) console.error(`[notify] Discord webhook returned HTTP ${res.status}`);
  }

  // Undelivered messages, retried each tick for up to an hour (Hermes may be restarting).
  const outbox: { message: string; since: number }[] = o.persist?.load() ?? [];
  const keep = () => o.persist?.save([...outbox]);

  async function deliver(message: string): Promise<boolean> {
    if (await viaHermes(message)) return true;
    if (!o.discordWebhookUrl) return false;
    await viaDiscord(message).catch((err) => console.error("[notify] Discord webhook failed:", String(err)));
    return true;
  }

  return {
    async send(message: string) {
      console.log(`[notify] ${message}`);
      if (!o.hermesNotifyUrl && !o.discordWebhookUrl) return;
      if (!(await deliver(message))) {
        outbox.push({ message, since: now() });
        keep();
      }
    },
    async flush() {
      const pending = outbox.splice(0);
      for (const item of pending) {
        if (now() - item.since > 3600) {
          console.error(`[notify] gave up delivering: ${item.message.slice(0, 80)}`);
          continue;
        }
        if (!(await deliver(item.message))) outbox.push(item);
      }
      if (pending.length) keep();
    },
  };
}
