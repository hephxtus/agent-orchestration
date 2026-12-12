import { loadConfig } from "./config.ts";
import { AgentHub } from "./notion.ts";
import { makeNotifier } from "./notify.ts";
import { StateStore } from "./state.ts";
import { Orchestrator } from "./orchestrator.ts";

// Usage: tsx --env-file=.env src/main.ts [--once] [--dry-run]
const once = process.argv.includes("--once");
const dryRun = process.argv.includes("--dry-run");

const config = loadConfig({ dryRun });
const orchestrator = new Orchestrator({
  hub: new AgentHub(config.notionToken, { tasks: config.tasksDataSourceId, agents: config.agentsDataSourceId, log: config.logDataSourceId }),
  config,
  notifier: makeNotifier(dryRun ? null : config.discordWebhookUrl),
  store: new StateStore(config.stateFile),
  wake: { env: process.env, fetch },
});

async function runOnce() {
  const report = await orchestrator.tick();
  for (const r of report) {
    if (r.action.kind !== "none" || dryRun) console.log(`${r.task}: ${r.action.kind}${"why" in r.action ? ` (${r.action.why})` : ""}`);
  }
}

if (once) {
  await runOnce();
} else {
  console.log(`[orchestrator] polling Agent Hub every ${config.pollIntervalMs / 1000}s`);
  let stopping = false;
  process.on("SIGINT", () => (stopping = true));
  process.on("SIGTERM", () => (stopping = true));
  while (!stopping) {
    await runOnce().catch((err) => console.error("[orchestrator] tick failed:", err));
    await new Promise((r) => setTimeout(r, config.pollIntervalMs));
  }
}
