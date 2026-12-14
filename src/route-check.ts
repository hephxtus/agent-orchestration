import { loadConfig } from "./config.ts";
import { AgentHub } from "./notion.ts";
import { classify } from "./classify.ts";
import { makeDecideClient } from "./decide.ts";

// Read-only routing check: what would Jev decide for these tasks now? Writes nothing to Notion.
// Usage (on Olympus): docker compose exec orchestrator npx tsx src/route-check.ts 26 37 46
const numbers = process.argv.slice(2).map(Number).filter((n) => Number.isInteger(n) && n > 0);
if (!numbers.length) {
  console.error("Usage: tsx src/route-check.ts <task number> [...]");
  process.exit(1);
}
const config = loadConfig({ dryRun: true });
if (!config.openRouterApiKey) throw new Error("OPENROUTER_API_KEY is not set: Jev can't be asked");
const hub = new AgentHub(config.notionToken, { tasks: config.tasksDataSourceId, agents: config.agentsDataSourceId, log: config.logDataSourceId });
const jev = makeDecideClient({ apiKey: config.openRouterApiKey, model: config.jevModel });
const agents = await hub.agents();
console.log(`Thresholds: confidence >= ${config.jevMinConfidence}, lead over runner-up >= ${config.jevMinMargin ?? 0.25}`);
for (const n of numbers) {
  const task = await hub.findTaskByNumber(n);
  if (!task) {
    console.log(`#${n}: not found`);
    continue;
  }
  const c = await classify(task, agents, {
    wake: config.agentWake,
    jev,
    minConfidence: config.jevMinConfidence,
    minMargin: config.jevMinMargin,
    riskApproved: true, // only checking the agent pick here
    isSubtask: task.parentIds.length > 0,
  });
  const who = c.kind === "assign" ? ` -> ${c.agent.name}` : c.kind === "refine" ? (c.split ? " -> Hermes (break down)" : " -> Hermes (rewrite)") : "";
  const overlap = c.kind === "refine" && c.overlap ? `  OVERLAP: ${c.overlap[0].name} vs ${c.overlap[1].name}` : "";
  console.log(`#${n} "${task.name}": ${c.kind}${who}${overlap}\n    ${c.explanation}`);
}
