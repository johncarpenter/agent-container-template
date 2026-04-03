# Agent Runtime

A generic, reusable container runtime that takes any Claude Code project directory and deploys it as a hosted API endpoint on GCP Cloud Run. One container image, many agents.

## How It Works

```
Your Claude Code project     →  Upload to GCS  →  Deploy to Cloud Run  →  API endpoint
  CLAUDE.md                                                                POST /api/chat
  .claude/settings.json                                                    GET  /api/health
  agent.yaml (optional)                                                    POST /mcp
```

The runtime handles everything: syncing your project, resolving secrets, running the agent, streaming responses, managing sessions, and isolating concurrent users with git worktrees.

## Quick Start

### Prerequisites

- Node.js 22+
- Docker
- GCP project with billing enabled
- `gcloud` CLI authenticated (`gcloud auth login`)

### 1. Prepare Your Agent Project

Create a directory with your Claude Code configuration:

```
my-agent/
├── CLAUDE.md              # Agent instructions (required)
├── .claude/
│   └── settings.json      # MCP servers, tool config
├── agent.yaml             # Runtime config (optional)
└── ...                    # Any other project files
```

### 2. Deploy

```bash
# Clone this repo
git clone https://github.com/johncarpenter/agent-container-template.git
cd agent-container-template

# Deploy your agent (builds image, syncs to GCS, deploys to Cloud Run)
./scripts/deploy.sh my-agent ./path/to/my-agent
```

That's it. The script will:
1. Validate your project directory
2. Upload it to GCS
3. Check for required secrets in Secret Manager
4. Build and push the container image
5. Deploy a Cloud Run service
6. Print the service URL

### 3. Use Your Agent

```bash
# Health check
curl https://my-agent-xxxxx.run.app/api/health

# Send a message (Vercel AI SDK compatible)
curl -X POST https://my-agent-xxxxx.run.app/api/chat \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -d '{
    "messages": [{"role": "user", "content": "Hello, what can you do?"}]
  }'

# Legacy REST API
curl -X POST https://my-agent-xxxxx.run.app/messages \
  -H "Content-Type: application/json" \
  -d '{"prompt": "Hello"}'
```

## Local Development

```bash
npm install
npm run dev
```

The server starts on `http://localhost:8080` in local mode (no GCS sync, no secrets resolution). Place your agent project in `/workspace/project/` or set `WORKSPACE_PATH` to a local directory.

```bash
# Run with a local project directory
WORKSPACE_PATH=./test-workspace npm run dev
```

### Running Tests

```bash
npm test           # Run all tests
npm run test:watch # Watch mode
```

## Architecture

```
┌──────────────────────────────────────────────────────────┐
│ Cloud Run Service                                        │
│                                                          │
│  ┌──────────────┐     ┌────────────────────────────────┐│
│  │ Hono HTTP    │────▶│ Job Queue (SQLite)              ││
│  │              │     │                                  ││
│  │ POST /api/chat     │ ┌──────────────────────────────┐││
│  │ GET  /api/health   │ │ Agent SDK (query())          │││
│  │ POST /mcp    │     │ │ - Reads CLAUDE.md            │││
│  │ Session API  │     │ │ - Runs tools, MCP servers    │││
│  └──────────────┘     │ │ - Streams via AI SDK protocol│││
│                       │ └──────────────────────────────┘││
│  ┌──────────────────────────────────────────────────────┐│
│  │ Git Workspace Isolation                              ││
│  │  /workspace/repo/      ← bare git repo              ││
│  │  /workspace/main/      ← main branch worktree       ││
│  │  /workspace/sessions/  ← per-session worktrees      ││
│  └──────────────────────────────────────────────────────┘│
└──────────────────────────────────────────────────────────┘
```

## API Reference

### `POST /api/chat`

Vercel AI SDK compatible endpoint. Works with `useChat()` out of the box.

**Request:**

```json
{
  "messages": [
    { "id": "msg-1", "role": "user", "content": "Edit the about page" }
  ],
  "sessionId": "optional-session-id",
  "config": {
    "allowedTools": ["Read", "Edit", "Bash"],
    "timeout": 300
  }
}
```

**Response:** SSE stream following the [Vercel AI SDK UI Message Stream Protocol](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol).

Required response header: `x-vercel-ai-ui-message-stream: v1`

Stream events include:
- `start`, `text-start`, `text-delta`, `text-end` — text content
- `tool-call-streaming-start`, `tool-call`, `tool-result` — tool execution
- `start-step`, `finish-step` — step boundaries
- `data-session` — session ID and branch info
- `data-file-change` — files modified by the agent
- `data-usage` — token usage and model info
- `finish`, `[DONE]` — stream complete

### `POST /api/sessions`

Create a new session (auto-created on first `/api/chat` if omitted).

