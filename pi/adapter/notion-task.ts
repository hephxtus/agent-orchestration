// notion-task: pi's Notion tool for the Agent Hub. Gives pi the same Agent Hub access as the
// other agents, through fixed commands rather than raw API calls.
//
// Read:
//   notion-task get <page url or id>          any Agent Hub page: properties and page text
//   notion-task list agents|tasks|log [--status <Status>] [--limit N]
//   notion-task me                            pi's own Agents row
// Write:
//   notion-task set <task> --outcome <Done|Needs input|Blocked|Failed> --result "text"
//       Result and Outcome only, on a task assigned to pi
//   notion-task log --kind <Finding|Question|Suggested change|Error> --entry "title"
//                   [--details "text"] [--task <task>]
//       new Agent Log entry from pi (append-only)
//   notion-task new-task --name "..." --criteria "..." [--parent <task>]
//       new Queued task with Agent empty, for the router (out-of-scope hand-offs)
//   notion-task update-me [--good-at "..."] [--not-for "..."] [--can-reach "..."] [--notes "..."]
//       pi's own Agents row text fields
//
// Never changes a task's Status (only the orchestrator does), never edits other agents' rows
// or log entries, never deletes. Uses NOTION_TOKEN from the environment; never prints it.

const NOTION = "https://api.notion.com/v1";
const VERSION = "2025-09-03";
const DS = {
  agents: "434f1b97-e24b-81f0-a705-000b5ea63fff",
  tasks: "434f1b97-e24b-81a6-924c-000b9b05c694",
  log: "434f1b97-e24b-814c-9a7e-000b3dd735dc",
};
const PI_AGENT_ID = (process.env.PI_NOTION_AGENT_ID ?? "434f1b97e24b813e9b4ff45940055f78").replace(/-/g, "");
const OUTCOMES = ["Done", "Needs input", "Blocked", "Failed"];
const LOG_KINDS = ["Finding", "Question", "Suggested change", "Error"];
const STATUSES = ["Queued", "Claimed", "In progress", "Needs input", "Blocked", "Done", "Failed", "Expired"];

function die(msg: string): never {
  process.stderr.write(`notion-task: ${msg}\n`);
  process.exit(1);
}

