export type JobStatus = 'queued' | 'running' | 'completed' | 'failed';
export type AuthMode = 'none' | 'bearer' | 'gcp-iap';
export type InterfaceMode = 'rest' | 'mcp' | 'both';
export type SessionStatus = 'active' | 'merging' | 'merged' | 'conflict' | 'closed';
export type MergeStrategy = 'agent-assisted' | 'last-write-wins' | 'queue-for-review';

export interface JobOptions {
  allowed_tools?: string[];
  timeout_seconds?: number;
}

export interface Job {
  id: string;
  session_id: string | null;
  prompt: string;
  options: JobOptions | null;
  status: JobStatus;
  result: string | null;
  error: string | null;
  tool_calls: ToolCallRecord[] | null;
  output_files: string[] | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export interface ToolCallRecord {
  tool_name: string;
  tool_input: unknown;
  result?: unknown;
}

export interface AgentResult {
  text: string;
  toolCalls: ToolCallRecord[];
  outputFiles: string[];
  sdkSessionId?: string;
  usage?: { inputTokens: number; outputTokens: number; model?: string };
}

export interface AgentConfig {
  runtime?: {
    python_deps?: string[];
    node_deps?: string[];
    env_required?: string[];
  };
  interface?: {
    mode?: InterfaceMode;
    auth?: AuthMode;
  };
  agent?: {
    allowed_tools?: string[];
    timeout?: number;
    max_concurrency?: number;
  };
  sessions?: {
    enabled?: boolean;
    auto_commit?: boolean;
    idle_timeout?: number;
    max_active?: number;
  };
  merge?: {
    strategy?: MergeStrategy;
    auto_push?: boolean;
    protected_paths?: string[];
  };
}

export interface RuntimeConfig {
  port: number;
  projectGcsPath: string | null;
  workspacePath: string;
  interfaceMode: InterfaceMode;
  maxConcurrentJobs: number;
  jobTimeoutSeconds: number;
  authMode: AuthMode;
  authBearerToken: string | null;
  projectName: string;
  envRequired: string[];
  defaultAllowedTools: string[];
  agentConfig: AgentConfig | null;
  sessions: {
    enabled: boolean;
    autoCommit: boolean;
    idleTimeout: number;
    maxActive: number;
  };
  merge: {
    strategy: MergeStrategy;
    autoPush: boolean;
    protectedPaths: string[];
  };
}

export interface SessionInfo {
  sessionId: string;
  status: SessionStatus;
  branch: string;
  createdAt: string;
  lastActiveAt: string;
  changedFiles: string[];
  ahead: number;
  behind: number;
}

export interface MergeResult {
  status: 'clean' | 'conflict';
  mergeCommit?: string;
  conflictFiles?: string[];
}

export interface SessionRow {
  session_id: string;
  sdk_session_id: string | null;
  status: string;
  branch: string;
  created_at: string;
  last_active: string;
}

// SSE types kept for backward compat / non-streaming
export type SSEEventType =
  | 'job_queued'
  | 'agent_start'
  | 'tool_call'
  | 'tool_result'
  | 'text_delta'
  | 'result'
  | 'error';

export interface SSEEvent {
  event: SSEEventType;
  data: Record<string, unknown>;
}

export interface SSEEmitter {
  emit(event: SSEEvent): void;
  close(): void;
  onClose(callback: () => void): void;
}

// Vercel AI SDK stream writer interface
export interface AIStreamWriter {
  write(part: AIStreamPart): void;
  close(): void;
}

export type AIStreamPart =
  | { type: 'start'; messageId: string }
  | { type: 'text-start'; id: string }
  | { type: 'text-delta'; id: string; delta: string }
  | { type: 'text-end'; id: string }
  | { type: 'tool-call-streaming-start'; toolCallId: string; toolName: string }
  | { type: 'tool-call-delta'; toolCallId: string; toolName: string; argsTextDelta: string }
  | { type: 'tool-call'; toolCallId: string; toolName: string; args: unknown }
  | { type: 'tool-result'; toolCallId: string; result: unknown }
  | { type: 'start-step' }
  | { type: 'finish-step' }
  | { type: 'finish' }
  | { type: `data-${string}`; data: unknown };

export interface JobRow {
  id: string;
  session_id: string | null;
  prompt: string;
  options: string | null;
  status: string;
  result: string | null;
  error: string | null;
  tool_calls: string | null;
  output_files: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}