**Response:** `201`

```json
{
  "sessionId": "uuid",
  "branch": "session/uuid",
  "createdAt": "2026-04-03T12:00:00Z"
}
```

### `GET /api/sessions/:id`

Get session status and metadata.

**Response:**

```json
{
  "sessionId": "uuid",
  "status": "active",
  "branch": "session/uuid",
  "createdAt": "2026-04-03T12:00:00Z",
  "lastActiveAt": "2026-04-03T12:05:00Z",
  "changedFiles": ["content/pages/about.md"],
  "ahead": 3,
  "behind": 0
}
```

### `POST /api/sessions/:id/close`

Merge session changes back to main and clean up the worktree.

**Response:**

```json
{
  "sessionId": "uuid",
  "mergeStatus": "clean",
  "conflictFiles": [],
  "mergeCommit": "abc123"
}
```

### `POST /api/sessions/:id/sync`

Rebase the session branch on top of current main (pull in other sessions' merged changes).

### `DELETE /api/sessions/:id`

Force-close a session, discarding all uncommitted work.

### `GET /api/health`

Health check (no authentication required).

```json
{ "status": "healthy", "project": "my-agent", "uptime": 120 }
```

### `GET /api/jobs/:id`

Poll for job completion (fallback for non-streaming clients).

### `POST /messages` (Legacy)

Non-streaming REST endpoint. Returns `202` with a `job_id` for polling.

```json
{ "prompt": "string", "session_id": "optional", "options": {} }
```

### `POST /mcp`

MCP Streamable HTTP endpoint. Exposes an `ask` tool for use by other Claude Code sessions or MCP clients.

## Configuration

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PROJECT_GCS_PATH` | — | GCS path to project directory (e.g., `gs://bucket/agent-name`) |
| `WORKSPACE_PATH` | `/workspace` | Local workspace root |
| `PORT` | `8080` | HTTP server port |
| `AUTH_MODE` | `none` | `none`, `bearer`, or `gcp-iap` |
| `AUTH_BEARER_TOKEN` | — | Token for bearer authentication |
| `MAX_CONCURRENT_JOBS` | `3` | Maximum concurrent agent invocations |
| `JOB_TIMEOUT_SECONDS` | `300` | Per-invocation timeout |
| `INTERFACE_MODE` | `both` | `rest`, `mcp`, or `both` |
| `GOOGLE_CLOUD_PROJECT` | — | GCP project (auto-set on Cloud Run) |

### agent.yaml

Optional configuration file in your project root:

```yaml
runtime:
  # Additional packages to install at startup
  python_deps:
    - "some-package>=1.0"
  node_deps:
    - "@some-org/mcp-server-custom"

  # Secrets to resolve from GCP Secret Manager
  env_required:
    - ANTHROPIC_API_KEY
    - GITHUB_TOKEN

interface:
  mode: both          # rest | mcp | both
  auth: bearer        # none | bearer | gcp-iap

agent:
  allowed_tools:      # Default tools (overridable per-request)
    - Read
    - Edit
    - Bash
    - Glob
    - Grep
  timeout: 300        # Seconds per invocation
  max_concurrency: 3

sessions:
  enabled: true       # Git-based workspace isolation
  auto_commit: true   # Commit after each file-modifying tool call
  idle_timeout: 3600  # Auto-close idle sessions (seconds)
  max_active: 10      # Max concurrent sessions per instance

merge:
  strategy: agent-assisted   # agent-assisted | last-write-wins | queue-for-review
  auto_push: true            # Sync main to GCS after merge
  protected_paths:           # Paths that require human review
    - ".claude/"
    - "agent.yaml"
```

## Deploy Script Reference

```bash
./scripts/deploy.sh <agent-name> <project-dir> [options]
```

| Option | Default | Description |
|--------|---------|-------------|
| `--region=REGION` | `us-central1` | GCP region |
| `--project=PROJECT` | Current `gcloud` project | GCP project ID |
| `--bucket=BUCKET` | `{project}-agents` | GCS bucket name |
| `--min-instances=N` | `0` | Minimum Cloud Run instances |
| `--max-instances=N` | `5` | Maximum Cloud Run instances |
| `--image=IMAGE` | Auto-built | Pre-built image URL |
| `--dry-run` | — | Print commands without executing |

### Examples

```bash
# Basic deployment
./scripts/deploy.sh knowledge-worker ./knowledge-worker

# Custom region
./scripts/deploy.sh knowledge-worker ./knowledge-worker --region=northamerica-northeast1

# Keep warm (1 min instance)
./scripts/deploy.sh knowledge-worker ./knowledge-worker --min-instances=1

# Dry run (see what would happen)
./scripts/deploy.sh knowledge-worker ./knowledge-worker --dry-run
```

## GCP Setup

### Required APIs

```bash
gcloud services enable \
  run.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  storage.googleapis.com
```

### Secrets

Secrets are resolved from GCP Secret Manager using this naming convention:

- Per-agent: `agent-runtime-{agent-name}-{env-var-name}` (e.g., `agent-runtime-knowledge-worker-github-token`)
- Shared: `agent-runtime-shared-{env-var-name}` (e.g., `agent-runtime-shared-anthropic-api-key`)

Environment variable names are lowercased and underscores become hyphens.

```bash
# Create a shared Anthropic API key
gcloud secrets create agent-runtime-shared-anthropic-api-key
echo -n "sk-ant-..." | gcloud secrets versions add agent-runtime-shared-anthropic-api-key --data-file=-

# Create a per-agent GitHub token
gcloud secrets create agent-runtime-knowledge-worker-github-token
echo -n "ghp_..." | gcloud secrets versions add agent-runtime-knowledge-worker-github-token --data-file=-
```

### Service Account

The Cloud Run service account needs these roles:

- `roles/storage.objectViewer` — read project from GCS
- `roles/storage.objectCreator` — write outputs to GCS
- `roles/secretmanager.secretAccessor` — read secrets

### Cloud Run Configuration

The deploy script sets these defaults:

| Setting | Value | Reason |
|---------|-------|--------|
| Execution environment | gen2 | Required for FUSE/full Linux |
| Memory | 2Gi | Agent + MCP servers |
| CPU | 2 | Concurrent tool execution |
| Timeout | 900s | Long-running agent invocations |
| Concurrency | 10 | Per-instance (job queue manages internal concurrency) |
| Session affinity | Enabled | Sessions are pinned to instances (SQLite is local) |

## Frontend Integration

Connect any Vercel AI SDK frontend with zero custom code:

```typescript
'use client';
import { useChat } from '@ai-sdk/react';
import { useState } from 'react';

export default function AgentChat() {
  const [sessionId, setSessionId] = useState<string | null>(null);

  const { messages, sendMessage, isLoading } = useChat({
    api: 'https://my-agent.run.app/api/chat',
    body: { sessionId },
    headers: { 'Authorization': 'Bearer YOUR_TOKEN' },
    onData: (data) => {
      if (data.type === 'data-session' && !sessionId) {
        setSessionId(data.data.sessionId);
      }
    }
  });

  return (
    <div>
      {messages.map(m => (
        <div key={m.id}>
          <strong>{m.role}:</strong>
          {m.parts.map((p, i) =>
            p.type === 'text' ? <span key={i}>{p.text}</span> : null
          )}
        </div>
      ))}
      <form onSubmit={e => {
        e.preventDefault();
        const input = e.currentTarget.elements.namedItem('input') as HTMLInputElement;
        sendMessage({ text: input.value });
        input.value = '';
      }}>
        <input name="input" placeholder="Ask the agent..." />
        <button type="submit" disabled={isLoading}>Send</button>
      </form>
    </div>
  );
}
```

## Building the Container Image Manually

```bash
# Build
docker build -t agent-runtime .

# Run locally (no GCS)
docker run -p 8080:8080 \
  -e ANTHROPIC_API_KEY=sk-ant-... \
  -v ./my-agent:/workspace/project \
  agent-runtime

# Push to Artifact Registry
docker tag agent-runtime us-docker.pkg.dev/PROJECT/agents/agent-runtime:latest
docker push us-docker.pkg.dev/PROJECT/agents/agent-runtime:latest
```

## Project Structure

```
agent-runtime/
├── Dockerfile                 # Multi-stage container image
├── scripts/
│   └── deploy.sh              # GCS sync + Cloud Run deployment
├── src/
│   ├── server.ts              # Hono HTTP server, routes, startup
│   ├── stream.ts              # Vercel AI SDK stream protocol encoder
│   ├── agent.ts               # Claude Agent SDK wrapper
│   ├── queue.ts               # SQLite job queue + session store
│   ├── session.ts             # Session lifecycle management
│   ├── git.ts                 # Git operations (worktrees, merge)
│   ├── hooks.ts               # Auto-commit hooks for tool calls
│   ├── config.ts              # Env vars + agent.yaml parsing
│   ├── auth.ts                # Bearer / IAP authentication
│   ├── storage.ts             # GCS sync and output upload
│   ├── secrets.ts             # Secret Manager client
│   ├── mcp-server.ts          # MCP server interface
│   ├── logger.ts              # Structured JSON logging
│   └── types.ts               # Shared TypeScript types
└── test/
    ├── auth.test.ts
    ├── config.test.ts
    ├── git.test.ts
    ├── queue.test.ts
    ├── server.test.ts
    └── stream.test.ts
```

## License

MIT
