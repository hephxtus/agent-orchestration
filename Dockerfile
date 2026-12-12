# Orchestrator: polls Notion Agent Hub, routes tasks, wakes agents, runs the feedback loop.
FROM node:22-alpine
# Claude Code CLI for the headless "claude-cli" worker adapter (auth: CLAUDE_CODE_OAUTH_TOKEN).
RUN npm install -g @anthropic-ai/claude-code --no-audit --no-fund --loglevel=error
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --loglevel=error
COPY tsconfig.json agents.config.json ./
COPY src ./src
USER node
CMD ["npx", "tsx", "src/main.ts"]
