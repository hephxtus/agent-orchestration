# Build from repo root: docker build -f broker/Dockerfile -t agent-broker .
FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
# Node 24 runs .ts directly (type stripping), so no build step and no extra packages.
COPY broker/package.json ./package.json
COPY broker/src ./src
# Runs as the image's built-in unprivileged "node" user; nothing is written at runtime,
# so the container can run with read_only: true. No shell is invoked: CMD is exec form.
USER node
EXPOSE 8670
CMD ["node", "src/main.ts"]
