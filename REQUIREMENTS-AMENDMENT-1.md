# Agent Runtime: Amendment 1 — Sessions, Git Workspace Isolation, and Vercel AI SDK Compatibility

**Amends:** REQUIREMENTS.md (Cloud Run)
**Date:** 2026-04-03

This amendment adds three capabilities to the base requirements:

1. Git-based workspace isolation for multi-user/multi-session access
2. Session lifecycle management with branching and merge-back
3. Vercel AI SDK–compatible streaming API (replacing the custom SSE format)

---

## 1. Git-Based Workspace Isolation

### Problem

The base spec has a single `/workspace/project/` directory. When multiple users or concurrent requests hit the same agent, they share a filesystem. An agent running bash commands or writing files in one session can collide with another. For CMS-style use cases, multiple sessions editing the same content need conflict resolution.

### Solution

The project directory is a git repository. Each session gets its own git worktree (branch). Changes merge back to main on session close.

### Workspace Layout

```
/workspace/
├── repo/                          ← bare git repo (cloned from GCS at startup)
│   └── .git/
├── main/                          ← checked-out working copy of main branch
│   ├── .claude/
│   ├── CLAUDE.md
│   ├── content/
│   └── ...
├── sessions/
│   ├── {session-id-1}/           ← git worktree on branch session/{session-id-1}
│   │   ├── .claude/
│   │   ├── CLAUDE.md
│   │   └── content/              ← agent works here freely
│   └── {session-id-2}/           ← another concurrent session
│       └── ...
└── data/
    └── agent-runtime.db          ← SQLite (jobs, sessions, merge queue)
```

### Startup Sequence (revised)

