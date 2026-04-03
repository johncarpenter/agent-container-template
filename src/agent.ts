import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Job, AgentResult, RuntimeConfig, ToolCallRecord } from './types.js';
import type { AISDKStreamEncoder } from './stream.js';
import type { GitOps } from './git.js';
import { JobQueue } from './queue.js';
import { uploadOutputFiles } from './storage.js';
import { createAutoCommitHooks } from './hooks.js';
import { log } from './logger.js';

export interface RunAgentOptions {
  job: Job;
  config: RuntimeConfig;
  queue: JobQueue;
  cwd: string;
  git?: GitOps;
  streamEncoder?: AISDKStreamEncoder;
}

export async function runAgent(opts: RunAgentOptions): Promise<AgentResult> {
  const { job, config, queue, cwd, git, streamEncoder } = opts;

  // Resolve SDK session for multi-turn
  let resumeSessionId: string | undefined;
  if (job.session_id) {
    resumeSessionId = queue.getSdkSessionId(job.session_id) ?? undefined;
  }

  const timeoutSeconds = job.options?.timeout_seconds ?? config.jobTimeoutSeconds;
  const allowedTools = job.options?.allowed_tools ?? config.defaultAllowedTools;

  log('info', 'Starting agent invocation', {
    jobId: job.id,
    sessionId: job.session_id,
    cwd,
    resume: !!resumeSessionId,
    timeout: timeoutSeconds,
  });

  // Notify stream
  if (streamEncoder && job.session_id) {
    streamEncoder.onAgentStart(job.session_id, job.id);
  }

  const toolCalls: ToolCallRecord[] = [];
  let resultText = '';
  let sdkSessionId: string | undefined;
  let usage: AgentResult['usage'] | undefined;

  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), timeoutSeconds * 1000);

  // Build hooks for auto-commit if sessions + git enabled
  const hooks =
    config.sessions.enabled && config.sessions.autoCommit && git && job.session_id
      ? createAutoCommitHooks(git, job.session_id, streamEncoder)
      : undefined;

  try {
    const agentQuery = query({
      prompt: job.prompt,
      options: {
        cwd,
        permissionMode: 'bypassPermissions',
        allowedTools,
        includePartialMessages: true,
        ...(resumeSessionId ? { resume: resumeSessionId } : {}),
        ...(hooks ? { hooks } : {}),
      },
    });

    for await (const message of agentQuery) {
      if (abortController.signal.aborted) {
        break;
      }

      sdkSessionId = message.session_id ?? sdkSessionId;

      if (message.type === 'assistant') {
        // Full assistant message — extract text and tool use
        for (const block of message.message.content) {
          if (block.type === 'text') {
            resultText = block.text;
          } else if (block.type === 'tool_use') {
            const record: ToolCallRecord = {
              tool_name: block.name,
              tool_input: block.input,
            };
            toolCalls.push(record);

            // Stream tool call events
            if (streamEncoder) {
              const toolCallId = block.id;
              streamEncoder.onToolCallStart(toolCallId, block.name);
              streamEncoder.onToolCall(toolCallId, block.name, block.input);
            }
          }
        }
      } else if (message.type === 'result') {
        sdkSessionId = message.session_id ?? sdkSessionId;
        if ('result' in message && typeof message.result === 'string') {
          resultText = message.result;
        }
        // Capture usage info
        if ('usage' in message) {
          const u = message.usage as { input_tokens?: number; output_tokens?: number };
          usage = {
            inputTokens: u?.input_tokens ?? 0,
            outputTokens: u?.output_tokens ?? 0,
          };
        }
      } else if (message.type === 'stream_event') {
        const event = message.event;
        if (
          event.type === 'content_block_delta' &&
          'delta' in event &&
          event.delta.type === 'text_delta'
        ) {
          streamEncoder?.onTextDelta(event.delta.text);
        }
      }
    }
  } catch (err) {
    if (abortController.signal.aborted) {
      throw new Error(`Agent timed out after ${timeoutSeconds}s`);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }

  // Update session mapping
  if (job.session_id && sdkSessionId) {
    queue.updateSessionMapping(job.session_id, sdkSessionId);
  }

  // Upload output files (if not using session-based git)
  let outputFiles: string[] = [];
  if (config.projectGcsPath && !config.sessions.enabled) {
    const sessionDir = `${config.workspacePath}/sessions/${job.id}`;
    outputFiles = await uploadOutputFiles(sessionDir, config.projectGcsPath, job.id);
  }

  log('info', 'Agent invocation complete', {
    jobId: job.id,
    toolCallCount: toolCalls.length,
    outputFileCount: outputFiles.length,
    resultLength: resultText.length,
  });

  return { text: resultText, toolCalls, outputFiles, sdkSessionId, usage };
}

export function startWorker(
  config: RuntimeConfig,
  queue: JobQueue,
  getAgentCwd: (sessionId?: string) => string,
  git?: GitOps,
): { stop: () => void } {
  let running = 0;
  const activeJobs = new Set<string>();

  const interval = setInterval(async () => {
    const available = config.maxConcurrentJobs - running;
    if (available <= 0) return;

    const jobs = queue.dequeueNext(available);
    for (const job of jobs) {
      if (activeJobs.has(job.id)) continue;
      activeJobs.add(job.id);
      running++;

      processJob(job, config, queue, getAgentCwd, git).finally(() => {
        running--;
        activeJobs.delete(job.id);
      });
    }
  }, 500);

  return {
    stop: () => clearInterval(interval),
  };
}

async function processJob(
  job: Job,
  config: RuntimeConfig,
  queue: JobQueue,
  getAgentCwd: (sessionId?: string) => string,
  git?: GitOps,
): Promise<void> {
  try {
    queue.updateJob(job.id, { status: 'running' });
    const cwd = getAgentCwd(job.session_id ?? undefined);
    const result = await runAgent({ job, config, queue, cwd, git });

    queue.updateJob(job.id, {
      status: 'completed',
      result: result.text,
      tool_calls: result.toolCalls,
      output_files: result.outputFiles,
    });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    log('error', 'Job failed', { jobId: job.id, error: errorMessage });

    queue.updateJob(job.id, {
      status: 'failed',
      error: errorMessage,
    });
  }
}
