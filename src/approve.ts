/**
 * Discord approvals. Hermes relays Joe's "approve 79" / "deny 79" to POST /approve, but Hermes is
 * an LLM and could be talked into it, so its word alone never approves anything. It must name the
 * Discord message, and the orchestrator fetches that message itself with the bot token and checks
 * that Joe wrote it, after the approval was asked for, and that it names this task and decision.
 */
export type Decision = "approve" | "deny";

export interface DiscordRef {
  channelId: string;
  messageId: string;
}

export interface DiscordMessage {
  authorId: string;
  content: string;
  timestamp: string;
}

export type FetchDiscordMessage = (ref: DiscordRef) => Promise<DiscordMessage | null>;
export type ListDiscordMessages = (channelId: string) => Promise<(DiscordMessage & { id: string })[]>;

const SNOWFLAKE = /^\d{5,25}$/;

export function parseDiscordRef(v: unknown): DiscordRef | null {
  if (!v || typeof v !== "object") return null;
  const { channelId, messageId } = v as Record<string, unknown>;
  if (typeof channelId !== "string" || typeof messageId !== "string") return null;
  return SNOWFLAKE.test(channelId) && SNOWFLAKE.test(messageId) ? { channelId, messageId } : null;
}

export function makeDiscordLister(botToken: string, f: typeof fetch = fetch): ListDiscordMessages {
  return async (channelId) => {
    const res = await f(`https://discord.com/api/v10/channels/${channelId}/messages?limit=50`, {
      headers: { Authorization: `Bot ${botToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return [];
    const list = (await res.json()) as any[];
    return (Array.isArray(list) ? list : [])
      .filter((m) => typeof m?.id === "string" && typeof m?.author?.id === "string" && typeof m?.content === "string")
      .map((m) => ({ id: m.id, authorId: m.author.id, content: m.content, timestamp: String(m.timestamp ?? "") }));
  };
}

export function makeDiscordFetcher(botToken: string, f: typeof fetch = fetch): FetchDiscordMessage {
  return async ({ channelId, messageId }) => {
    const res = await f(`https://discord.com/api/v10/channels/${channelId}/messages/${messageId}`, {
      headers: { Authorization: `Bot ${botToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as any;
    if (typeof j?.author?.id !== "string" || typeof j?.content !== "string") return null;
    return { authorId: j.author.id, content: j.content, timestamp: String(j.timestamp ?? "") };
  };
}

const WORDS: Record<Decision, RegExp> = {
  approve: /\b(approve[ds]?|yes|go ahead|ok(ay)?|do it|confirm(ed)?)\b/i,
  deny: /\b(deny|denied|no|reject(ed)?|cancel(led)?|don'?t|stop)\b/i,
};

/** Why this Discord message doesn't approve/deny this task, or null if it does. */
export function checkApprovalMessage(
  msg: DiscordMessage | null,
  opts: { decision: Decision; taskNumber: number | null; allowedUsers: string[]; askedAt: string | undefined },
): string | null {
  if (!msg) return "couldn't read that Discord message";
  if (!opts.allowedUsers.includes(msg.authorId)) return "that message wasn't written by Joe";
  if (!opts.askedAt) return "no approval was requested for this task";
  if (!msg.timestamp || new Date(msg.timestamp) < new Date(opts.askedAt)) return "that message is older than the approval request";
  const other: Decision = opts.decision === "approve" ? "deny" : "approve";
  if (!WORDS[opts.decision].test(msg.content) || WORDS[other].test(msg.content)) return `that message doesn't clearly say ${opts.decision}`;
  // With several approvals pending, the message must say which task. Always required here:
  // a bare "yes" can't be matched to a task safely.
  if (opts.taskNumber !== null && !new RegExp(`(^|\\D)${opts.taskNumber}(\\D|$)`).test(msg.content)) {
    return `that message doesn't name task ${opts.taskNumber}`;
  }
  return null;
}
