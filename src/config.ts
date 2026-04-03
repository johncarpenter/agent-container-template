import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { AgentConfig, RuntimeConfig } from './types.js';
import { log } from './logger.js';

const DEFAULT_ALLOWED_TOOLS = ['Read', 'Edit', 'Bash', 'Glob', 'Grep'];

export function loadAgentConfig(projectPath: string): AgentConfig | null {
  const configPath = join(projectPath, 'agent.yaml');
  if (!existsSync(configPath)) {
    return null;
  }

  try {
    const raw = readFileSync(configPath, 'utf-8');
    const config = parseYaml(raw) as AgentConfig;
    log('info', 'Loaded agent.yaml', { path: configPath });
    return config;
  } catch (err) {
    log('warn', 'Failed to parse agent.yaml', { path: configPath, error: String(err) });
    return null;
  }
}

export function loadConfig(): RuntimeConfig {
  const workspacePath = process.env['WORKSPACE_PATH'] ?? '/workspace';

  // In session-enabled mode, agent.yaml is in /workspace/main/ or /workspace/repo/
  // In legacy mode, it's in /workspace/project/
  const mainPath = join(workspacePath, 'main');
  const projectPath = join(workspacePath, 'project');
  const repoPath = join(workspacePath, 'repo');

  // Try to load agent config from multiple locations
  let agentConfig: AgentConfig | null = null;
  for (const path of [mainPath, projectPath, repoPath]) {
    if (existsSync(path)) {
      agentConfig = loadAgentConfig(path);
      if (agentConfig) break;
    }
  }

  const projectGcsPath = process.env['PROJECT_GCS_PATH'] ?? null;
  const projectName = projectGcsPath
    ? projectGcsPath.split('/').filter(Boolean).pop() ?? 'unknown'
    : 'local';

  const config: RuntimeConfig = {
    port: parseInt(process.env['PORT'] ?? '8080', 10),
    projectGcsPath,
    workspacePath,
    interfaceMode:
      (process.env['INTERFACE_MODE'] as RuntimeConfig['interfaceMode']) ??
      agentConfig?.interface?.mode ??
      'both',
    maxConcurrentJobs:
      parseInt(process.env['MAX_CONCURRENT_JOBS'] ?? '', 10) ||
      (agentConfig?.agent?.max_concurrency ?? 3),
    jobTimeoutSeconds:
      parseInt(process.env['JOB_TIMEOUT_SECONDS'] ?? '', 10) ||
      (agentConfig?.agent?.timeout ?? 300),
    authMode:
      (process.env['AUTH_MODE'] as RuntimeConfig['authMode']) ??
      agentConfig?.interface?.auth ??
      'none',
    authBearerToken: process.env['AUTH_BEARER_TOKEN'] ?? null,
    projectName,
    envRequired: agentConfig?.runtime?.env_required ?? [],
    defaultAllowedTools: agentConfig?.agent?.allowed_tools ?? DEFAULT_ALLOWED_TOOLS,
    agentConfig,
    sessions: {
      enabled: agentConfig?.sessions?.enabled ?? true,
      autoCommit: agentConfig?.sessions?.auto_commit ?? true,
      idleTimeout: agentConfig?.sessions?.idle_timeout ?? 3600,
      maxActive: agentConfig?.sessions?.max_active ?? 10,
    },
    merge: {
      strategy: agentConfig?.merge?.strategy ?? 'agent-assisted',
      autoPush: agentConfig?.merge?.auto_push ?? true,
      protectedPaths: agentConfig?.merge?.protected_paths ?? [],
    },
  };

  log('info', 'Configuration loaded', {
    projectName: config.projectName,
    interfaceMode: config.interfaceMode,
    authMode: config.authMode,
    maxConcurrentJobs: config.maxConcurrentJobs,
    sessionsEnabled: config.sessions.enabled,
    mergeStrategy: config.merge.strategy,
  });

  return config;
}
