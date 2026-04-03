# Agent Runtime: Requirements Document

## Project Overview

Build a generic, reusable container runtime that takes any Claude Code project directory and deploys it as a hosted API/MCP endpoint on GCP Cloud Run. The container image is built once and reused across deployments — the project directory is the only thing that varies between instances.

**Core principle:** One container image, many agents. Copy a Claude Code directory to GCS, deploy a Cloud Run service pointing at it, done.

### Naming

- **Project name:** `agent-runtime`
- **Container image:** `agent-runtime`
- **CLI tool:** `agent-deploy` (future, not in scope for v1)

---

## Architecture

```
┌─────────────────────────────────────────────────────┐
│ Cloud Run Service (per agent)                       │
│                                                     │
│  ┌───────────────┐    ┌──────────────────────────┐  │
│  │ HTTP Server    │───▶│ Job Queue (SQLite)       │  │
│  │ (REST + SSE)   │    │                          │  │
│  │                │◀───│ - Enqueue on request     │  │
│  │ Endpoints:     │    │ - Dequeue + run agent    │  │
│  │  POST /messages│    │ - Store results          │  │
│  │  GET /jobs/:id │    │ - Poll for completion    │  │
│  │  GET /health   │    └──────────┬───────────────┘  │
│  │  SSE /stream   │               │                  │
│  │  MCP /mcp/sse  │               ▼                  │
│  └───────────────┘    ┌──────────────────────────┐  │
│                       │ Agent SDK (query())       │  │
│                       │                          │  │
│                       │ - Reads CLAUDE.md        │  │
│                       │ - Loads .claude/ config   │  │
│                       │ - Spawns MCP servers     │  │
│                       │ - Executes agent loop    │  │
│                       │ - Tool calls + reasoning │  │
│                       └──────────────────────────┘  │
│                                                     │
│  ┌─────────────────────────────────────────────────┐│
│  │ Workspace (GCS FUSE mount)                      ││
│  │  /workspace/project/  ← synced from GCS         ││
│  │  /workspace/sessions/ ← agent working directory  ││
│  │  /workspace/outputs/  ← durable output files     ││
│  └─────────────────────────────────────────────────┘│
└─────────────────────────────────────────────────────┘

External:
  - GCS bucket: project directories + output persistence
  - GCP Secret Manager: API keys, MCP server credentials
  - Artifact Registry: container image
```

---

## Components

### 1. Dockerfile

**Location:** `Dockerfile`

A single multi-stage Dockerfile that produces the generic runtime image.

**Base image:** `node:22-bookworm` (need Node for MCP servers, can install Python on top)

**Pre-installed in the image:**
- Node.js 22 LTS
- Python 3.12 + pip
- Claude Agent SDK (`@anthropic-ai/claude-agent-sdk` or Python equivalent — check latest package name at build time)
- Common MCP server packages (pre-install to avoid cold-start installs):
  - `@anthropic-ai/mcp-server-filesystem`
  - `@anthropic-ai/mcp-server-github`
  - `@anthropic-ai/mcp-server-brave-search`
  - `@anthropic-ai/mcp-server-postgres`
