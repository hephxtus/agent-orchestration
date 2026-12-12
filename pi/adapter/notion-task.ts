// notion-task: pi's narrow Notion tool for Agent Hub tasks.
//
//   notion-task get <task url or id>
//       Prints the task's name, status, agent, success criteria, result and page text.
//   notion-task set <task url or id> --outcome "Done|Needs input|Blocked|Failed" --result "text"
//       Writes Result and Outcome, and nothing else, on a task assigned to pi.
//
// It never changes Status (only the orchestrator does) and refuses tasks not assigned to
// pi's Agents row. Uses NOTION_TOKEN from the environment; never prints it.

const NOTION = "https://api.notion.com/v1";
const VERSION = "2022-06-28";
const PI_AGENT_ID = (process.env.PI_NOTION_AGENT_ID ?? "434f1b97e24b813e9b4ff45940055f78").replace(/-/g, "");
const OUTCOMES = ["Done", "Needs input", "Blocked", "Failed"];

function die(msg: string): never {
  process.stderr.write(`notion-task: ${msg}\n`);
  process.exit(1);
}

function pageId(ref: string | undefined): string {
  const m = (ref ?? "").match(/([0-9a-f]{32})(?:[?#].*)?$/i) ?? (ref ?? "").replace(/-/g, "").match(/^([0-9a-f]{32})$/i);
  if (!m) die("give a Notion task URL or 32-character page id");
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

function plain(rich: any[] | undefined): string {
  return (rich ?? []).map((t) => t?.plain_text ?? "").join("");
}

function prop(p: any): string {
  if (!p) return "";
  switch (p.type) {
    case "title": return plain(p.title);
    case "rich_text": return plain(p.rich_text);
    case "select": return p.select?.name ?? "";
    case "status": return p.status?.name ?? "";
    case "checkbox": return p.checkbox ? "yes" : "no";
    case "number": return p.number === null ? "" : String(p.number);
    case "date": return p.date?.start ?? "";
    case "relation": return (p.relation ?? []).map((r: any) => r.id.replace(/-/g, "")).join(", ");
    case "unique_id": return `${p.unique_id?.prefix ? p.unique_id.prefix + "-" : ""}${p.unique_id?.number ?? ""}`;
    default: return "";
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
    }
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor && lines.length < 500);
  return lines.join("\n");
}

function assignedToPi(page: any): boolean {
  const rel = page?.properties?.Agent?.relation ?? [];
  return rel.some((r: any) => r.id.replace(/-/g, "") === PI_AGENT_ID);
}

function chunks(text: string): any[] {
  const out: any[] = [];
  for (let i = 0; i < text.length && out.length < 100; i += 2000) out.push({ type: "text", text: { content: text.slice(i, i + 2000) } });
  return out;
}

async function main(): Promise<void> {
  const [cmd, ref, ...rest] = process.argv.slice(2);
  if (cmd === "get") {
    const id = pageId(ref);
    const page = await api("GET", `/pages/${id}`);
    const p = page.properties ?? {};
    const fields = ["Task ID", "Name", "Status", "Success criteria", "Needs my approval", "Result", "Outcome", "Hop count"];
    for (const f of fields) if (p[f]) console.log(`${f}: ${prop(p[f])}`);
    console.log(`Assigned to pi: ${assignedToPi(page) ? "yes" : "no"}`);
    const body = await pageText(id);
    console.log(`\n--- page text ---\n${body || "(empty)"}`);
    return;
  }
  if (cmd === "set") {
    const id = pageId(ref);
    let outcome = "", result: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--outcome") outcome = rest[++i] ?? "";
      else if (rest[i] === "--result") result = rest[++i] ?? "";
      else die(`unknown argument ${rest[i]}`);
    }
    if (!OUTCOMES.includes(outcome)) die(`--outcome must be one of: ${OUTCOMES.join(", ")}`);
    if (result === undefined || !result.trim()) die("--result is required");
    const page = await api("GET", `/pages/${id}`);
    if (!assignedToPi(page)) die("this task isn't assigned to pi; refusing to write to it");
    await api("PATCH", `/pages/${id}`, { properties: { Result: { rich_text: chunks(result) }, Outcome: { select: { name: outcome } } } });
    console.log(`Wrote Result (${result.length} chars) and Outcome=${outcome}.`);
    return;
  }
  die("usage: notion-task get <task> | notion-task set <task> --outcome <Done|Needs input|Blocked|Failed> --result <text>");
}

main().catch((err) => die(String(err?.message ?? err)));
