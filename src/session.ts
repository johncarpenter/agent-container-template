import { v4 as uuidv4 } from 'uuid';
import type { RuntimeConfig, SessionInfo, SessionStatus, MergeResult, SessionRow } from './types.js';
import { GitOps } from './git.js';
import { JobQueue } from './queue.js';
import { log } from './logger.js';

export class SessionManager {
  private git: GitOps;
  private queue: JobQueue;
  private config: RuntimeConfig;
  private idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(git: GitOps, queue: JobQueue, config: RuntimeConfig) {
    this.git = git;
    this.queue = queue;
    this.config = config;
  }

  /** Create a new session with git worktree */
  async createSession(sessionId?: string): Promise<SessionInfo> {
    const id = sessionId ?? uuidv4();
    const branch = `session/${id}`;

    // Check max active sessions
    const activeSessions = this.queue.listSessions('active');
    if (activeSessions.length >= this.config.sessions.maxActive) {
      throw new Error(
        `Max active sessions (${this.config.sessions.maxActive}) reached`,
      );
    }

    // Create git worktree
    await this.git.createSessionWorktree(id);

    // Record in DB
    this.queue.createSession(id, branch);

    // Set idle timeout
    this.resetIdleTimer(id);

    log('info', 'Session created', { sessionId: id, branch });
    return this.getSession(id);
  }

  /** Get or create a session (used by /api/chat) */
  async ensureSession(sessionId?: string): Promise<SessionInfo> {
    if (sessionId) {
      const existing = this.queue.getSession(sessionId);
      if (existing && existing.status === 'active') {
        this.resetIdleTimer(sessionId);
        this.queue.touchSession(sessionId);
        return this.getSession(sessionId);
      }
    }
    return this.createSession(sessionId);
  }

  /** Get session info with git metadata */
  async getSession(sessionId: string): Promise<SessionInfo> {
    const row = this.queue.getSession(sessionId);
    if (!row) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const changedFiles = await this.git.getChangedFiles(sessionId);
    const ahead = await this.git.getCommitsAhead(sessionId);
    const behind = await this.git.getCommitsBehind(sessionId);

    return {
      sessionId: row.session_id,
      status: row.status as SessionStatus,
      branch: row.branch,
      createdAt: row.created_at,
      lastActiveAt: row.last_active,
      changedFiles,
      ahead,
      behind,
    };
  }

  /** Close a session and merge back to main */
  async closeSession(sessionId: string): Promise<{
    sessionId: string;
    mergeStatus: 'clean' | 'conflict' | 'pending';
    conflictFiles: string[];
    mergeCommit?: string;
  }> {
    this.clearIdleTimer(sessionId);

    // Auto-commit any uncommitted work
    if (this.config.sessions.autoCommit) {
      await this.git.autoCommit(sessionId, 'agent: final auto-commit on session close');
    }

    this.queue.updateSessionStatus(sessionId, 'merging');

    const mergeResult = await this.git.mergeSession(sessionId);

    if (mergeResult.status === 'clean') {
      // Clean merge — remove worktree
      await this.git.removeSessionWorktree(sessionId);
      this.queue.updateSessionStatus(sessionId, 'merged');

      // Auto-push if configured
      if (this.config.merge.autoPush && this.config.projectGcsPath) {
        await this.git.syncToGCS(this.config.projectGcsPath);
      }

      return {
        sessionId,
        mergeStatus: 'clean',
        conflictFiles: [],
        mergeCommit: mergeResult.mergeCommit,
      };
    }

    // Conflict — handle based on strategy
    return this.handleConflict(sessionId, mergeResult);
  }

  /** Force-delete a session, discarding work */
  async deleteSession(sessionId: string): Promise<void> {
    this.clearIdleTimer(sessionId);
    await this.git.removeSessionWorktree(sessionId);
    this.queue.updateSessionStatus(sessionId, 'closed');
    log('info', 'Session force-deleted', { sessionId });
  }

  /** Rebase session on top of current main */
  async syncSession(sessionId: string): Promise<{ status: string; behind: number }> {
    return this.git.rebaseSession(sessionId);
  }

  /** Get the filesystem path for a session's working directory */
  getSessionCwd(sessionId: string): string {
    return this.git.getSessionPath(sessionId);
  }

  /** Get the project working directory (main or session-based) */
  getProjectCwd(sessionId?: string): string {
    if (!this.config.sessions.enabled || !sessionId) {
      return this.git.getMainPath();
    }
    return this.git.getSessionPath(sessionId);
  }

  private async handleConflict(
    sessionId: string,
    mergeResult: MergeResult,
  ): Promise<{
    sessionId: string;
    mergeStatus: 'clean' | 'conflict' | 'pending';
    conflictFiles: string[];
    mergeCommit?: string;
  }> {
    const strategy = this.config.merge.strategy;

    if (strategy === 'last-write-wins') {
      // Force the session's version
      // Re-attempt merge with -X theirs
      log('info', 'Resolving conflict with last-write-wins', { sessionId });
      // For now mark as conflict — full implementation would retry with theirs strategy
      this.queue.updateSessionStatus(sessionId, 'conflict');
      return {
        sessionId,
        mergeStatus: 'conflict',
        conflictFiles: mergeResult.conflictFiles ?? [],
      };
    }

    if (strategy === 'queue-for-review') {
      this.queue.updateSessionStatus(sessionId, 'conflict');
      return {
        sessionId,
        mergeStatus: 'conflict',
        conflictFiles: mergeResult.conflictFiles ?? [],
      };
    }

    // agent-assisted — stretch goal, for now queue-for-review
    this.queue.updateSessionStatus(sessionId, 'conflict');
    return {
      sessionId,
      mergeStatus: 'conflict',
      conflictFiles: mergeResult.conflictFiles ?? [],
    };
  }

  private resetIdleTimer(sessionId: string): void {
    this.clearIdleTimer(sessionId);
    const timeout = this.config.sessions.idleTimeout * 1000;
    if (timeout > 0) {
      const timer = setTimeout(() => {
        log('info', 'Session idle timeout', { sessionId });
        this.closeSession(sessionId).catch((err) => {
          log('error', 'Failed to auto-close idle session', {
            sessionId,
            error: String(err),
          });
        });
      }, timeout);
      // Don't block process exit
      timer.unref();
      this.idleTimers.set(sessionId, timer);
    }
  }

  private clearIdleTimer(sessionId: string): void {
    const timer = this.idleTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.idleTimers.delete(sessionId);
    }
  }
}