1. Sync project from GCS to `/workspace/repo/` (or `git clone` if it's a GitHub URL)
2. If the project is not already a git repo, initialize one:
   ```bash
   cd /workspace/repo && git init && git add -A && git commit -m "initial"
   ```
3. Create the main working copy:
   ```bash
   git worktree add /workspace/main main
   ```
4. Boot the HTTP server. Sessions are created on demand.

### Session Lifecycle

```
POST /api/chat (with sessionId or new) →
  if new session:
    git worktree add /workspace/sessions/{id} -b session/{id} main
  agent runs with cwd = /workspace/sessions/{id}
  agent makes changes, commits to session/{id} branch
  →
  on session close (explicit or timeout):
    attempt merge session/{id} → main
    if clean:
      push main back to GCS/origin
      git worktree remove /workspace/sessions/{id}
      delete branch session/{id}
    if conflict:
      queue for resolution (see Conflict Resolution below)
```

### Session Management API

**`POST /api/sessions`**
- Creates a new session explicitly (optional — sessions auto-create on first message)
- Returns: `{ "sessionId": "uuid", "branch": "session/uuid", "createdAt": "ISO" }`

**`GET /api/sessions/:id`**
- Returns session metadata: status, branch, file changes, uncommitted work
- Response:
  ```json
  {
    "sessionId": "uuid",
    "status": "active | merging | merged | conflict",
    "branch": "session/uuid",
    "createdAt": "ISO",
    "lastActiveAt": "ISO",
    "changedFiles": ["content/pages/about.md", "content/pages/pricing.md"],
    "ahead": 3,
    "behind": 0
  }
  ```

**`POST /api/sessions/:id/close`**
- Triggers merge-back to main
- Returns merge result:
  ```json
  {
    "sessionId": "uuid",
    "mergeStatus": "clean | conflict | pending",
    "conflictFiles": [],
    "mergeCommit": "sha"
  }
  ```

**`POST /api/sessions/:id/sync`**
- Rebases the session branch on top of current main
- Use to pull in changes from other sessions that have already merged
- Returns: `{ "status": "rebased", "behind": 0 }`

**`DELETE /api/sessions/:id`**
- Force-closes a session, discarding uncommitted work
- Removes worktree and branch

### Conflict Resolution

When a merge produces conflicts, the system has three strategies (configurable in `agent.yaml`):

```yaml
# agent.yaml
merge:
  strategy: agent-assisted    # or: last-write-wins, queue-for-review
  auto_commit: true           # agent commits after each tool call (recommended)
```

**`agent-assisted` (default):** Spawn a short-lived agent session with the merge conflict diff as context. The agent reads both versions, understands intent, produces a merged result, and commits it. The system prompt for the merge agent includes the original session's CLAUDE.md context so the merge is domain-aware.

**`last-write-wins`:** Force-merge using the session branch's version for all conflicted files. Notify the other session's author via the job result metadata.

**`queue-for-review`:** Mark the session as `status: conflict` and return the conflict details in the API response. A human or external process resolves the conflict and calls `POST /api/sessions/:id/resolve` with the resolution.

### Auto-Commit Behavior

The agent runtime wraps each agent tool call with a post-execution hook. After any file modification (Edit, Write, Bash commands that create files), the runtime auto-commits:

```bash
cd /workspace/sessions/{session-id}
git add -A
git commit -m "agent: {tool_name} - {brief description}" --allow-empty
```

This gives fine-grained history and makes merges cleaner (smaller commits = fewer conflicts). The Agent SDK's hooks feature can be used for this.

### Git Configuration

The runtime configures git with sensible defaults at startup:

```bash
git config user.name "agent-runtime"
git config user.email "agent@{agent-name}.agents.discontinuity.ai"
git config merge.conflictStyle diff3    # better conflict markers for agent resolution
```

---

## 2. Vercel AI SDK–Compatible API

### Motivation

The Vercel AI SDK (`ai` package, v6+) is the de facto standard for building AI-powered frontends in React/Next.js/Svelte/Vue. Making the agent-runtime API compatible means any developer can connect a `useChat()` hook to a deployed agent with zero custom code on the frontend.

### API Changes

The base spec's `POST /messages` endpoint is replaced with a Vercel AI SDK–compatible endpoint. The custom SSE format is replaced with the AI SDK's data stream protocol.

#### Primary Endpoint: `POST /api/chat`

This is the endpoint that `useChat()` calls by default.

**Request body** (matches Vercel AI SDK `useChat` format):

```typescript
{
  // Messages array — the full conversation history from the frontend
  // The AI SDK sends the complete history on each request
  messages: [
    {
      id: "msg-uuid",
      role: "user" | "assistant",
      content: "string",      // text content for simple messages
      parts: [                 // rich content parts (AI SDK v6)
        { type: "text", text: "string" },
        { type: "tool-invocation", toolCallId: "...", toolName: "...", args: {}, result: {} }
      ],
      createdAt: "ISO"
    }
  ],

  // Session ID — links this conversation to a git worktree
  // If omitted, a new session is created automatically
  sessionId?: "string",

  // Optional overrides
  config?: {
    allowedTools?: string[],
    timeout?: number
  }
}
```

**Response:** SSE stream following the Vercel AI SDK UI Message Stream Protocol.

**Required headers on response:**
```
Content-Type: text/event-stream
Cache-Control: no-cache
Connection: keep-alive
x-vercel-ai-ui-message-stream: v1
```

#### Stream Protocol Implementation

The server translates Agent SDK events into Vercel AI SDK stream parts:

```typescript
// Mapping: Agent SDK events → Vercel AI SDK stream parts

// Agent starts processing
data: {"type":"start","messageId":"{uuid}"}

// Agent produces text
data: {"type":"text-start","id":"{uuid}"}
data: {"type":"text-delta","id":"{uuid}","delta":"Here's what I found..."}
data: {"type":"text-delta","id":"{uuid}","delta":" The file has been updated."}
data: {"type":"text-end","id":"{uuid}"}

// Agent calls a tool (MCP server, bash, file edit, etc.)
data: {"type":"start-step"}
data: {"type":"tool-input-start","toolCallId":"{id}","toolName":"Bash"}
data: {"type":"tool-input-delta","toolCallId":"{id}","inputTextDelta":"{\"command\":\"ls -la\"}"}
data: {"type":"tool-input-available","toolCallId":"{id}","toolName":"Bash","input":{"command":"ls -la"}}
data: {"type":"tool-output-available","toolCallId":"{id}","output":{"stdout":"file1.txt\nfile2.txt"}}
data: {"type":"finish-step"}

// Agent produces more text after tool use
data: {"type":"start-step"}
data: {"type":"text-start","id":"{uuid2}"}
data: {"type":"text-delta","id":"{uuid2}","delta":"I found two files in the directory."}
data: {"type":"text-end","id":"{uuid2}"}
data: {"type":"finish-step"}

// Stream complete
data: {"type":"finish"}
data: [DONE]
```

#### Custom Data Parts for Agent-Specific Metadata

Use the AI SDK's `data-*` part type to send agent-specific information:

```
// Session info (sent at stream start)
data: {"type":"data-session","data":{"sessionId":"uuid","branch":"session/uuid"}}

// File changes made by agent (sent after tool calls that modify files)
data: {"type":"data-file-change","data":{"path":"content/pages/about.md","action":"modified"}}

// Job ID for async retrieval
data: {"type":"data-job","data":{"jobId":"uuid","status":"running"}}

// Cost tracking
data: {"type":"data-usage","data":{"inputTokens":1523,"outputTokens":847,"model":"claude-sonnet-4.6"}}
```

Frontend developers can handle these with the AI SDK's `data` part handling:

```typescript
// Frontend: handling custom data parts
const { messages } = useChat({
  api: 'https://knowledge-worker.agents.discontinuity.ai/api/chat',
  onData: (data) => {
    if (data.type === 'data-session') {
      setSessionId(data.data.sessionId);
    }
    if (data.type === 'data-file-change') {
      addFileChange(data.data);
    }
  }
});
```

#### Auxiliary Endpoints

These remain from the base spec but are adjusted for compatibility:

**`GET /api/health`** — unchanged

**`GET /api/jobs/:id`** — unchanged (for async polling fallback)

**`GET /api/sessions/:id`** — new (see Session Management above)

**`POST /api/sessions/:id/close`** — new (trigger merge-back)

**`POST /api/sessions/:id/sync`** — new (rebase on main)

**`POST /api/chat/abort`** — abort an in-progress stream
- Body: `{ "sessionId": "string" }`
- Sends `{"type":"abort","reason":"user cancelled"}` on the active stream
- The agent process is terminated gracefully

#### Conversation History

The Vercel AI SDK sends the full conversation history on every request (stateless-server pattern). The server:

1. Receives the full `messages` array from the frontend
2. Converts `UIMessage` format to the Agent SDK's expected format using `convertToModelMessages()` equivalent logic
3. Passes the converted messages to the Agent SDK `query()` call
4. The Agent SDK handles the conversation internally

For **session continuity** (same git worktree across multiple requests), the `sessionId` parameter links requests to the same workspace. The session's git worktree persists between requests. The conversation history comes from the frontend; the workspace state comes from the git branch.

This means the frontend owns the conversation state and the server owns the workspace state. Clean separation.

---

## 3. Updated File Structure

```
src/
├── server.ts                ← Hono HTTP server, routes
├── stream.ts                ← NEW: Vercel AI SDK stream protocol encoder
│                               Translates Agent SDK events → AI SDK SSE parts
├── queue.ts                 ← Job queue (SQLite) — mostly unchanged
├── agent.ts                 ← Agent SDK wrapper — updated for session cwd
├── session.ts               ← NEW: Session lifecycle (create, close, sync, resolve)
├── git.ts                   ← NEW: Git operations (worktree, branch, merge, commit)
├── config.ts                ← Read env vars, agent.yaml — add merge config
├── mcp-server.ts            ← MCP server protocol (stretch goal, unchanged)
├── auth.ts                  ← Auth middleware — unchanged
├── storage.ts               ← GCS operations — unchanged
├── secrets.ts               ← GCP Secret Manager — unchanged
├── hooks.ts                 ← NEW: Agent SDK hooks for auto-commit after file changes
└── types.ts                 ← Shared types — expanded for sessions
```

### Key New Module: `src/stream.ts`

This module is responsible for translating the Agent SDK's streaming output into the Vercel AI SDK data stream protocol. It's the bridge between the two systems.

```typescript
// Pseudocode for the stream translator
class AISDKStreamEncoder {
  private writer: WritableStreamDefaultWriter;

  // Send an SSE event in AI SDK format
  private send(part: object) {
    this.writer.write(`data: ${JSON.stringify(part)}\n\n`);
  }

  // Called when agent starts
  onAgentStart(sessionId: string, messageId: string) {
    this.send({ type: 'data-session', data: { sessionId } });
    this.send({ type: 'start', messageId });
  }

  // Called for each text chunk from the agent
  onTextDelta(id: string, delta: string) {
    this.send({ type: 'text-delta', id, delta });
  }

  // Called when agent invokes a tool
  onToolCall(toolCallId: string, toolName: string, input: any) {
    this.send({ type: 'start-step' });
    this.send({ type: 'tool-input-start', toolCallId, toolName });
    this.send({ type: 'tool-input-available', toolCallId, toolName, input });
  }

  // Called when tool returns
  onToolResult(toolCallId: string, output: any) {
    this.send({ type: 'tool-output-available', toolCallId, output });
    this.send({ type: 'finish-step' });
  }

  // Called when agent finishes
  onComplete(usage: { inputTokens: number, outputTokens: number }) {
    this.send({ type: 'data-usage', data: usage });
    this.send({ type: 'finish' });
    this.writer.write('data: [DONE]\n\n');
  }
}
```

### Key New Module: `src/git.ts`

Wraps git operations used by the session manager:

```typescript
interface GitOps {
  // Startup
  initRepo(gcsPath: string): Promise<void>;
  ensureMainWorktree(): Promise<void>;

  // Session lifecycle
  createSessionWorktree(sessionId: string): Promise<string>;  // returns path
  removeSessionWorktree(sessionId: string): Promise<void>;

  // During agent execution
  autoCommit(sessionId: string, message: string): Promise<string | null>;  // returns sha

  // Merge
  mergeSession(sessionId: string): Promise<MergeResult>;
  rebaseSession(sessionId: string): Promise<RebaseResult>;

  // Conflict resolution
  getConflictDiff(sessionId: string): Promise<string>;
  resolveConflict(sessionId: string, resolution: 'ours' | 'theirs' | string): Promise<void>;

  // Sync back to origin
  pushMain(gcsPath: string): Promise<void>;
}

type MergeResult = {
  status: 'clean' | 'conflict';
  mergeCommit?: string;
  conflictFiles?: string[];
};
```

### Key New Module: `src/hooks.ts`

Agent SDK hooks for auto-committing file changes:

```typescript
// Using the Agent SDK hooks feature to auto-commit after file modifications
const hooks = {
  afterToolCall: async ({ tool, result, sessionId }) => {
    const fileModifyingTools = ['Edit', 'Write', 'Bash', 'MultiEdit'];
    if (fileModifyingTools.includes(tool.name)) {
      await git.autoCommit(sessionId, `agent: ${tool.name}`);
    }
  }
};
```

---

## 4. Updated agent.yaml Schema

```yaml
# agent.yaml — updated with session and merge config

runtime:
  python_deps: []
  node_deps: []
  env_required:
    - ANTHROPIC_API_KEY

interface:
  mode: both                     # rest, mcp, or both
  auth: bearer

agent:
  allowed_tools:
    - Read
    - Edit
    - Bash
    - Glob
    - Grep
  timeout: 300
  max_concurrency: 3

# NEW: Session and git configuration
sessions:
  enabled: true                  # false = no git isolation, single workspace (simpler)
  auto_commit: true              # commit after each file-modifying tool call
  idle_timeout: 3600             # seconds before auto-closing idle session (1 hour)
  max_active: 10                 # max concurrent sessions per container instance

merge:
  strategy: agent-assisted       # agent-assisted | last-write-wins | queue-for-review
  auto_push: true                # push main to GCS/origin after successful merge
  protected_paths:               # paths that require human review, never auto-merged
    - ".claude/"
    - "agent.yaml"
```

---

## 5. Scope Updates

### Added to v1 Scope

- [x] Vercel AI SDK data stream protocol (`x-vercel-ai-ui-message-stream: v1`)
- [x] `POST /api/chat` endpoint compatible with `useChat()`
- [x] Stream translator (Agent SDK events → AI SDK stream parts)
- [x] Git-based session isolation (worktrees per session)
- [x] Session lifecycle API (create, close, sync, status)
- [x] Auto-commit hooks for file-modifying tool calls
- [x] Merge-back on session close (clean merges only for v1)
- [x] Custom data parts for session info, file changes, usage tracking

### Added to v1 Stretch

- [ ] Agent-assisted conflict resolution
- [ ] `POST /api/chat/abort` for stream cancellation
- [ ] Session rebase (`POST /api/sessions/:id/sync`)
- [ ] Protected paths configuration

### Added to v2+

- [ ] Real-time collaboration (multiple sessions editing, live conflict detection)
- [ ] Optimistic locking at content-block level
- [ ] Webhook notifications for merge events
- [ ] Diff viewer API for reviewing session changes before merge

---

## 6. Frontend Integration Example

A minimal Next.js frontend connecting to a deployed agent:

```typescript
// app/page.tsx
'use client';
import { useChat } from '@ai-sdk/react';
import { useState } from 'react';

export default function AgentChat() {
  const [sessionId, setSessionId] = useState<string | null>(null);

  const { messages, sendMessage, isLoading } = useChat({
    api: 'https://knowledge-worker.agents.discontinuity.ai/api/chat',
    body: { sessionId },  // include sessionId in every request
    headers: {
      'Authorization': 'Bearer <token>'
    },
    onData: (data) => {
      // Capture the sessionId from the first response
      if (data.type === 'data-session' && !sessionId) {
        setSessionId(data.data.sessionId);
      }
    }
  });

  const closeSession = async () => {
    if (!sessionId) return;
    const res = await fetch(
      `https://knowledge-worker.agents.discontinuity.ai/api/sessions/${sessionId}/close`,
      { method: 'POST', headers: { 'Authorization': 'Bearer <token>' } }
    );
    const result = await res.json();
    // result.mergeStatus === 'clean' | 'conflict'
  };

  return (
    <div>
      {messages.map(m => (
        <div key={m.id}>
          {m.role === 'user' ? 'You: ' : 'Agent: '}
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
      </form>
      <button onClick={closeSession}>Save & merge changes</button>
    </div>
  );
}
```

This is the developer experience the platform enables: `useChat()` pointed at an agent URL, session management via the API, and merge-on-close for collaborative content editing.
