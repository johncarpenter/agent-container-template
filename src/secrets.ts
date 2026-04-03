import type { RuntimeConfig } from './types.js';
import { log } from './logger.js';

function envVarToSecretName(envVar: string): string {
  return envVar.toLowerCase().replace(/_/g, '-');
}

export async function resolveSecrets(config: RuntimeConfig): Promise<void> {
  const missing = config.envRequired.filter((key) => !process.env[key]);
  if (missing.length === 0) {
    log('info', 'All required env vars already set');
    return;
  }

  log('info', 'Resolving secrets from Secret Manager', { missing });

  let client: InstanceType<typeof import('@google-cloud/secret-manager').SecretManagerServiceClient>;
  try {
    const { SecretManagerServiceClient } = await import('@google-cloud/secret-manager');
    client = new SecretManagerServiceClient();
  } catch (err) {
    log('warn', 'Failed to initialize Secret Manager client, skipping secret resolution', {
      error: String(err),
    });
    return;
  }

  const serviceName = process.env['K_SERVICE'] ?? 'default';
  const gcpProject = process.env['GOOGLE_CLOUD_PROJECT'] ?? process.env['GCP_PROJECT'];

  if (!gcpProject) {
    log('warn', 'No GCP project configured, skipping secret resolution');
    return;
  }

  for (const envVar of missing) {
    const secretSuffix = envVarToSecretName(envVar);

    // Try per-agent secret first, then shared
    const candidates = [
      `agent-runtime-${serviceName}-${secretSuffix}`,
      `agent-runtime-shared-${secretSuffix}`,
    ];

    let resolved = false;
    for (const secretName of candidates) {
      try {
        const [version] = await client.accessSecretVersion({
          name: `projects/${gcpProject}/secrets/${secretName}/versions/latest`,
        });
        const value = version.payload?.data?.toString();
        if (value) {
          process.env[envVar] = value;
          log('info', 'Resolved secret', { envVar, secretName });
          resolved = true;
          break;
        }
      } catch {
        // Secret not found, try next candidate
      }
    }

    if (!resolved) {
      log('warn', 'Could not resolve secret', { envVar, candidates });
    }
  }
}
