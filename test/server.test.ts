import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JobQueue } from '../src/queue.js';
import { createAuthMiddleware } from '../src/auth.js';
import type { RuntimeConfig, JobStatus } from '../src/types.js';

function createTestApp(config: RuntimeConfig, queue: JobQueue) {
  const app = new Hono();
  const authMiddleware = createAuthMiddleware(config);

  // Health endpoints (no auth)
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

  app.use('/api/*', authMiddleware);
  app.use('/messages', authMiddleware);
  app.use('/jobs/*', authMiddleware);
  app.use('/jobs', authMiddleware);

  // POST /api/chat (simplified — no agent, just enqueue)
  app.post('/api/chat', async (c) => {
    const body = await c.req.json();
    const { messages, sessionId } = body;

    const lastUserMessage = [...(messages ?? [])].reverse().find(
      (m: { role: string }) => m.role === 'user',
    );
    const prompt = lastUserMessage?.content;

    if (!prompt) {
      return c.json({ error: 'No user message found' }, 400);
    }

    const job = queue.enqueue(prompt, sessionId);
    return c.json({ job_id: job.id, status: 'queued' }, 202);
  });

  // Legacy endpoints
  app.post('/messages', async (c) => {
    const body = await c.req.json();
    const { prompt, session_id, options } = body;
    if (!prompt || typeof prompt !== 'string') {
      return c.json({ error: 'prompt is required and must be a string' }, 400);
    }
    const job = queue.enqueue(prompt, session_id, options);
    return c.json({ job_id: job.id, status: 'queued' }, 202);
  });

  app.get('/jobs/:id', (c) => {
    const job = queue.getJob(c.req.param('id'));
    if (!job) return c.json({ error: 'Job not found' }, 404);
    return c.json(job);
  });

  app.get('/api/jobs/:id', (c) => {
    const job = queue.getJob(c.req.param('id'));
    if (!job) return c.json({ error: 'Job not found' }, 404);
    return c.json(job);
  });

  app.get('/jobs', (c) => {
    const status = c.req.query('status') as JobStatus | undefined;
    const session_id = c.req.query('session_id');
    const limit = parseInt(c.req.query('limit') ?? '50', 10);
    const offset = parseInt(c.req.query('offset') ?? '0', 10);
    const jobs = queue.listJobs({ status, session_id, limit, offset });
    return c.json(jobs);
  });

  return app;
}

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    port: 8080,
    projectGcsPath: null,
    workspacePath: '/workspace',
    interfaceMode: 'both',
    maxConcurrentJobs: 3,
    jobTimeoutSeconds: 300,
    authMode: 'none',
    authBearerToken: null,
    projectName: 'test-agent',
    envRequired: [],
    defaultAllowedTools: ['Read'],
    agentConfig: null,
    sessions: { enabled: true, autoCommit: true, idleTimeout: 3600, maxActive: 10 },
    merge: { strategy: 'agent-assisted', autoPush: true, protectedPaths: [] },
    ...overrides,
  };
}

describe('HTTP API', () => {
  let queue: JobQueue;
  let tempDir: string;
  let app: Hono;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'server-test-'));
    queue = new JobQueue(join(tempDir, 'test.db'));
    app = createTestApp(makeConfig(), queue);
  });

  afterEach(() => {
    queue.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('GET /health', () => {
    it('returns healthy status', async () => {
      const res = await app.request('/health');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('healthy');
      expect(body.project).toBe('test-agent');
    });
  });

  describe('GET /api/health', () => {
    it('returns healthy status at /api path', async () => {
      const res = await app.request('/api/health');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('healthy');
    });
  });

  describe('POST /api/chat', () => {
    it('accepts Vercel AI SDK format messages', async () => {
      const res = await app.request('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: [
            { id: 'msg-1', role: 'user', content: 'Hello agent' },
          ],
        }),
      });
      expect(res.status).toBe(202);
      const body = await res.json();
      expect(body.job_id).toBeTruthy();
    });

    it('accepts sessionId for session continuity', async () => {
      const res = await app.request('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: [{ id: 'msg-1', role: 'user', content: 'test' }],
          sessionId: 'my-session',
        }),
      });
      expect(res.status).toBe(202);
      const body = await res.json();
      const job = queue.getJob(body.job_id)!;
      expect(job.session_id).toBe('my-session');
    });

    it('rejects empty messages', async () => {
      const res = await app.request('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [] }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe('POST /messages (legacy)', () => {
    it('creates a job and returns 202', async () => {
      const res = await app.request('/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Hello agent' }),
      });
      expect(res.status).toBe(202);
      const body = await res.json();
      expect(body.job_id).toBeTruthy();
      expect(body.status).toBe('queued');
    });
  });

  describe('GET /jobs/:id and /api/jobs/:id', () => {
    it('returns a job by ID', async () => {
      const job = queue.enqueue('test prompt');
      const res = await app.request(`/jobs/${job.id}`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.id).toBe(job.id);
    });

    it('returns job at /api path', async () => {
      const job = queue.enqueue('test prompt');
      const res = await app.request(`/api/jobs/${job.id}`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.id).toBe(job.id);
    });

    it('returns 404 for unknown job', async () => {
      const res = await app.request('/jobs/nonexistent');
      expect(res.status).toBe(404);
    });
  });

  describe('auth enforcement', () => {
    it('rejects unauthenticated /api/chat when auth is enabled', async () => {
      const authedApp = createTestApp(
        makeConfig({ authMode: 'bearer', authBearerToken: 'secret' }),
        queue,
      );
      const res = await authedApp.request('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: [{ id: 'msg-1', role: 'user', content: 'test' }],
        }),
      });
      expect(res.status).toBe(401);
    });

    it('allows health check without auth', async () => {
      const authedApp = createTestApp(
        makeConfig({ authMode: 'bearer', authBearerToken: 'secret' }),
        queue,
      );
      const res = await authedApp.request('/health');
      expect(res.status).toBe(200);
    });
  });
});
