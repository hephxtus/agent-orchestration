# Docker broker

A small HTTP service that lets an agent check (and, with approval, restart) a fixed set of
containers without ever holding the Docker socket. **Not deployed by this change.**

Flow: caller -> `broker` (policy router) -> `docker-proxy` (tecnativa/docker-socket-proxy) -> docker.sock.

- `POST /action` with `action` (get_status, get_health or restart), `service`, optional `approval_token`
- `POST /check-task` with `name`, `criteria`, optional `routing_hints` -> `decision` (allow, deny, queue) and `reason_code`
- Both need `Authorization: Bearer $BROKER_TOKEN`.

## Restart mode chosen by Joe (2026-12-12)

Joe chose to let `BROKER_TOKEN` restart allowlisted containers without a separate approval
secret: `broker/docker-compose.broker.restart.yml` sets `RESTART_AUTH=bearer`,
`RESTART_ENABLED=true` and opens only restarts on the proxy. The approval gate moves to the
orchestrator, the only caller on `broker-internal` (`broker/docker-compose.orchestrator.yml`):
it handles "Restart <service>" / "restart the containers" tasks itself and calls the broker only
after Joe unticks "Needs my approval" on that task. Without the override, the default mode still
needs an HMAC approval token.

## Env vars (names only)

`BROKER_TOKEN` (required, broker won't start without it), `BROKER_HOST` (default 127.0.0.1),
`BROKER_PORT` (default 8670), `DOCKER_PROXY_URL` (required), `BROKER_APPROVAL_SECRET`,
`RESTART_ENABLED` (default off), `RESTART_AUTH` (`approval` default; `bearer` = BROKER_TOKEN may restart), `CLASSIFIER_ENABLED` (default on; only an explicit `false` turns it off), `OPENROUTER_API_KEY` (secret, env only; the same key Jev uses), optional `CLASSIFIER_URL` / `CLASSIFIER_MODEL` overrides (defaults in code).

## Threat model

- Services come from a hard-coded allowlist (`src/allowlist.ts`); requests can't add containers.
- Only three typed actions; unknown actions or fields, wrong types and `__proto__` keys are denied. Fails closed.
- Restart needs `RESTART_ENABLED=true`, a secret, and an unexpired HMAC token for that exact service.
- Only the proxy mounts docker.sock; the proxy allows only GET on containers by default. The broker
  code never reads the socket. Responses carry name, state, running, health and restart count only.
- The classifier is on by default and advice-only: it runs unless `CLASSIFIER_ENABLED=false`, and it can only tighten decisions. The router enforces policy whatever it says. It uses the
  Decisions API, like the orchestrator's own decision calls. The URL and model are not secrets and default in code
  (`broker/src/classifier-config.ts`: Jev's OpenRouter Decisions URL and `typesafe/jev-1.14`); env vars only override them.
  The key is `OPENROUTER_API_KEY`, read from the environment only and never defaulted: if it is missing the classifier denies without any network call. So with the default on and no key, `check-task` denies every task until the key is set.
  When enabled, task name/criteria are sent to that endpoint. Kimi stays a worker only, never the classifier.
- The broker network is `internal` and publishes no ports. Hermes is not on it.
- Limit: the proxy's `CONTAINERS=1` lets GET inspect any container; the broker's allowlist and sanitizing are what restrict that.

## Before deploying (Joe)

1. Check `src/allowlist.ts`: it lists `hermes`, `pi` and `orchestrator` (container names from `docker-compose.yml`). A test fails if it drifts from that file. Change it only through a PR.
2. Add `BROKER_TOKEN` (and `BROKER_APPROVAL_SECRET` if restart is wanted) to `.env` yourself.
3. Review `docker-compose.broker.yml` and confirm the proxy image tag. Restart also needs `POST=1` and `ALLOW_RESTARTS=1` on the proxy, plus `RESTART_ENABLED=true`.
4. Decide which caller joins `broker-internal`, and keep Hermes off it.
5. The classifier is on by default. Set `OPENROUTER_API_KEY` (or `CLASSIFIER_ENABLED=false` to turn it off) before deploying; without a key every task is denied. Task name/criteria go to the endpoint you configure while it is on.
6. Compose reads `.env` from the compose file's folder; pass `--env-file .env` from the repo root.
