import { Client } from "@notionhq/client";
import type { Agent, Task, LogKind, Outcome, TaskStatus } from "./types.ts";

// Loose shapes: the SDK's property unions are large; we read defensively.
type Props = Record<string, any>;
type PageLike = { id: string; url: string; created_time: string; last_edited_time: string; properties: Props };

const text = (p: any): string => (p?.rich_text ?? p?.title ?? []).map((t: any) => t.plain_text).join("");
const sel = (p: any): string | null => p?.select?.name ?? p?.status?.name ?? null;
const num = (p: any): number => (typeof p?.number === "number" ? p.number : 0);
const rel = (p: any): string[] => (p?.relation ?? []).map((r: any) => r.id);
const chk = (p: any): boolean => Boolean(p?.checkbox);
const rt = (s: string) => [{ type: "text" as const, text: { content: s.slice(0, 1990) } }];

export function toTask(page: PageLike): Task {
  const p = page.properties;
  return {
    id: page.id,
    url: page.url,
    taskId: p["Task ID"]?.unique_id?.number ?? null,
    name: text(p["Name"]),
    status: (sel(p["Status"]) ?? "Queued") as TaskStatus,
    outcome: sel(p["Outcome"]) as Outcome | null,
    result: text(p["Result"]),
    successCriteria: text(p["Success criteria"]),
    agentIds: rel(p["Agent"]),
    parentIds: rel(p["Parent task"]),
    subTaskIds: rel(p["Sub-tasks"]),
    hopCount: num(p["Hop count"]),
    attempts: num(p["Attempts"]),
    needsApproval: chk(p["Needs my approval"]),
    deadline: p["Deadline"]?.date?.start ?? null,
    createdTime: page.created_time,
    lastEditedTime: page.last_edited_time,
  };
}

export function toAgent(page: PageLike): Agent {
  const p = page.properties;
  return {
    id: page.id,
    name: text(p["Name"]),
    wakeMethod: sel(p["Wake method"]) as Agent["wakeMethod"],
    wakesInstantly: chk(p["Wakes instantly"]),
    typicalResponse: sel(p["Typical response"]) as Agent["typicalResponse"],
    dataAllowed: sel(p["Data allowed"]) as Agent["dataAllowed"],
    goodAt: text(p["Good at"]),
    notFor: text(p["Not for"]),
    canReach: text(p["Can reach"]),
    notes: text(p["Notes"]),
  };
}

export interface TaskPatch {
  status?: TaskStatus;
  agentId?: string | null;
  hopCount?: number;
  attempts?: number;
  claimedAt?: string;
  needsApproval?: boolean;
  name?: string;
  successCriteria?: string;
}

/** Thin wrapper over the Notion API, limited to what the orchestrator may do. */
export class AgentHub {
  private client: Client;
  constructor(
    token: string,
    private ids: { tasks: string; agents: string; log: string },
  ) {
    this.client = new Client({ auth: token });
  }

  private async queryAll(dataSourceId: string, filter?: object): Promise<PageLike[]> {
    const out: PageLike[] = [];
    let cursor: string | undefined;
    do {
      const res: any = await (this.client as any).dataSources.query({
        data_source_id: dataSourceId,
        ...(filter ? { filter } : {}),
        start_cursor: cursor,
        page_size: 100,
      });
      out.push(...(res.results as PageLike[]).filter((r) => r.properties));
      cursor = res.has_more ? res.next_cursor : undefined;
    } while (cursor);
    return out;
  }

  async agents(): Promise<Agent[]> {
    return (await this.queryAll(this.ids.agents)).map(toAgent).filter((a) => a.name);
  }

  /** Tasks not in a complete status, plus anything edited since `since`. */
  async openTasks(since?: Date): Promise<Task[]> {
    const notComplete = {
      and: ["Done", "Failed", "Expired"].map((s) => ({ property: "Status", status: { does_not_equal: s } })),
    };
    const filter = since
      ? { or: [notComplete, { timestamp: "last_edited_time", last_edited_time: { on_or_after: since.toISOString() } }] }
      : notComplete;
    return (await this.queryAll(this.ids.tasks, filter)).map(toTask);
  }

  /** Look a task up by its Task ID number (AGTASK-79 / #79). */
  async findTaskByNumber(n: number): Promise<Task | null> {
    const rows = await this.queryAll(this.ids.tasks, { property: "Task ID", unique_id: { equals: n } });
    return rows[0] ? toTask(rows[0]) : null;
  }

