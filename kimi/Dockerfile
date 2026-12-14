# Kimi: a lightweight reasoning agent (one OpenRouter call per request, web search only).
# No shell tools, no Notion, no repo access. TypeScript run directly by Node 24's type stripping.
FROM node:24-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY server.ts SOUL.md /app/
USER node
WORKDIR /app
ENV KIMI_PORT=8670 NODE_ENV=production
EXPOSE 8670
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD curl -fsS http://127.0.0.1:8670/health || exit 1
CMD ["node", "/app/server.ts"]
