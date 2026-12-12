# pi coding agent worker + a thin A2A/webhook adapter. pi runs on OpenRouter and can hand
# heavy coding work to headless Claude Code (`claude -p`) on Joe's plan.
FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates curl git ripgrep jq \
 && rm -rf /var/lib/apt/lists/*

ARG PI_VERSION=1.10.0
ARG CLAUDE_CODE_VERSION=latest
RUN npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}" \
 && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force \
 && pi --version && claude --version

# Adapter (TypeScript run directly by Node 24's type stripping; no build step).
COPY adapter/ /app/
COPY AGENTS.md /home/node/.pi/agent/AGENTS.md
RUN mkdir -p /workspace && chown -R node:node /workspace /home/node

USER node
WORKDIR /workspace
ENV PI_ADAPTER_PORT=8650 NODE_ENV=production
EXPOSE 8650
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD curl -fsS http://127.0.0.1:8650/health || exit 1
CMD ["sh", "-c", "pi update --models >/dev/null 2>&1 || echo model catalog refresh failed; exec node /app/server.ts"]
