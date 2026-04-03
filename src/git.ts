import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { log } from './logger.js';
import type { MergeResult } from './types.js';

const exec = promisify(execFile);

const GIT_TIMEOUT = 30_000;

export class GitOps {
  private repoPath: string;
  private mainPath: string;
  private sessionsPath: string;
  private agentName: string;

  constructor(workspacePath: string, agentName: string) {
    this.repoPath = join(workspacePath, 'repo');
    this.mainPath = join(workspacePath, 'main');
    this.sessionsPath = join(workspacePath, 'sessions');
    this.agentName = agentName;
  }

  /** Initialize or clone the repo, set up main worktree */
  async initRepo(sourcePath: string): Promise<void> {
    if (
      existsSync(join(this.repoPath, '.git')) ||
      existsSync(join(this.repoPath, 'HEAD')) // bare repo marker
    ) {
      log('info', 'Git repo already initialized');
      return;
    }

    // Check if source is already a git repo
    const isGitRepo = existsSync(join(sourcePath, '.git'));

    if (isGitRepo) {
      // Clone it as a bare repo so no branch is checked out in repoPath
      await this.git(['clone', '--bare', sourcePath, this.repoPath], process.cwd());
    } else {
      // Create a temporary working repo, commit, then convert to bare
      const tmpRepo = `${this.repoPath}.tmp`;
      const { mkdir } = await import('node:fs/promises');
      await mkdir(tmpRepo, { recursive: true });
      await this.git(['init', tmpRepo], process.cwd());
      await this.git(['config', 'user.name', 'agent-runtime'], tmpRepo);
      await this.git(
        ['config', 'user.email', `agent@${this.agentName}.agents.discontinuity.ai`],
        tmpRepo,
      );
      // Copy source files
      await exec('cp', ['-r', `${sourcePath}/.`, tmpRepo], { timeout: GIT_TIMEOUT });
      await this.git(['add', '-A'], tmpRepo);
      await this.git(['commit', '-m', 'initial', '--allow-empty'], tmpRepo);
      // Clone as bare
      await this.git(['clone', '--bare', tmpRepo, this.repoPath], process.cwd());
      // Clean up temp repo
      const { rm } = await import('node:fs/promises');
      await rm(tmpRepo, { recursive: true, force: true });
    }

    // Configure git
    await this.git(['config', 'user.name', 'agent-runtime'], this.repoPath);
    await this.git(
      ['config', 'user.email', `agent@${this.agentName}.agents.discontinuity.ai`],
      this.repoPath,
    );
    await this.git(['config', 'merge.conflictStyle', 'diff3'], this.repoPath);

    log('info', 'Git repo initialized', { repoPath: this.repoPath });
  }

  /** Create the main working copy worktree */
  async ensureMainWorktree(): Promise<void> {
    // Check if main worktree already exists (has .git file linking to parent repo)
    if (existsSync(join(this.mainPath, '.git'))) {
      log('info', 'Main worktree already exists');
      return;
    }
    // Remove empty dir if it exists (e.g., from mkdir -p)
    const { rmSync } = await import('node:fs');
    try {
      rmSync(this.mainPath, { recursive: true, force: true });
    } catch { /* ok */ }

    // Get the default branch name
    const defaultBranch = await this.getDefaultBranch();
    await this.git(['worktree', 'add', this.mainPath, defaultBranch], this.repoPath);
    // Configure git in the worktree too
    await this.git(['config', 'user.name', 'agent-runtime'], this.mainPath);
    await this.git(
      ['config', 'user.email', `agent@${this.agentName}.agents.discontinuity.ai`],
      this.mainPath,
    );
    log('info', 'Main worktree created', { mainPath: this.mainPath });
  }

  /** Create a session worktree branching from main */
  async createSessionWorktree(sessionId: string): Promise<string> {
    const worktreePath = join(this.sessionsPath, sessionId);
    const branchName = `session/${sessionId}`;

    if (existsSync(join(worktreePath, '.git'))) {
      log('info', 'Session worktree already exists', { sessionId });
      return worktreePath;
    }
    // Remove empty dir if it exists
    const { rmSync: rm } = await import('node:fs');
    try { rm(worktreePath, { recursive: true, force: true }); } catch { /* ok */ }

    const defaultBranch = await this.getDefaultBranch();
    await this.git(
      ['worktree', 'add', worktreePath, '-b', branchName, defaultBranch],
      this.repoPath,
    );

    // Configure git in the worktree
    await this.git(['config', 'user.name', 'agent-runtime'], worktreePath);
    await this.git(
      ['config', 'user.email', `agent@${this.agentName}.agents.discontinuity.ai`],
      worktreePath,
    );

    log('info', 'Session worktree created', { sessionId, branch: branchName, path: worktreePath });
    return worktreePath;
  }

  /** Remove a session worktree and its branch */
  async removeSessionWorktree(sessionId: string): Promise<void> {
    const worktreePath = join(this.sessionsPath, sessionId);
    const branchName = `session/${sessionId}`;

    try {
      await this.git(['worktree', 'remove', worktreePath, '--force'], this.repoPath);
    } catch {
      log('warn', 'Failed to remove worktree (may not exist)', { sessionId });
    }

    try {
      await this.git(['branch', '-D', branchName], this.repoPath);
    } catch {
      log('warn', 'Failed to delete branch (may not exist)', { branchName });
    }

    log('info', 'Session worktree removed', { sessionId });
  }

