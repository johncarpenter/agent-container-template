import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { createAuthMiddleware } from '../src/auth.js';
import type { RuntimeConfig } from '../src/types.js';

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
    projectName: 'test',
    envRequired: [],
    defaultAllowedTools: ['Read'],
    agentConfig: null,
    ...overrides,
  };
}

describe('auth middleware', () => {
  it('passes through in none mode', async () => {
    const app = new Hono();
    app.use('*', createAuthMiddleware(makeConfig({ authMode: 'none' })));
    app.get('/test', (c) => c.text('ok'));

    const res = await app.request('/test');
    expect(res.status).toBe(200);
  });

  it('rejects missing token in bearer mode', async () => {
    const app = new Hono();
    app.use(
      '*',
      createAuthMiddleware(makeConfig({ authMode: 'bearer', authBearerToken: 'secret' })),
    );
    app.get('/test', (c) => c.text('ok'));

    const res = await app.request('/test');
    expect(res.status).toBe(401);
  });

  it('rejects wrong token in bearer mode', async () => {
    const app = new Hono();
    app.use(
      '*',
      createAuthMiddleware(makeConfig({ authMode: 'bearer', authBearerToken: 'secret' })),
    );
    app.get('/test', (c) => c.text('ok'));

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer wrong' },
    });
    expect(res.status).toBe(401);
  });

  it('accepts valid token in bearer mode', async () => {
    const app = new Hono();
    app.use(
      '*',
      createAuthMiddleware(makeConfig({ authMode: 'bearer', authBearerToken: 'my-secret' })),
    );
    app.get('/test', (c) => c.text('ok'));

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer my-secret' },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('rejects missing IAP JWT in gcp-iap mode', async () => {
    const app = new Hono();
    app.use('*', createAuthMiddleware(makeConfig({ authMode: 'gcp-iap' })));
    app.get('/test', (c) => c.text('ok'));

    const res = await app.request('/test');
    expect(res.status).toBe(401);
  });

  it('accepts request with IAP JWT header in gcp-iap mode', async () => {
    const app = new Hono();
    app.use('*', createAuthMiddleware(makeConfig({ authMode: 'gcp-iap' })));
    app.get('/test', (c) => c.text('ok'));

    const res = await app.request('/test', {
      headers: { 'x-goog-iap-jwt-assertion': 'some-jwt-value' },
    });
    expect(res.status).toBe(200);
  });
});
