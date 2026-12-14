// ask-kimi: pi's one way to ask the Kimi agent a quick question or for a plan.
// Usage: ask-kimi [--plan] [--context-file <path>] "<question>"   (or the question on stdin)
// Prints Kimi's answer. --plan asks for more careful thought (medium reasoning effort).
// Never send secrets, .env contents or personal data: questions are logged.
import { readFileSync } from "node:fs";

const url = process.env.KIMI_ASK_URL ?? "http://reasoner:8670/ask";
const token = process.env.KIMI_PI_TOKEN ?? "";
const args = process.argv.slice(2);
let plan = false;
let context = "";
const words: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "--plan") plan = true;
  else if (a === "--context-file") {
    const p = args[++i] ?? "";
    if (/(^|[\\/])\.env(\.|$)/.test(p)) { console.error("ask-kimi: refusing to send a .env file"); process.exit(2); }
    context = readFileSync(p, "utf8").slice(0, 8000);
  } else words.push(a);
}
let question = words.join(" ").trim();
if (!question && !process.stdin.isTTY) question = readFileSync(0, "utf8").trim();
if (!question) { console.error('usage: ask-kimi [--plan] [--context-file <path>] "<question>"'); process.exit(2); }
if (!token) { console.error("ask-kimi: KIMI_PI_TOKEN is not set"); process.exit(2); }

const res = await fetch(url, {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify({ question, context, effort: plan ? "medium" : "low", from: "pi" }),
  signal: AbortSignal.timeout(300_000),
}).catch((err) => { console.error(`ask-kimi: ${String(err?.message ?? err)}`); process.exit(1); });
const json = (await res.json().catch(() => null)) as any;
if (!res.ok || typeof json?.answer !== "string") { console.error(`ask-kimi: ${json?.error ?? `HTTP ${res.status}`}`); process.exit(1); }
console.log(json.answer);