  async getTask(id: string): Promise<Task> {
    return toTask((await this.client.pages.retrieve({ page_id: id })) as unknown as PageLike);
  }

  /** Plain text of a page's top-level blocks (capped), for agents without Notion access. */
  async pageText(id: string, maxChars = 6000): Promise<string> {
    const lines: string[] = [];
    let cursor: string | undefined;
    let total = 0;
    do {
      const res: any = await this.client.blocks.children.list({ block_id: id, start_cursor: cursor, page_size: 100 });
      for (const b of res.results as any[]) {
        const rich = b[b.type]?.rich_text;
        if (!Array.isArray(rich)) continue;
        const t = rich.map((r: any) => r.plain_text).join("");
        const prefix = b.type.startsWith("heading") ? "## " : b.type.includes("list_item") ? "- " : b.type === "to_do" ? "[ ] " : "";
        lines.push(prefix + t);
        total += t.length;
      }
      cursor = res.has_more && total < maxChars ? res.next_cursor : undefined;
    } while (cursor);
    return lines.join("\n").slice(0, maxChars);
  }

  async updateTask(id: string, patch: TaskPatch): Promise<void> {
    const properties: Props = {};
    if (patch.status) properties["Status"] = { status: { name: patch.status } };
    if (patch.agentId !== undefined) properties["Agent"] = { relation: patch.agentId ? [{ id: patch.agentId }] : [] };
    if (patch.hopCount !== undefined) properties["Hop count"] = { number: patch.hopCount };
    if (patch.attempts !== undefined) properties["Attempts"] = { number: patch.attempts };
    if (patch.claimedAt) properties["Claimed at"] = { date: { start: patch.claimedAt } };
    if (patch.name) properties["Name"] = { title: rt(patch.name) };
    if (patch.successCriteria !== undefined) properties["Success criteria"] = { rich_text: rt(patch.successCriteria) };
    if (patch.needsApproval !== undefined) properties["Needs my approval"] = { checkbox: patch.needsApproval };
    await this.client.pages.update({ page_id: id, properties } as any);
  }

  /** Write an agent's answer for in-process agents (claude-cli), which can't write to Notion themselves. */
  async writeResult(id: string, result: string, outcome: Outcome): Promise<void> {
    await this.client.pages.update({
      page_id: id,
      properties: { Result: { rich_text: rt(result) }, Outcome: { select: { name: outcome } } },
    } as any);
  }

  async createChildTask(parent: Task, fields: { agentId: string | null; hopCount: number; attempts: number; note: string; name?: string; successCriteria?: string }): Promise<Task> {
    const page = await this.client.pages.create({
      parent: { type: "data_source_id", data_source_id: this.ids.tasks },
      properties: {
        Name: { title: rt(fields.name ?? parent.name) },
        Status: { status: { name: "Queued" } },
        "Success criteria": { rich_text: rt(fields.successCriteria ?? parent.successCriteria) },
        "Parent task": { relation: [{ id: parent.id }] },
        ...(fields.agentId ? { Agent: { relation: [{ id: fields.agentId }] } } : {}),
        "Hop count": { number: fields.hopCount },
        Attempts: { number: fields.attempts },
      },
      children: [
        {
          object: "block",
          type: "paragraph",
          paragraph: {
            rich_text: rt(
              `Follow-up of ${parent.url}. ${fields.note} Read the parent task page for the full request and the previous result.`,
            ),
          },
        },
      ],
    } as any);
    return toTask(page as unknown as PageLike);
  }

  async log(entry: { title: string; kind: LogKind; details: string; taskId?: string; agentId?: string }): Promise<void> {
    await this.client.pages.create({
      parent: { type: "data_source_id", data_source_id: this.ids.log },
      properties: {
        Entry: { title: rt(entry.title) },
        Kind: { select: { name: entry.kind } },
        Details: { rich_text: rt(entry.details) },
        Handled: { checkbox: true }, // our own entries never belong in the orchestrator inbox
        ...(entry.taskId ? { Task: { relation: [{ id: entry.taskId }] } } : {}),
        ...(entry.agentId ? { Agent: { relation: [{ id: entry.agentId }] } } : {}),
      },
    } as any);
  }
}
