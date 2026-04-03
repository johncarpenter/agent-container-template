# Agent Runtime

Generic container runtime that deploys any Claude Code project directory as a hosted API/MCP endpoint on GCP Cloud Run. Supports git-based session isolation and Vercel AI SDK streaming.

## Quick Reference

```bash
npm install          # Install dependencies
npm run build        # Compile TypeScript → dist/
npm run dev          # Run locally with tsx
npm test             # Run tests (vitest)
npm start            # Run compiled version
```

## Architecture

- **src/server.ts** — Hono HTTP server, routes, Vercel AI SDK streaming, startup orchestration
- **src/stream.ts** — Vercel AI SDK UI Message Stream protocol encoder
- **src/queue.ts** — SQLite job queue with session management
- **src/agent.ts** — Claude Agent SDK wrapper, session-aware cwd
- **src/session.ts** — Session lifecycle (create, close, sync, merge-back)
- **src/git.ts** — Git operations (bare repo, worktrees, branches, merge)
- **src/hooks.ts** — Agent SDK hooks for auto-commit after file changes
- **src/config.ts** — Environment vars + agent.yaml parsing (sessions, merge config)
- **src/auth.ts** — Bearer token / IAP authentication middleware
- **src/storage.ts** — GCS sync and output upload
- **src/secrets.ts** — GCP Secret Manager integration
- **src/mcp-server.ts** — MCP server interface (expose agent as MCP tool)
- **src/logger.ts** — Structured JSON logging
- **src/types.ts** — Shared TypeScript types

## Key Endpoints

- `POST /api/chat` — Vercel AI SDK compatible (useChat() ready)
- `POST /api/sessions` / `GET /api/sessions/:id` — Session management
- `POST /api/sessions/:id/close` — Merge session back to main
- `POST /api/sessions/:id/sync` — Rebase session on main
- `GET /api/health` — Health check
- `GET /api/jobs/:id` — Job status polling
- `POST /messages` — Legacy REST API
- `POST /mcp` — MCP Streamable HTTP interface

## Key Environment Variables

- `PROJECT_GCS_PATH` — GCS path to project (e.g., `gs://bucket/agent-name`)
- `WORKSPACE_PATH` — Local workspace root (default: `/workspace`)
- `PORT` — HTTP port (default: `8080`)
- `AUTH_MODE` — `none`, `bearer`, or `gcp-iap`
- `AUTH_BEARER_TOKEN` — Token for bearer auth
- `MAX_CONCURRENT_JOBS` — Concurrency limit (default: `3`)
- `JOB_TIMEOUT_SECONDS` — Agent timeout (default: `300`)
- `INTERFACE_MODE` — `rest`, `mcp`, or `both`

## Workspace Layout (session mode)

```
/workspace/
├── repo/           ← bare git repo
├── main/           ← main branch worktree
├── sessions/{id}/  ← per-session git worktrees
└── data/           ← SQLite database
```

## Deployment

```bash
./scripts/deploy.sh <agent-name> <project-dir> [--region=us-central1]
```

See REQUIREMENTS.md and REQUIREMENTS-AMENDMENT-1.md for full specification.
