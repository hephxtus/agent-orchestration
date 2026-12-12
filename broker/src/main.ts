import { Broker } from "./broker.ts";
import { DockerClient } from "./docker.ts";
import { createBrokerServer } from "./server.ts";

const env = process.env;
const proxy = env["DOCKER_PROXY_URL"];
if (!proxy) throw new Error("DOCKER_PROXY_URL is not set");

const broker = new Broker({
  docker: new DockerClient(proxy),
  approvalSecret: env["BROKER_APPROVAL_SECRET"],
  restartEnabled: env["RESTART_ENABLED"] === "true",
});
const server = createBrokerServer({
  token: env["BROKER_TOKEN"],
  broker,
  classifier: {
    enabled: env["CLASSIFIER_ENABLED"],
    apiKey: env["CLASSIFIER_API_KEY"],
    url: env["CLASSIFIER_URL"],
    model: env["CLASSIFIER_MODEL"],
    fetchImpl: fetch as never,
  },
});
const port = Number(env["BROKER_PORT"] ?? 8670);
const host = env["BROKER_HOST"] ?? "127.0.0.1";
server.listen(port, host, () => console.log(`broker listening on ${host}:${port}`));
