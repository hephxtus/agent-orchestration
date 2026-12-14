import { loadConfig } from "./config.ts";
import { AgentHub } from "./notion.ts";
import { makeNotifier } from "./notify.ts";
import { StateStore } from "./state.ts";
import { Orchestrator } from "./orchestrator.ts";
import { makeDecideClient } from "./decide.ts";
import { makeDirectRefiner, makeHubReader, makeKimiAsker } from "./refine.ts";
import { makeJevAssessor } from "./assess.ts";
import { makeHermesNoticer } from "./notice.ts";
import { makeRouteServer } from "./server.ts";
import { makeBrokerClient } from "./broker.ts";
import { makeDiscordFetcher, makeDiscordLister } from "./approve.ts";

// Usage: tsx --env-file=.env src/main.ts [--once] [--dry-run]
const once = process.argv.includes("--once");
const dryRun = process.argv.includes("--dry-run");

const config = loadConfig({ dryRun });
const store = new StateStore(config.stateFile);
const hub = new AgentHub(config.notionToken, { tasks: config.tasksDataSourceId, agents: config.agentsDataSourceId, log: config.logDataSourceId });
const kimiToken = process.env.KIMI_A2A_TOKEN;
const jev = config.openRouterApiKey ? makeDecideClient({ apiKey: config.openRouterApiKey, model: config.jevModel }) : null;
const orchestrator = new Orchestrator({
  hub,
  config,
  notifier: makeNotifier(dryRun ? null : {
    discordWebhookUrl: config.discordWebhookUrl,
    hermesNotifyUrl: process.env.HERMES_NOTIFY_URL || null,
    hermesWebhookSecret: process.env.HERMES_WEBHOOK_SECRET || null,
    persist: { load: () => store.state.outbox ?? [], save: (items) => { store.state.outbox = items; store.save(); } },
  }),
  store,
  wake: { env: process.env, fetch },
  jev,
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
  // The refiner is a direct model call with read-only tools (read Agent Hub, ask Kimi), the same
  // basic access as the main Hermes. It writes nothing: the orchestrator applies its answer.
  refiner: config.openRouterApiKey
    ? makeDirectRefiner({
        apiKey: config.openRouterApiKey,
        model: config.refinerModel!,
        effort: config.refinerEffort,
        splitEffort: config.refinerSplitEffort,
        tools: {
          readPage: makeHubReader(hub),
          askKimi: config.kimiAskUrl && kimiToken ? makeKimiAsker(config.kimiAskUrl, kimiToken) : undefined,
        },
        onUsage: (u) => console.log(JSON.stringify({ msg: "refine usage", ...u })),
      })
    : null,
  // Jev reads each agent report and picks the status (multi-stage loop). Off with ASSESS_RESULTS=false.
  assessor: config.assessResults && jev ? makeJevAssessor(jev) : null,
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
