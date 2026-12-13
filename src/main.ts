import { loadConfig } from "./config.ts";
import { AgentHub } from "./notion.ts";
import { makeNotifier } from "./notify.ts";
import { StateStore } from "./state.ts";
import { Orchestrator } from "./orchestrator.ts";
import { makeDecideClient } from "./decide.ts";
import { makeHermesRefiner } from "./refine.ts";
import { makeHermesVerifier } from "./verify.ts";
import { makeHermesNoticer } from "./notice.ts";
import { makeRouteServer } from "./server.ts";
import { makeBrokerClient } from "./broker.ts";
import { makeDiscordFetcher, makeDiscordLister } from "./approve.ts";

// Usage: tsx --env-file=.env src/main.ts [--once] [--dry-run]
const once = process.argv.includes("--once");
const dryRun = process.argv.includes("--dry-run");

const config = loadConfig({ dryRun });
const store = new StateStore(config.stateFile);
const orchestrator = new Orchestrator({
  hub: new AgentHub(config.notionToken, { tasks: config.tasksDataSourceId, agents: config.agentsDataSourceId, log: config.logDataSourceId }),
  config,
  notifier: makeNotifier(dryRun ? null : {
    discordWebhookUrl: config.discordWebhookUrl,
    hermesNotifyUrl: process.env.HERMES_NOTIFY_URL || null,
    hermesWebhookSecret: process.env.HERMES_WEBHOOK_SECRET || null,
    persist: { load: () => store.state.outbox ?? [], save: (items) => { store.state.outbox = items; store.save(); } },
  }),
  store,
  wake: { env: process.env, fetch },
  jev: config.openRouterApiKey ? makeDecideClient({ apiKey: config.openRouterApiKey, model: config.jevModel }) : null,
  discord: process.env.DISCORD_BOT_TOKEN && process.env.DISCORD_ALLOWED_USERS
    ? {
        fetchMessage: makeDiscordFetcher(process.env.DISCORD_BOT_TOKEN),
        listMessages: makeDiscordLister(process.env.DISCORD_BOT_TOKEN),
        allowedUsers: process.env.DISCORD_ALLOWED_USERS.split(",").map((u) => u.trim()).filter(Boolean),
        channels: [process.env.DISCORD_HOME_CHANNEL].filter((c): c is string => Boolean(c)),
      }
    : null,
  broker: process.env.BROKER_URL && process.env.BROKER_TOKEN
    ? makeBrokerClient({ url: process.env.BROKER_URL, token: process.env.BROKER_TOKEN })
    : null,
  refiner: config.agentWake[config.refinerAgent]?.adapter === "a2a"
    ? makeHermesRefiner(config.agentWake[config.refinerAgent]!, process.env)
    : null,
  // Checks Done results against Success criteria (multi-stage loop). Off with VERIFY_DONE=false.
  verifier: config.verifyDone && config.agentWake[config.verifierAgent ?? config.refinerAgent]?.adapter === "a2a"
    ? makeHermesVerifier(config.agentWake[config.verifierAgent ?? config.refinerAgent]!, process.env)
    : null,
  // Notices go to the Hermes that talks to Joe, which may differ from the refiner.
  notice: config.agentWake[config.noticeAgent]?.adapter === "a2a" && !dryRun
    ? makeHermesNoticer(config.agentWake[config.noticeAgent]!, process.env)
    : null,
});
if (!config.openRouterApiKey) console.warn("[orchestrator] OPENROUTER_API_KEY not set: routing with the keyword scorer only");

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
  const routeToken = process.env.ORCHESTRATOR_ROUTE_TOKEN;
  const routePort = Number(process.env.ROUTE_PORT ?? 8660);
  if (routeToken && !dryRun) {
    makeRouteServer(orchestrator, routeToken).listen(routePort, () => console.log(`[orchestrator] POST /route on :${routePort}`));
  } else if (!routeToken) {
    console.warn("[orchestrator] ORCHESTRATOR_ROUTE_TOKEN not set: no /route endpoint, polling only");
  }
  let stopping = false;
  process.on("SIGINT", () => (stopping = true));
  process.on("SIGTERM", () => (stopping = true));
  while (!stopping) {
    await runOnce().catch((err) => console.error("[orchestrator] tick failed:", err));
    await new Promise((r) => setTimeout(r, config.pollIntervalMs));
  }
}
