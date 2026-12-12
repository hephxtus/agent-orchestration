#!/bin/sh
# Smoke test for the headless Claude worker. Run inside the orchestrator image:
#   docker run --rm --env-file .env -v ./scripts:/s:ro agent-orchestrator:dev sh /s/smoke-claude.sh
# Prints only whether tokens are present, never their values.
for v in CLAUDE_CODE_OAUTH_TOKEN NOTION_TOKEN OPENROUTER_API_KEY; do
  eval "val=\${$v}"
  if [ -n "$val" ]; then echo "$v: present"; else echo "$v: missing"; fi
done
echo "Reply with the single word: pong" | timeout 120 claude -p --output-format json | head -c 600
echo