- gcsfuse (for GCS FUSE mounting)
- sqlite3
- git (agents may need it)
- The entrypoint server code (this project's `src/`)

**NOT in the image:**
- Any project-specific code or configuration
- Any secrets or API keys

**Build:**
```bash
docker build -t agent-runtime .
```

### 2. Entrypoint Server

**Location:** `src/server.ts`

A single TypeScript process that handles startup, the HTTP API, the job queue, and agent invocation.

#### Startup Sequence

1. Read environment variables:
   - `PROJECT_GCS_PATH` — GCS path to the project directory (e.g., `gs://my-agents/knowledge-worker`)
   - `WORKSPACE_PATH` — local workspace root (default: `/workspace`)
   - `PORT` — HTTP port (default: `8080`, Cloud Run convention)
   - `INTERFACE_MODE` — `rest`, `mcp`, or `both` (default: `both`)
   - `MAX_CONCURRENT_JOBS` — concurrency limit for agent invocations (default: `3`)
   - `JOB_TIMEOUT_SECONDS` — max time for a single agent invocation (default: `300`)
   - `AUTH_MODE` — `none`, `bearer`, or `gcp-iap` (default: `none` for dev, should be set in production)
   - `AUTH_BEARER_TOKEN` — bearer token when `AUTH_MODE=bearer` (should come from Secret Manager)

2. Sync project directory from GCS:
   - Copy `$PROJECT_GCS_PATH` → `$WORKSPACE_PATH/project/`
   - This is a one-time sync at startup (not FUSE mount for the project files — we want them local for fast reads)
   - Use `gcloud storage cp -r` or the Node.js GCS SDK

3. Check for `agent.yaml` in the project root (optional config — see section below). Apply defaults for anything not specified.

4. Install additional dependencies if declared in `agent.yaml` or found in the project:
   - `requirements.txt` → `pip install -r`
   - `package.json` → `npm install`
   - `agent.yaml` python_deps / node_deps → install individually

5. Resolve secrets from GCP Secret Manager:
   - Read `agent.yaml` for `env_required` list
   - For each required env var not already set, attempt to read from Secret Manager using the convention: secret name = `agent-runtime-{service-name}-{ENV_VAR_NAME}` (lowercase, hyphens)
   - Fall back to `agent-runtime-shared-{ENV_VAR_NAME}` for shared secrets (e.g., `ANTHROPIC_API_KEY`)
   - Inject resolved secrets into the process environment before spawning agents

6. Initialize SQLite database at `$WORKSPACE_PATH/jobs.db` for the job queue.

7. Mount GCS FUSE at `$WORKSPACE_PATH/outputs/` for durable file output (or use direct GCS writes — implementer's choice based on complexity).

8. Start HTTP server on `$PORT`.

#### HTTP API

All endpoints except `/health` are subject to authentication middleware.

**`GET /health`**
- Returns `200 OK` with `{ "status": "healthy", "project": "<project-name>", "uptime": <seconds> }`
- Used by Cloud Run health checks
- No auth required

**`POST /messages`**
- Request body:
  ```json
  {
    "prompt": "string — the user message",
    "session_id": "string — optional, for multi-turn conversations",
    "stream": "boolean — optional, default false",
    "options": {
      "allowed_tools": ["array — optional, override default tools"],
      "timeout_seconds": "number — optional, override default timeout"
    }
  }
  ```
- If `stream: false` (default):
  - Enqueue job, return immediately with:
    ```json
    { "job_id": "uuid", "status": "queued" }
    ```
  - HTTP 202 Accepted
- If `stream: true`:
  - Hold connection open, return SSE stream
  - Events: `job_queued`, `agent_start`, `tool_call`, `tool_result`, `text_delta`, `result`, `error`
  - Each event is JSON in the SSE `data` field
  - If connection drops, job continues in background and result is retrievable via `/jobs/:id`

**`GET /jobs/:id`**
- Returns job status and result:
  ```json
  {
    "job_id": "uuid",
    "status": "queued | running | completed | failed",
    "created_at": "ISO timestamp",
    "completed_at": "ISO timestamp or null",
    "result": "string — agent response text, null if not completed",
    "error": "string — error message if failed, null otherwise",
    "tool_calls": ["array — log of tool calls made during execution"],
    "output_files": ["array — list of GCS URLs for files created by agent"]
  }
  ```

**`GET /jobs`**
- Returns list of recent jobs (last 50, paginated)
- Query params: `status`, `session_id`, `limit`, `offset`

**`GET /mcp/sse`** (only when `INTERFACE_MODE` is `mcp` or `both`)
- MCP SSE transport endpoint
- Implements the MCP server protocol
- Exposes tools that map to the agent's capabilities:
  - `ask` tool: sends a prompt to the agent, returns the response
  - Optionally: surfaces the project's internal MCP tools directly (pass-through mode)
- This allows the deployed agent to be consumed by other Claude Code sessions or MCP clients

**`POST /mcp/message`** (only when `INTERFACE_MODE` is `mcp` or `both`)
- MCP message endpoint (paired with SSE for bidirectional communication)

#### Authentication Middleware

- `AUTH_MODE=none`: no auth (dev/testing only)
- `AUTH_MODE=bearer`: check `Authorization: Bearer <token>` header against `AUTH_BEARER_TOKEN`
- `AUTH_MODE=gcp-iap`: validate GCP Identity-Aware Proxy JWT token (for production behind IAP)

#### Job Queue

**Location:** `src/queue.ts`

SQLite-based job queue. Simple, no external dependencies, works in a single container.

**Schema:**
```sql
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  prompt TEXT NOT NULL,
  options TEXT, -- JSON
  status TEXT NOT NULL DEFAULT 'queued', -- queued, running, completed, failed
  result TEXT,
  error TEXT,
  tool_calls TEXT, -- JSON array
  output_files TEXT, -- JSON array of GCS URLs
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  completed_at TEXT
);

CREATE INDEX idx_jobs_status ON jobs(status);
CREATE INDEX idx_jobs_session ON jobs(session_id);
```

**Worker loop:**
- Runs on a setInterval or similar (every 500ms)
- Dequeues up to `MAX_CONCURRENT_JOBS` jobs
- For each job, spawns an agent invocation (see below)
- Updates status as the job progresses

#### Agent Invocation

**Location:** `src/agent.ts`

Wraps the Claude Agent SDK `query()` function.

```typescript
// Pseudocode — adapt to actual SDK API
async function runAgent(job: Job): Promise<AgentResult> {
  const messages = await getSessionHistory(job.session_id); // if multi-turn

  const stream = query({
    prompt: job.prompt,
    options: {
      cwd: `${WORKSPACE_PATH}/project`,
      settingSources: ['project'], // picks up .claude/ config, CLAUDE.md, skills, etc.
      allowedTools: job.options?.allowed_tools ?? ['Read', 'Edit', 'Bash', 'Glob', 'Grep'],
      // MCP servers defined in .claude/settings.json are auto-discovered
    },
    messages, // prior conversation turns if session_id provided
  });

  const toolCalls = [];
  let resultText = '';

  for await (const event of stream) {
    // Accumulate results
    // Emit SSE events if streaming
    // Track tool calls
    // Capture output files
  }

  return { text: resultText, toolCalls, outputFiles };
}
```

**Session management:**
- If `session_id` is provided, load prior messages from SQLite and pass as conversation history
- Store the new exchange (prompt + response) back to the session table
- Sessions enable multi-turn conversations across requests

**Session schema:**
```sql
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_active TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE session_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  role TEXT NOT NULL, -- 'user' or 'assistant'
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

**Output file handling:**
- After agent completes, scan `$WORKSPACE_PATH/sessions/{job_id}/` for any files the agent created
- Upload to GCS at `$PROJECT_GCS_PATH/outputs/{job_id}/`
- Return GCS URLs in the job result

### 3. Agent Configuration File (Optional)

**Location:** `agent.yaml` in the project root (next to `CLAUDE.md`, `.claude/`, etc.)

This is optional. The runtime works without it using sensible defaults. But it allows project authors to declare runtime needs.

```yaml
# agent.yaml — optional runtime configuration for agent-runtime

runtime:
  # Additional Python packages to install at startup (beyond what's pre-installed)
  python_deps:
    - "some-mcp-server-package>=1.0"

  # Additional Node packages to install at startup
  node_deps:
    - "@some-org/mcp-server-custom"

  # Environment variables required by this agent's MCP servers
  # The runtime resolves these from GCP Secret Manager at startup
  env_required:
    - ANTHROPIC_API_KEY
    - GITHUB_TOKEN
    - BRAVE_API_KEY

interface:
  # Which interface(s) to expose: rest, mcp, or both
  mode: both

  # Authentication mode: none, bearer, or gcp-iap
  auth: bearer

agent:
  # Default allowed tools (can be overridden per-request)
  allowed_tools:
    - Read
    - Edit
    - Bash
    - Glob
    - Grep
    - WebSearch

  # Max execution time per request in seconds
  timeout: 300

  # Max concurrent agent invocations
  max_concurrency: 3
```

### 4. Deployment Configuration

#### GCP Infrastructure

**Artifact Registry:**
- Repository: `agents` in your GCP project
- Image: `us-docker.pkg.dev/{gcp-project}/agents/agent-runtime:latest`

**GCS Bucket:**
- Bucket: `{gcp-project}-agents` (or user-chosen name)
- Structure:
  ```
  gs://{bucket}/
    {agent-name}/           ← project directory
      .claude/
      CLAUDE.md
      agent.yaml
      skills/
      ...
    {agent-name}/outputs/   ← durable outputs written by agent
      {job-id}/
        file1.txt
        ...
  ```

**Secret Manager:**
- Secret naming convention:
  - Shared: `agent-runtime-shared-{env-var-name}` (e.g., `agent-runtime-shared-anthropic-api-key`)
  - Per-agent: `agent-runtime-{service-name}-{env-var-name}`
- The Cloud Run service account needs `secretmanager.secretAccessor` role

**Cloud Run Service (per agent):**
- Image: the generic `agent-runtime` image (same for all agents)
- Environment variables:
  - `PROJECT_GCS_PATH=gs://{bucket}/{agent-name}`
  - `INTERFACE_MODE=both` (or as needed)
  - `AUTH_MODE=bearer` (production)
- Secrets: mounted from Secret Manager as env vars
- Execution environment: gen2 (required for FUSE / full Linux)
- Memory: 2Gi minimum (agent + MCP servers)
- CPU: 2 (recommended for concurrent tool execution)
- Timeout: 900s (15 min — max for Cloud Run, gives headroom)
- Min instances: 0 (scale to zero when idle) or 1 (if low-latency needed)
- Max instances: 5 (prevent runaway scaling)
- Concurrency: 10 (per instance — the job queue handles internal concurrency)
- Service account: dedicated SA with roles:
  - `storage.objectViewer` (read project from GCS)
  - `storage.objectCreator` (write outputs to GCS)
  - `secretmanager.secretAccessor` (read secrets)

#### Deploy Script

**Location:** `scripts/deploy.sh`

A shell script that handles the full deployment flow:

```bash
#!/bin/bash
# Usage: ./scripts/deploy.sh <agent-name> <project-dir> [--region=us-central1]
#
# Example:
#   ./scripts/deploy.sh knowledge-worker ./knowledge-worker
#   ./scripts/deploy.sh circuit-signal ./circuit-signal --region=northamerica-northeast1

# Steps:
# 1. Validate project directory (check for CLAUDE.md or .claude/)
# 2. Read agent.yaml if present
# 3. Sync project directory to GCS
# 4. Check Secret Manager for required secrets, prompt if missing
# 5. Deploy (or update) Cloud Run service
```

---

## File Structure

```
agent-runtime/
├── Dockerfile
├── package.json
├── tsconfig.json
├── CLAUDE.md                    ← project instructions for Claude Code to develop this
├── README.md
├── scripts/
│   └── deploy.sh                ← deployment helper script
├── src/
│   ├── server.ts                ← HTTP server (Express or Hono), routes, SSE, MCP
│   ├── queue.ts                 ← SQLite job queue
│   ├── agent.ts                 ← Agent SDK wrapper, session management
│   ├── config.ts                ← Read env vars, agent.yaml, resolve secrets
│   ├── mcp-server.ts            ← MCP server protocol implementation (outward-facing)
│   ├── auth.ts                  ← Authentication middleware
│   ├── storage.ts               ← GCS operations (sync project, upload outputs)
│   ├── secrets.ts               ← GCP Secret Manager client
│   └── types.ts                 ← Shared TypeScript types
└── test/
    ├── server.test.ts
    ├── queue.test.ts
    └── agent.test.ts
```

---

## Implementation Notes

### Technology Choices

- **TypeScript** for the server — consistent with MCP ecosystem, Agent SDK has TS support, nanoclaw pattern
- **Hono** for HTTP framework — lightweight, fast, good SSE support, works well in containers
- **better-sqlite3** for SQLite — synchronous API is fine for a job queue, simpler than async alternatives
- **@google-cloud/storage** for GCS operations
- **@google-cloud/secret-manager** for Secret Manager
- **@anthropic-ai/claude-agent-sdk** (or current package name) for the agent loop — verify exact package name before implementing

### Key Design Decisions

1. **Project sync at startup, not FUSE:** The project directory is copied from GCS to local disk at container startup. This gives fast reads during agent execution. FUSE adds latency on every file read, which matters when the agent is scanning a project. Outputs can use FUSE or direct GCS writes — less latency sensitive.

2. **SQLite for job queue, not Redis:** Single-container deployment, no need for external state. SQLite is embedded, zero-config, and durable across request boundaries within an instance. If horizontal scaling is needed later, swap to Cloud Tasks or Pub/Sub.

3. **Session history in SQLite:** Multi-turn conversations are stored locally. This means sessions are pinned to a Cloud Run instance. For v1 this is acceptable — set `session-affinity` in Cloud Run config. For v2, move session storage to Firestore or Cloud SQL.

4. **MCP server as an interface option:** The deployed agent can itself be an MCP server. This is the composability play — one agent can consume another agent as a tool. The MCP interface wraps the agent behind a simple `ask` tool (and optionally surfaces internal tools as pass-through).

### Error Handling

- If GCS sync fails at startup: log error, exit with non-zero code (Cloud Run will retry)
- If Secret Manager is unreachable: log warning, continue with whatever env vars are present (some may have been set directly on the Cloud Run config)
- If agent invocation fails: mark job as `failed` with error message, do not retry automatically (the caller can resubmit)
- If agent times out: kill the agent loop, mark job as `failed` with timeout error

### Observability

- Structured JSON logging to stdout (Cloud Run routes to Cloud Logging automatically)
- Log events: startup, project sync, secret resolution, job lifecycle (queued/started/completed/failed), agent tool calls
- Emit Cloud Run custom metrics for: job count, job duration, error rate (stretch goal, not required for v1)

---

## Scope

### In Scope (v1)

- [x] Generic Dockerfile with pre-installed runtimes and common MCP servers
- [x] Entrypoint server with REST API (POST /messages, GET /jobs/:id, GET /health)
- [x] SSE streaming for long-running agent invocations
- [x] SQLite job queue with configurable concurrency
- [x] GCS project directory sync at startup
- [x] GCP Secret Manager integration for credentials
- [x] Optional agent.yaml for project-specific runtime config
- [x] Bearer token authentication
- [x] Session management for multi-turn conversations
- [x] Output file capture and upload to GCS
- [x] Deploy script for GCS sync + Cloud Run deployment
- [x] Health check endpoint

### In Scope (v1, stretch)

- [ ] MCP server interface (expose agent as MCP endpoint)
- [ ] GCP IAP authentication mode
- [ ] Pass-through mode for internal MCP tools via external MCP interface

### Out of Scope (v2+)

- CLI tool (`agent-deploy`) for streamlined deployment
- Web UI / dashboard for job monitoring
- Horizontal session storage (Firestore / Cloud SQL)
- Cloud Tasks integration for job queue
- Auto-scaling based on queue depth
- Multi-model support (Bedrock, Vertex, Azure)
- Webhook callbacks on job completion
- Rate limiting per API key
- Project hot-reload (detect GCS changes without restart)
- Container-level isolation (running agent in a nested sandbox within Cloud Run)

---

## Testing Strategy

### Unit Tests

- `queue.test.ts` — enqueue, dequeue, concurrency limits, timeout handling
- `config.test.ts` — agent.yaml parsing, env var resolution, defaults
- `auth.test.ts` — bearer token validation, middleware behavior

### Integration Tests

- Spin up the server locally with a test project directory (no GCS, just local files)
- POST /messages → verify job creation and eventual completion
- SSE stream → verify events arrive in correct order
- Multi-turn session → verify conversation continuity
- Health check → verify response format

### Manual / E2E Test

- Build image, push to Artifact Registry
- Upload a simple test project to GCS (CLAUDE.md + basic config)
- Deploy to Cloud Run
- Hit the API from curl / Postman
- Verify agent reads CLAUDE.md, executes tools, returns results

---

## Open Questions for Implementer

1. **Agent SDK package name:** Verify the exact npm/pip package name for the Claude Agent SDK. The docs reference `claude_agent_sdk` (Python) and the TS version may be `@anthropic-ai/claude-agent-sdk`. Check at implementation time.

2. **Agent SDK streaming API:** The `query()` function returns an async iterable. Confirm the exact event types emitted and their structure to map correctly to SSE events.

3. **MCP server protocol library:** For exposing the agent as an MCP server, use `@anthropic-ai/sdk` MCP server utilities or the `@modelcontextprotocol/sdk` package. Check which is current.

4. **Cloud Run gen2 + gcsfuse:** Confirm that gen2 execution environment supports FUSE mounts for the output directory, or whether direct GCS writes via the SDK are more reliable.

5. **Cold start budget:** Measure the time for GCS sync + optional dependency install. If it exceeds 10s for typical projects, consider baking project directories into derived images for latency-sensitive deployments (at the cost of the "one image" simplicity).
