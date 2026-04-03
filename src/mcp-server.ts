import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import type { Hono } from 'hono';
import type { RuntimeConfig } from './types.js';
import type { JobQueue } from './queue.js';
import { runAgent } from './agent.js';
import { log } from './logger.js';

export function createMcpServer(config: RuntimeConfig, queue: JobQueue): McpServer {
  const server = new McpServer({
    name: `agent-runtime-${config.projectName}`,
    version: '1.0.0',
  });

  const defaultCwd = config.sessions.enabled
    ? `${config.workspacePath}/main`
    : `${config.workspacePath}/project`;

  server.tool(
    'ask',
    'Send a prompt to the agent and get a response',
    {
      prompt: z.string().describe('The prompt to send to the agent'),
      session_id: z.string().optional().describe('Session ID for multi-turn conversations'),
    },
    async ({ prompt, session_id }) => {
      const job = queue.enqueue(prompt, session_id);
      queue.updateJob(job.id, { status: 'running' });

      try {
        const result = await runAgent({
          job: { ...job, status: 'running' },
          config,
          queue,
          cwd: defaultCwd,
        });

        queue.updateJob(job.id, {
          status: 'completed',
          result: result.text,
          tool_calls: result.toolCalls,
          output_files: result.outputFiles,
        });

        return {
          content: [{ type: 'text' as const, text: result.text }],
        };
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        queue.updateJob(job.id, { status: 'failed', error: errorMsg });
        return {
          content: [{ type: 'text' as const, text: `Error: ${errorMsg}` }],
          isError: true,
        };
      }
    },
  );

  return server;
}

export function mountMcpRoutes(app: Hono, mcpServer: McpServer): void {
  app.all('/mcp', async (c) => {
    log('info', 'MCP request received', { method: c.req.method });

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    await mcpServer.connect(transport);
    const response = await transport.handleRequest(c.req.raw);
    return response;
  });
}
