# Orchestrator: needs build tools for node-pty + better-sqlite3, plus the
# two provider CLIs we spawn (Claude Code, OpenAI Codex) so per-agent
# `backend: claude|codex` config can pick either.

# Node 22, like the app image and the desktop package: Node 20 left
# support in April 2026.
FROM node:22-bookworm-slim AS build
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev


FROM node:22-bookworm-slim AS runtime
WORKDIR /app

# Runtime deps + both provider CLIs. Codex ships native binaries via
# per-platform npm packages pulled in transitively by @openai/codex.
# Docker CLI + compose plugin are installed from docker.com so agents
# running inside the orchestrator container can drive the host docker
# daemon via the mounted /var/run/docker.sock — Docker-outside-of-Docker
# pattern (we never run a daemon in here).
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates git curl gnupg \
    && install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg \
       | gpg --dearmor -o /etc/apt/keyrings/docker.gpg \
    && chmod a+r /etc/apt/keyrings/docker.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian bookworm stable" \
       > /etc/apt/sources.list.d/docker.list \
    && apt-get update && apt-get install -y --no-install-recommends \
       docker-ce-cli docker-compose-plugin docker-buildx-plugin \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g @anthropic-ai/claude-code @openai/codex

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

# Every bin module, together: `timon`, permission-mcp.mjs and timon-mcp.mjs
# import their siblings (cli-*.mjs, mcp-tools-*.mjs, timon-mcp-catalog.mjs,
# docs-local.mjs, ...) by relative path, and `timon` loads ../dist. A per-file
# list kept missing the newest import; the whole directory cannot.
COPY bin /app/bin
RUN chmod +x /app/bin/timon /app/bin/permission-mcp.mjs /app/bin/timon-mcp.mjs

# `timon` CLI for sub-agents to discover peers, spawn missions, etc.
# Lives in $PATH so any spawned `claude` can run `timon spawn ...`. A symlink:
# Node resolves the main module's real path, so its relative imports and
# ../dist resolve under /app.
RUN ln -s /app/bin/timon /usr/local/bin/timon

# Permission-prompt MCP server (/app/bin/permission-mcp.mjs), spawned by claude
# per-mission via --permission-prompt-tool mcp__timon_ask__request, and the
# official TIMON MCP server (/app/bin/timon-mcp.mjs) spawned alongside it.

ENV NODE_ENV=production
ENV TIMON_HOME=/data/.timon
EXPOSE 3000
CMD ["node", "dist/index.js"]
