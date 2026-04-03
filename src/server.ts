import { Hono } from 'hono';
import { stream } from 'hono/streaming';
import { serve } from '@hono/node-server';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

import { loadConfig } from './config.js';
import { resolveSecrets } from './secrets.js';
import { syncProjectFromGCS, installProjectDeps, installAdditionalDeps } from './storage.js';
import { createAuthMiddleware } from './auth.js';
import { JobQueue } from './queue.js';
import { runAgent, startWorker } from './agent.js';
import { GitOps } from './git.js';
import { SessionManager } from './session.js';
import { AISDKStreamEncoder, createSSEWriter } from './stream.js';
import { createMcpServer, mountMcpRoutes } from './mcp-server.js';
import { log } from './logger.js';
import type { JobStatus } from './types.js';

async function main() {
  log('info', 'Agent runtime starting');

  // 1. Load configuration
  const config = loadConfig();

  // 2. Ensure workspace directories
  const repoPath = join(config.workspacePath, 'repo');
  const mainPath = join(config.workspacePath, 'main');
  const sessionsPath = join(config.workspacePath, 'sessions');
  const dataPath = join(config.workspacePath, 'data');
  // Legacy paths for non-session mode
  const projectPath = join(config.workspacePath, 'project');
  const outputsPath = join(config.workspacePath, 'outputs');

  mkdirSync(repoPath, { recursive: true });
  mkdirSync(mainPath, { recursive: true });
  mkdirSync(sessionsPath, { recursive: true });
  mkdirSync(dataPath, { recursive: true });
  mkdirSync(projectPath, { recursive: true });
  mkdirSync(outputsPath, { recursive: true });

  // 3. Sync project from GCS
  if (config.projectGcsPath) {
    if (config.sessions.enabled) {
      // Sync to repo path, will be initialized as git
      await syncProjectFromGCS(config.projectGcsPath, repoPath);
    } else {
      await syncProjectFromGCS(config.projectGcsPath, projectPath);
    }
  } else {
    log('info', 'No PROJECT_GCS_PATH set, running in local mode');
  }

  // 4. Initialize git repo and main worktree (if sessions enabled)
  let git: GitOps | undefined;
  let sessionManager: SessionManager | undefined;

  if (config.sessions.enabled) {
    git = new GitOps(config.workspacePath, config.projectName);
    await git.initRepo(repoPath);
    await git.ensureMainWorktree();
    log('info', 'Git workspace isolation enabled');
  }

  // 5. Install additional dependencies
  const depPath = config.sessions.enabled ? mainPath : projectPath;
  await installProjectDeps(depPath);
  if (config.agentConfig?.runtime) {
    await installAdditionalDeps(
      config.agentConfig.runtime.python_deps,
      config.agentConfig.runtime.node_deps,
    );
  }

  // 6. Resolve secrets
  await resolveSecrets(config);

  // 7. Initialize database and session manager
  const dbPath = join(dataPath, 'agent-runtime.db');
  const queue = new JobQueue(dbPath);

  if (git) {
    sessionManager = new SessionManager(git, queue, config);
  }

  // 8. Helper to get agent cwd
  const getAgentCwd = (sessionId?: string): string => {
    if (sessionManager && sessionId) {
      return sessionManager.getProjectCwd(sessionId);
    }
    return config.sessions.enabled ? mainPath : projectPath;
  };

  // 9. Start background worker
  const worker = startWorker(config, queue, getAgentCwd, git);

  // 10. Create HTTP server
  const app = new Hono();
  const authMiddleware = createAuthMiddleware(config);

  // ============================================================
  // Health check (no auth)
  // ============================================================
  app.get('/health', (c) =>
    c.json({
      status: 'healthy',
      project: config.projectName,
      uptime: Math.floor(process.uptime()),
    }),
  );
  app.get('/api/health', (c) =>
    c.json({
      status: 'healthy',
      project: config.projectName,
      uptime: Math.floor(process.uptime()),
    }),
  );

  // Apply auth to API routes
  app.use('/api/*', authMiddleware);
  app.use('/messages', authMiddleware);
  app.use('/jobs/*', authMiddleware);
  app.use('/jobs', authMiddleware);
  app.use('/mcp/*', authMiddleware);

  // ============================================================
  // POST /api/chat — Vercel AI SDK compatible endpoint
  // ============================================================
  app.post('/api/chat', async (c) => {
    const body = await c.req.json();
    const { messages, sessionId: requestSessionId, config: requestConfig } = body;

    // Extract the latest user message as the prompt
    const lastUserMessage = [...(messages ?? [])].reverse().find(
      (m: { role: string }) => m.role === 'user',
    );
    const prompt = lastUserMessage?.content ?? lastUserMessage?.parts
      ?.filter((p: { type: string }) => p.type === 'text')
      .map((p: { text: string }) => p.text)
      .join('\n');

    if (!prompt) {
      return c.json({ error: 'No user message found in messages array' }, 400);
    }

    // Ensure session exists (auto-create if needed)
    let sessionId = requestSessionId;
    let cwd: string;

    if (sessionManager) {
      const session = await sessionManager.ensureSession(sessionId);
      sessionId = session.sessionId;
      cwd = sessionManager.getSessionCwd(sessionId);
    } else {
      cwd = config.sessions.enabled ? mainPath : projectPath;
    }

    // Create job
    const jobOptions = requestConfig
      ? { allowed_tools: requestConfig.allowedTools, timeout_seconds: requestConfig.timeout }
      : undefined;
    const job = queue.enqueue(prompt, sessionId, jobOptions);
    queue.updateJob(job.id, { status: 'running' });

    // Stream response using Vercel AI SDK protocol
    return stream(c, async (honoStream) => {
      // Set required headers
      c.header('Content-Type', 'text/event-stream');
      c.header('Cache-Control', 'no-cache');
      c.header('Connection', 'keep-alive');
      c.header('x-vercel-ai-ui-message-stream', 'v1');

      const writer = createSSEWriter((data) => {
        honoStream.write(data).catch(() => {});
      });
      const encoder = new AISDKStreamEncoder(writer);

      try {
        const result = await runAgent({
          job: { ...job, status: 'running' },
          config,
          queue,
          cwd,
          git,
          streamEncoder: encoder,
        });

        // Complete the stream
        encoder.onComplete(result.usage);

        queue.updateJob(job.id, {
          status: 'completed',
          result: result.text,
          tool_calls: result.toolCalls,
          output_files: result.outputFiles,
        });
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        queue.updateJob(job.id, { status: 'failed', error: errorMessage });
        encoder.onError(errorMessage);
      }
    });
  });

  // ============================================================
  // Session Management API
  // ============================================================

  // POST /api/sessions — create a new session
  app.post('/api/sessions', async (c) => {
    if (!sessionManager) {
      return c.json({ error: 'Sessions are not enabled' }, 400);
    }
    try {
      const session = await sessionManager.createSession();
      return c.json({
        sessionId: session.sessionId,
        branch: session.branch,
        createdAt: session.createdAt,
      }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // GET /api/sessions/:id — get session info
  app.get('/api/sessions/:id', async (c) => {
    if (!sessionManager) {
      return c.json({ error: 'Sessions are not enabled' }, 400);
    }
    try {
      const session = await sessionManager.getSession(c.req.param('id'));
      return c.json(session);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  // POST /api/sessions/:id/close — close session and merge
  app.post('/api/sessions/:id/close', async (c) => {
    if (!sessionManager) {
      return c.json({ error: 'Sessions are not enabled' }, 400);
    }
    try {
      const result = await sessionManager.closeSession(c.req.param('id'));
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // POST /api/sessions/:id/sync — rebase on main
  app.post('/api/sessions/:id/sync', async (c) => {
    if (!sessionManager) {
      return c.json({ error: 'Sessions are not enabled' }, 400);
    }
    try {
      const result = await sessionManager.syncSession(c.req.param('id'));
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // DELETE /api/sessions/:id — force-delete session
  app.delete('/api/sessions/:id', async (c) => {
    if (!sessionManager) {
      return c.json({ error: 'Sessions are not enabled' }, 400);
    }
    try {
      await sessionManager.deleteSession(c.req.param('id'));
      return c.json({ status: 'deleted' });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // ============================================================
  // Legacy REST API (backward compatible)
  // ============================================================

  // POST /messages
  app.post('/messages', async (c) => {
    const body = await c.req.json();
    const { prompt, session_id, options } = body;

    if (!prompt || typeof prompt !== 'string') {
      return c.json({ error: 'prompt is required and must be a string' }, 400);
    }

    const job = queue.enqueue(prompt, session_id, options);
    return c.json({ job_id: job.id, status: 'queued' }, 202);
  });

  // GET /jobs/:id
  app.get('/jobs/:id', (c) => {
    const job = queue.getJob(c.req.param('id'));
    if (!job) {
      return c.json({ error: 'Job not found' }, 404);
    }
    return c.json(job);
  });

  // GET /api/jobs/:id (aliased)
  app.get('/api/jobs/:id', (c) => {
    const job = queue.getJob(c.req.param('id'));
    if (!job) {
      return c.json({ error: 'Job not found' }, 404);
    }
    return c.json(job);
  });

  // GET /jobs
  app.get('/jobs', (c) => {
    const status = c.req.query('status') as JobStatus | undefined;
    const session_id = c.req.query('session_id');
    const limit = parseInt(c.req.query('limit') ?? '50', 10);
    const offset = parseInt(c.req.query('offset') ?? '0', 10);

    const jobs = queue.listJobs({ status, session_id, limit, offset });
    return c.json(jobs);
  });

  // ============================================================
  // MCP routes (conditional)
  // ============================================================
  if (config.interfaceMode === 'mcp' || config.interfaceMode === 'both') {
    const mcpServer = createMcpServer(config, queue);
    mountMcpRoutes(app, mcpServer);
    log('info', 'MCP server interface mounted');
  }

  // ============================================================
  // Start server
  // ============================================================
  const server = serve({ fetch: app.fetch, port: config.port }, () => {
    log('info', 'Server listening', {
      port: config.port,
      mode: config.interfaceMode,
      sessions: config.sessions.enabled,
    });
  });

  // Graceful shutdown
  const shutdown = () => {
    log('info', 'Shutting down');
    worker.stop();
    queue.close();
    server.close();
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  log('error', 'Fatal startup error', { error: String(err) });
  process.exit(1);
});
