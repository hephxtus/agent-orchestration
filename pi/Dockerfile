# pi coding agent worker + a thin A2A/webhook adapter. pi runs on OpenRouter and can hand
# heavy coding work to headless Claude Code (`claude -p`) on Joe's plan.
FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates curl git ripgrep jq gnupg \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*

# Git: trust bind-mounted repos, push with GH_TOKEN. Claude Code: never read .env files,
# never push to main or force-push (managed settings cannot be overridden by a project).
COPY gitconfig /etc/gitconfig
COPY claude-managed-settings.json /etc/claude-code/managed-settings.json

ARG PI_VERSION=1.10.0
ARG CLAUDE_CODE_VERSION=latest
RUN npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}" \
 && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force \
 && pi --version && claude --version

# Adapter (TypeScript run directly by Node 24's type stripping; no build step).
COPY adapter/ /app/
COPY AGENTS.md /home/node/.pi/agent/AGENTS.md
# notion-task: pi's narrow Notion tool (read a task, write Result/Outcome on its own tasks).
RUN printf '#!/bin/sh\nexec node /app/notion-task.ts "$@"\n' > /usr/local/bin/notion-task && chmod 755 /usr/local/bin/notion-task
# ask-kimi: pi's one route to the Kimi agent, for quick questions and plans (see AGENTS.md).
RUN printf '#!/bin/sh\nexec node /app/ask-kimi.ts "$@"\n' > /usr/local/bin/ask-kimi && chmod 755 /usr/local/bin/ask-kimi
# Headless Claude runs get no service secrets: the wrapper strips them before starting Claude.
RUN mv /usr/local/bin/claude /usr/local/bin/claude-real \
 && printf '#!/bin/sh\nexec env -u NOTION_TOKEN -u GH_TOKEN -u OPENROUTER_API_KEY -u PI_A2A_TOKEN -u PI_WEBHOOK_SECRET -u KIMI_PI_TOKEN /usr/local/bin/claude-real "$@"\n' > /usr/local/bin/claude \
 && chmod 755 /usr/local/bin/claude
RUN mkdir -p /workspace && chown -R node:node /workspace /home/node

USER node
WORKDIR /workspace
ENV PI_ADAPTER_PORT=8650 NODE_ENV=production
EXPOSE 8650
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD curl -fsS http://127.0.0.1:8650/health || exit 1
CMD ["sh", "-c", "pi update --models >/dev/null 2>&1 || echo model catalog refresh failed; exec node /app/server.ts"]
