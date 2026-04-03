import type { GitOps } from './git.js';
import { log } from './logger.js';
import type { AISDKStreamEncoder } from './stream.js';
import type { HookCallback, HookCallbackMatcher } from '@anthropic-ai/claude-agent-sdk';

const FILE_MODIFYING_TOOLS = ['Edit', 'Write', 'Bash', 'MultiEdit', 'NotebookEdit'];

/**
 * Creates Agent SDK hooks for auto-committing file changes after tool calls.
 * Returns a hooks config compatible with the Agent SDK query() options.
 */
export function createAutoCommitHooks(
  git: GitOps,
  sessionId: string,
  streamEncoder?: AISDKStreamEncoder,
): { PostToolUse: HookCallbackMatcher[] } {
  const hookFn: HookCallback = async (input, _toolUseId, _options) => {
    if (input.hook_event_name !== 'PostToolUse') {
      return { continue: true };
    }

    const toolName = 'tool_name' in input ? (input.tool_name as string) : 'unknown';

    try {
      const sha = await git.autoCommit(sessionId, `agent: ${toolName}`);
      if (sha) {
        log('debug', 'Auto-committed after tool call', {
          sessionId,
          tool: toolName,
          sha,
        });

        if (streamEncoder) {
          streamEncoder.onFileChange('*', 'modified');
        }
      }
    } catch (err) {
      log('warn', 'Auto-commit failed', {
        sessionId,
        tool: toolName,
        error: String(err),
      });
    }

    return { continue: true };
  };

  return {
    PostToolUse: [
      {
        matcher: FILE_MODIFYING_TOOLS.join('|'),
        hooks: [hookFn],
      },
    ],
  };
}
