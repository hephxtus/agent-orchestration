# Orchestrator: polls Notion Agent Hub, routes tasks, wakes agents, runs the feedback loop.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --loglevel=error
COPY tsconfig.json agents.config.json ./
COPY src ./src
RUN mkdir -p /data && chown node:node /data
USER node
CMD ["npx", "tsx", "src/main.ts"]
