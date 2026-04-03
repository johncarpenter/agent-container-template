import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdir, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { log } from './logger.js';

const execFileAsync = promisify(execFile);

export async function syncProjectFromGCS(gcsPath: string, localPath: string): Promise<void> {
  log('info', 'Syncing project from GCS', { gcsPath, localPath });

  try {
    await execFileAsync('gcloud', ['storage', 'cp', '-r', `${gcsPath}/*`, localPath], {
      timeout: 120_000,
    });
    log('info', 'Project sync complete', { gcsPath, localPath });
  } catch (err) {
    const error = err as Error & { stderr?: string };
    log('error', 'GCS sync failed', { gcsPath, error: error.stderr ?? error.message });
    throw new Error(`Failed to sync project from GCS: ${error.message}`);
  }
}

export async function uploadOutputFiles(
  localDir: string,
  gcsBasePath: string,
  jobId: string,
): Promise<string[]> {
  const files = await collectFiles(localDir);
  if (files.length === 0) return [];

  const urls: string[] = [];

  for (const filePath of files) {
    const relativePath = relative(localDir, filePath);
    const gcsUrl = `${gcsBasePath}/outputs/${jobId}/${relativePath}`;

    try {
      await execFileAsync('gcloud', ['storage', 'cp', filePath, gcsUrl], {
        timeout: 60_000,
      });
      urls.push(gcsUrl);
    } catch (err) {
      log('warn', 'Failed to upload output file', { filePath, gcsUrl, error: String(err) });
    }
  }

  log('info', 'Uploaded output files', { jobId, count: urls.length });
  return urls;
}

async function collectFiles(dir: string): Promise<string[]> {
  const results: string[] = [];

  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...(await collectFiles(fullPath)));
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  } catch {
    // Directory may not exist
  }

  return results;
}

export async function installProjectDeps(projectPath: string): Promise<void> {
  const { existsSync } = await import('node:fs');

  // Install Python deps
  if (existsSync(join(projectPath, 'requirements.txt'))) {
    log('info', 'Installing Python dependencies');
    try {
      await execFileAsync('pip', ['install', '-r', join(projectPath, 'requirements.txt')], {
        timeout: 120_000,
      });
    } catch (err) {
      log('warn', 'Failed to install Python deps', { error: String(err) });
    }
  }

  // Install Node deps
  if (existsSync(join(projectPath, 'package.json'))) {
    log('info', 'Installing Node dependencies');
    try {
      await execFileAsync('npm', ['install'], { cwd: projectPath, timeout: 120_000 });
    } catch (err) {
      log('warn', 'Failed to install Node deps', { error: String(err) });
    }
  }
}

export async function installAdditionalDeps(
  pythonDeps?: string[],
  nodeDeps?: string[],
): Promise<void> {
  if (pythonDeps?.length) {
    log('info', 'Installing additional Python packages', { packages: pythonDeps });
    try {
      await execFileAsync('pip', ['install', ...pythonDeps], { timeout: 120_000 });
    } catch (err) {
      log('warn', 'Failed to install Python packages', { error: String(err) });
    }
  }

  if (nodeDeps?.length) {
    log('info', 'Installing additional Node packages', { packages: nodeDeps });
    try {
      await execFileAsync('npm', ['install', '-g', ...nodeDeps], { timeout: 120_000 });
    } catch (err) {
      log('warn', 'Failed to install Node packages', { error: String(err) });
    }
  }
}
