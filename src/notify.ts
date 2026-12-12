/** Tells Joe about results, questions and approvals. Discord webhook if configured, else stdout. */
export interface Notifier {
  send(message: string): Promise<void>;
}

export function makeNotifier(discordWebhookUrl: string | null, f: typeof fetch = fetch): Notifier {
  return {
    async send(message: string) {
      console.log(`[notify] ${message}`);
      if (!discordWebhookUrl) return;
      const res = await f(discordWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // allowed_mentions: none, so task text can never ping anyone
        body: JSON.stringify({ content: message.slice(0, 1900), allowed_mentions: { parse: [] } }),
      });
      if (!res.ok) console.error(`[notify] Discord webhook returned HTTP ${res.status}`);
    },
  };
}