  /** Auto-commit all changes in a session worktree */
  async autoCommit(sessionId: string, message: string): Promise<string | null> {
    const worktreePath = join(this.sessionsPath, sessionId);

    // Check for changes
    const { stdout: status } = await this.git(['status', '--porcelain'], worktreePath);
    if (!status.trim()) return null;

    await this.git(['add', '-A'], worktreePath);
    await this.git(['commit', '-m', message, '--allow-empty'], worktreePath);

    const { stdout: sha } = await this.git(['rev-parse', 'HEAD'], worktreePath);
    log('debug', 'Auto-committed', { sessionId, sha: sha.trim(), message });
    return sha.trim();
  }

  /** Merge a session branch back into main */
  async mergeSession(sessionId: string): Promise<MergeResult> {
    const branchName = `session/${sessionId}`;

    try {
      // Merge session branch into main
      const { stdout } = await this.git(
        ['merge', branchName, '--no-ff', '-m', `merge session ${sessionId}`],
        this.mainPath,
      );

      // Get the merge commit sha
      const { stdout: sha } = await this.git(['rev-parse', 'HEAD'], this.mainPath);

      log('info', 'Session merged cleanly', { sessionId, mergeCommit: sha.trim() });
      return { status: 'clean', mergeCommit: sha.trim() };
    } catch (err) {
      // Check if it's a merge conflict
      const { stdout: status } = await this.git(['status', '--porcelain'], this.mainPath);
      const conflictFiles = status
        .split('\n')
        .filter((line) => line.startsWith('UU') || line.startsWith('AA') || line.startsWith('DD'))
        .map((line) => line.slice(3).trim());

      if (conflictFiles.length > 0) {
        log('warn', 'Merge conflict', { sessionId, conflictFiles });
        // Abort the failed merge
        await this.git(['merge', '--abort'], this.mainPath).catch(() => {});
        return { status: 'conflict', conflictFiles };
      }

      throw err;
    }
  }

  /** Rebase session branch on top of main */
  async rebaseSession(sessionId: string): Promise<{ status: string; behind: number }> {
    const worktreePath = join(this.sessionsPath, sessionId);
    const defaultBranch = await this.getDefaultBranch();

    await this.git(['rebase', defaultBranch], worktreePath);
    const behind = await this.getCommitsBehind(sessionId);

    log('info', 'Session rebased', { sessionId, behind });
    return { status: 'rebased', behind };
  }

  /** Get list of changed files in a session relative to main */
  async getChangedFiles(sessionId: string): Promise<string[]> {
    const branchName = `session/${sessionId}`;
    const defaultBranch = await this.getDefaultBranch();

    try {
      const { stdout } = await this.git(
        ['diff', '--name-only', `${defaultBranch}...${branchName}`],
        this.repoPath,
      );
      return stdout
        .trim()
        .split('\n')
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /** Get number of commits ahead of main */
  async getCommitsAhead(sessionId: string): Promise<number> {
    const branchName = `session/${sessionId}`;
    const defaultBranch = await this.getDefaultBranch();
    try {
      const { stdout } = await this.git(
        ['rev-list', '--count', `${defaultBranch}..${branchName}`],
        this.repoPath,
      );
      return parseInt(stdout.trim(), 10) || 0;
    } catch {
      return 0;
    }
  }

  /** Get number of commits behind main */
  async getCommitsBehind(sessionId: string): Promise<number> {
    const branchName = `session/${sessionId}`;
    const defaultBranch = await this.getDefaultBranch();
    try {
      const { stdout } = await this.git(
        ['rev-list', '--count', `${branchName}..${defaultBranch}`],
        this.repoPath,
      );
      return parseInt(stdout.trim(), 10) || 0;
    } catch {
      return 0;
    }
  }

  /** Get the conflict diff for agent-assisted resolution */
  async getConflictDiff(sessionId: string): Promise<string> {
    const branchName = `session/${sessionId}`;
    const defaultBranch = await this.getDefaultBranch();
    const { stdout } = await this.git(
      ['diff', `${defaultBranch}...${branchName}`],
      this.repoPath,
    );
    return stdout;
  }

  /** Push main to origin (if remote exists) */
  async pushMain(): Promise<void> {
    try {
      const { stdout } = await this.git(['remote'], this.mainPath);
      if (stdout.trim()) {
        const defaultBranch = await this.getDefaultBranch();
        await this.git(['push', 'origin', defaultBranch], this.mainPath);
        log('info', 'Pushed main to origin');
      }
    } catch (err) {
      log('warn', 'Failed to push main', { error: String(err) });
    }
  }

  /** Sync main back to GCS */
  async syncToGCS(gcsPath: string): Promise<void> {
    const { execFile: execFileCb } = await import('node:child_process');
    const { promisify: p } = await import('node:util');
    const execF = p(execFileCb);
    try {
      await execF('gcloud', ['storage', 'cp', '-r', `${this.mainPath}/*`, `${gcsPath}/`], {
        timeout: 120_000,
      });
      log('info', 'Synced main to GCS', { gcsPath });
    } catch (err) {
      log('warn', 'Failed to sync to GCS', { error: String(err) });
    }
  }

  /** Get the session worktree path */
  getSessionPath(sessionId: string): string {
    return join(this.sessionsPath, sessionId);
  }

  /** Get the main worktree path */
  getMainPath(): string {
    return this.mainPath;
  }

  private async getDefaultBranch(): Promise<string> {
    try {
      const { stdout } = await this.git(
        ['symbolic-ref', '--short', 'HEAD'],
        this.repoPath,
      );
      return stdout.trim() || 'main';
    } catch {
      // Check if main or master exists
      try {
        await this.git(['rev-parse', '--verify', 'main'], this.repoPath);
        return 'main';
      } catch {
        try {
          await this.git(['rev-parse', '--verify', 'master'], this.repoPath);
          return 'master';
        } catch {
          return 'main';
        }
      }
    }
  }

  private async git(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
    return exec('git', args, { cwd, timeout: GIT_TIMEOUT });
  }
}
