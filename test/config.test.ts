import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig, loadAgentConfig } from '../src/config.js';

describe('loadAgentConfig', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'config-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('returns null when agent.yaml does not exist', () => {
    expect(loadAgentConfig(tempDir)).toBeNull();
  });

  it('parses a valid agent.yaml with session and merge config', () => {
    writeFileSync(
      join(tempDir, 'agent.yaml'),
      `
runtime:
  python_deps:
    - "some-package>=1.0"
  node_deps:
    - "@some-org/mcp-server"
  env_required:
    - ANTHROPIC_API_KEY
    - GITHUB_TOKEN

interface:
  mode: rest
  auth: bearer

agent:
  allowed_tools:
    - Read
    - Bash
  timeout: 600
  max_concurrency: 5

sessions:
  enabled: true
  auto_commit: true
  idle_timeout: 1800
  max_active: 20

merge:
  strategy: last-write-wins
  auto_push: false
  protected_paths:
    - ".claude/"
    - "agent.yaml"
`,
    );

    const config = loadAgentConfig(tempDir);
    expect(config).not.toBeNull();
    expect(config!.runtime!.env_required).toEqual(['ANTHROPIC_API_KEY', 'GITHUB_TOKEN']);
    expect(config!.agent!.timeout).toBe(600);
    expect(config!.sessions!.enabled).toBe(true);
    expect(config!.sessions!.auto_commit).toBe(true);
    expect(config!.sessions!.idle_timeout).toBe(1800);
    expect(config!.sessions!.max_active).toBe(20);
    expect(config!.merge!.strategy).toBe('last-write-wins');
    expect(config!.merge!.auto_push).toBe(false);
    expect(config!.merge!.protected_paths).toEqual(['.claude/', 'agent.yaml']);
  });

  it('handles invalid YAML gracefully', () => {
    writeFileSync(join(tempDir, 'agent.yaml'), '{{invalid yaml');
    expect(loadAgentConfig(tempDir)).toBeNull();
  });
});

describe('loadConfig', () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    delete process.env['PROJECT_GCS_PATH'];
    delete process.env['WORKSPACE_PATH'];
    delete process.env['PORT'];
    delete process.env['INTERFACE_MODE'];
    delete process.env['MAX_CONCURRENT_JOBS'];
    delete process.env['JOB_TIMEOUT_SECONDS'];
    delete process.env['AUTH_MODE'];
    delete process.env['AUTH_BEARER_TOKEN'];
  });

  afterEach(() => {
    process.env = { ...origEnv };
  });

  it('applies defaults including session and merge config', () => {
    const config = loadConfig();
    expect(config.port).toBe(8080);
    expect(config.projectGcsPath).toBeNull();
    expect(config.interfaceMode).toBe('both');
    expect(config.maxConcurrentJobs).toBe(3);
    expect(config.jobTimeoutSeconds).toBe(300);
    expect(config.authMode).toBe('none');
    expect(config.projectName).toBe('local');
    // Session defaults
    expect(config.sessions.enabled).toBe(true);
    expect(config.sessions.autoCommit).toBe(true);
    expect(config.sessions.idleTimeout).toBe(3600);
    expect(config.sessions.maxActive).toBe(10);
    // Merge defaults
    expect(config.merge.strategy).toBe('agent-assisted');
    expect(config.merge.autoPush).toBe(true);
    expect(config.merge.protectedPaths).toEqual([]);
  });

  it('reads env vars', () => {
    process.env['PORT'] = '3000';
    process.env['PROJECT_GCS_PATH'] = 'gs://my-bucket/my-agent';
    process.env['AUTH_MODE'] = 'bearer';
    process.env['AUTH_BEARER_TOKEN'] = 'secret123';
    process.env['MAX_CONCURRENT_JOBS'] = '5';

    const config = loadConfig();
    expect(config.port).toBe(3000);
    expect(config.projectGcsPath).toBe('gs://my-bucket/my-agent');
    expect(config.authMode).toBe('bearer');
    expect(config.authBearerToken).toBe('secret123');
    expect(config.maxConcurrentJobs).toBe(5);
    expect(config.projectName).toBe('my-agent');
  });
});