function pageId(ref: string | undefined): string {
  const s = ref ?? "";
  const m = s.match(/([0-9a-f]{32})(?:[?#].*)?$/i) ?? s.replace(/-/g, "").match(/^([0-9a-f]{32})$/i);
  if (!m) die("give a Notion page URL or 32-character page id");
  return m[1].toLowerCase();
}

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const token = process.env.NOTION_TOKEN;
  if (!token) die("NOTION_TOKEN is not set in pi's environment");
  const res = await fetch(NOTION + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Notion-Version": VERSION, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) die(`Notion API ${res.status}: ${json?.message ?? "request failed"}`);
  return json;
}

function flags(args: string[], allowed: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const k = args[i].replace(/^--/, "");
    if (!args[i].startsWith("--") || !allowed.includes(k)) die(`unknown argument ${args[i]}`);
    const v = args[++i];
    if (v === undefined) die(`--${k} needs a value`);
    out[k] = v;
  }
  return out;
}

const plain = (rich: any[] | undefined): string => (rich ?? []).map((t) => t?.plain_text ?? "").join("");
const text = (s: string): any[] => {
  const out: any[] = [];
  for (let i = 0; i < s.length && out.length < 100; i += 2000) out.push({ type: "text", text: { content: s.slice(i, i + 2000) } });
  return out;
};
const ids = (rel: any[] | undefined): string[] => (rel ?? []).map((r: any) => r.id.replace(/-/g, ""));

function prop(p: any): string {
  if (!p) return "";
  switch (p.type) {
    case "title": return plain(p.title);
    case "rich_text": return plain(p.rich_text);
    case "select": return p.select?.name ?? "";
    case "multi_select": return (p.multi_select ?? []).map((o: any) => o.name).join(", ");
    case "status": return p.status?.name ?? "";
    case "checkbox": return p.checkbox ? "yes" : "no";
    case "number": return p.number === null ? "" : String(p.number);
    case "date": return p.date?.start ?? "";
    case "created_time": return p.created_time ?? "";
    case "last_edited_time": return p.last_edited_time ?? "";
    case "url": return p.url ?? "";
    case "relation": return ids(p.relation).join(", ");
    case "unique_id": return `${p.unique_id?.prefix ? p.unique_id.prefix + "-" : ""}${p.unique_id?.number ?? ""}`;
    default: return "";
  }
}

function printProps(page: any): void {
  for (const [name, p] of Object.entries<any>(page.properties ?? {})) {
    const v = prop(p);
    if (v !== "") console.log(`${name}: ${v}`);
  }
}

async function pageText(id: string): Promise<string> {
  const lines: string[] = [];
  let cursor: string | undefined;
  do {
    const r = await api("GET", `/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
    for (const b of r.results ?? []) {
      const rich = b[b.type]?.rich_text;
      if (rich) lines.push((b.type.startsWith("heading") ? "## " : b.type.includes("list") ? "- " : "") + plain(rich));
      else if (b.type === "child_database" || b.type === "child_page") lines.push(`[${b.type}: ${b[b.type]?.title ?? ""}] ${b.id.replace(/-/g, "")}`);
    }
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor && lines.length < 500);
  return lines.join("\n");
}

async function query(ds: string, filter: unknown, limit: number): Promise<any[]> {
  const body: any = { page_size: Math.min(limit, 100), sorts: [{ timestamp: "created_time", direction: "descending" }] };
  if (filter) body.filter = filter;
  const r = await api("POST", `/data_sources/${ds}/query`, body);
  return r.results ?? [];
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);

  if (cmd === "get") {
    const id = pageId(rest[0]);
    const page = await api("GET", `/pages/${id}`);
    printProps(page);
    if (page.properties?.Agent?.type === "relation") console.log(`Assigned to pi: ${ids(page.properties.Agent.relation).includes(PI_AGENT_ID) ? "yes" : "no"}`);
    console.log(`URL: ${page.url}`);
    console.log(`\n--- page text ---\n${(await pageText(id)) || "(empty)"}`);
    return;
  }

  if (cmd === "me") {
    const page = await api("GET", `/pages/${PI_AGENT_ID}`);
    printProps(page);
    return;
  }

  if (cmd === "list") {
    const which = rest[0] as keyof typeof DS;
    if (!DS[which]) die("list agents | tasks | log");
    const f = flags(rest.slice(1), ["status", "limit"]);
    const limit = Number(f.limit ?? 25) || 25;
    let filter: unknown;
    if (f.status) {
      if (which !== "tasks" || !STATUSES.includes(f.status)) die(`--status works with tasks: ${STATUSES.join(", ")}`);
      const schema = await api("GET", `/data_sources/${DS.tasks}`);
      const type = schema.properties?.Status?.type === "status" ? "status" : "select";
      filter = { property: "Status", [type]: { equals: f.status } };
    }
    const rows = await query(DS[which], filter, limit);
    const cols: Record<string, string[]> = {
      agents: ["Name", "Good at", "Not for", "Wake method", "Data allowed"],
      tasks: ["Task ID", "Name", "Status", "Agent", "Outcome"],
      log: ["Entry", "Kind", "Agent", "Handled"],
    };
    for (const row of rows) {
      const p = row.properties ?? {};
      console.log(cols[which].map((c) => `${c}: ${prop(p[c]) || "-"}`).join(" | ") + ` | id: ${row.id.replace(/-/g, "")}`);
    }
    if (!rows.length) console.log("(none)");
    return;
  }

  if (cmd === "set") {
    const id = pageId(rest[0]);
    const f = flags(rest.slice(1), ["outcome", "result"]);
    if (!OUTCOMES.includes(f.outcome ?? "")) die(`--outcome must be one of: ${OUTCOMES.join(", ")}`);
    if (!f.result?.trim()) die("--result is required");
    const page = await api("GET", `/pages/${id}`);
    if (!ids(page.properties?.Agent?.relation).includes(PI_AGENT_ID)) die("this task isn't assigned to pi; refusing to write to it");
    await api("PATCH", `/pages/${id}`, { properties: { Result: { rich_text: text(f.result) }, Outcome: { select: { name: f.outcome } } } });
    console.log(`Wrote Result (${f.result.length} chars) and Outcome=${f.outcome}.`);
    return;
  }

  if (cmd === "log") {
    const f = flags(rest, ["kind", "entry", "details", "task"]);
    if (!LOG_KINDS.includes(f.kind ?? "")) die(`--kind must be one of: ${LOG_KINDS.join(", ")}`);
    if (!f.entry?.trim()) die("--entry is required");
    const properties: any = {
      Entry: { title: text(f.entry) },
      Kind: { select: { name: f.kind } },
      Agent: { relation: [{ id: PI_AGENT_ID }] },
    };
    if (f.details) properties.Details = { rich_text: text(f.details) };
    if (f.task) properties.Task = { relation: [{ id: pageId(f.task) }] };
    const page = await api("POST", "/pages", { parent: { type: "data_source_id", data_source_id: DS.log }, properties });
    console.log(`Logged: ${page.url}`);
    return;
  }

  if (cmd === "new-task") {
    const f = flags(rest, ["name", "criteria", "parent"]);
    if (!f.name?.trim() || !f.criteria?.trim()) die("--name and --criteria are required");
    const properties: any = {
      Name: { title: text(f.name) },
      "Success criteria": { rich_text: text(f.criteria) },
    }; // Status is left to its default (Queued); pi never sets Status.
    if (f.parent) properties["Parent task"] = { relation: [{ id: pageId(f.parent) }] };
    const page = await api("POST", "/pages", { parent: { type: "data_source_id", data_source_id: DS.tasks }, properties });
    console.log(`Queued for the router (Agent empty): ${page.url}`);
    return;
  }

  if (cmd === "update-me") {
    const f = flags(rest, ["good-at", "not-for", "can-reach", "notes"]);
    const map: Record<string, string> = { "good-at": "Good at", "not-for": "Not for", "can-reach": "Can reach", notes: "Notes" };
    const properties: any = {};
    for (const [k, v] of Object.entries(f)) properties[map[k]] = { rich_text: text(v) };
    if (!Object.keys(properties).length) die("give at least one of --good-at, --not-for, --can-reach, --notes");
    await api("PATCH", `/pages/${PI_AGENT_ID}`, { properties });
    console.log(`Updated pi's Agents row: ${Object.keys(properties).join(", ")}.`);
    return;
  }

  die("commands: get, list, me, set, log, new-task, update-me (see the top of /app/notion-task.ts)");
}

main().catch((err) => die(String(err?.message ?? err)));
