import Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import type { Job, JobOptions, JobRow, JobStatus, SessionRow } from './types.js';
import { log } from './logger.js';

export class JobQueue {
  private db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.init();
  }

  private init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        prompt TEXT NOT NULL,
        options TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        result TEXT,
        error TEXT,
        tool_calls TEXT,
        output_files TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        started_at TEXT,
        completed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
      CREATE INDEX IF NOT EXISTS idx_jobs_session ON jobs(session_id);

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        sdk_session_id TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        branch TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_active TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
    `);
    log('info', 'Job queue database initialized');
  }

  // --- Job operations ---

  enqueue(prompt: string, sessionId?: string, options?: JobOptions): Job {
    const id = uuidv4();
    const optionsJson = options ? JSON.stringify(options) : null;

    this.db
      .prepare(
        `INSERT INTO jobs (id, session_id, prompt, options, status)
         VALUES (?, ?, ?, ?, 'queued')`,
      )
      .run(id, sessionId ?? null, prompt, optionsJson);

    log('info', 'Job enqueued', { jobId: id, sessionId });
    return this.getJob(id)!;
  }

  dequeueNext(limit: number): Job[] {
    const rows = this.db
      .prepare(
        `UPDATE jobs SET status = 'running', started_at = datetime('now')
         WHERE id IN (
           SELECT id FROM jobs WHERE status = 'queued' ORDER BY created_at LIMIT ?
         )
         RETURNING *`,
      )
      .all(limit) as JobRow[];

    return rows.map(rowToJob);
  }

  updateJob(
    id: string,
    updates: Partial<Pick<Job, 'status' | 'result' | 'error' | 'tool_calls' | 'output_files'>>,
  ): void {
    const sets: string[] = [];
    const values: unknown[] = [];

    if (updates.status !== undefined) {
      sets.push('status = ?');
      values.push(updates.status);
      if (updates.status === 'completed' || updates.status === 'failed') {
        sets.push("completed_at = datetime('now')");
      }
      if (updates.status === 'running') {
        sets.push("started_at = datetime('now')");
      }
    }
    if (updates.result !== undefined) {
      sets.push('result = ?');
      values.push(updates.result);
    }
    if (updates.error !== undefined) {
      sets.push('error = ?');
      values.push(updates.error);
    }
    if (updates.tool_calls !== undefined) {
      sets.push('tool_calls = ?');
      values.push(JSON.stringify(updates.tool_calls));
    }
    if (updates.output_files !== undefined) {
      sets.push('output_files = ?');
      values.push(JSON.stringify(updates.output_files));
    }

    if (sets.length === 0) return;

    values.push(id);
    this.db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  getJob(id: string): Job | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  listJobs(filters?: {
    status?: JobStatus;
    session_id?: string;
    limit?: number;
    offset?: number;
  }): Job[] {
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (filters?.status) {
      conditions.push('status = ?');
      values.push(filters.status);
    }
    if (filters?.session_id) {
      conditions.push('session_id = ?');
      values.push(filters.session_id);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = filters?.limit ?? 50;
    const offset = filters?.offset ?? 0;

    const rows = this.db
      .prepare(`SELECT * FROM jobs ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .all(...values, limit, offset) as JobRow[];

    return rows.map(rowToJob);
  }

  getRunningCount(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) as count FROM jobs WHERE status = 'running'")
      .get() as { count: number };
    return row.count;
  }

  // --- Session operations ---

  createSession(sessionId: string, branch: string): void {
    this.db
      .prepare(
        `INSERT INTO sessions (session_id, branch, status) VALUES (?, ?, 'active')
         ON CONFLICT(session_id) DO UPDATE SET status = 'active', last_active = datetime('now')`,
      )
      .run(sessionId, branch);
  }

  getSession(sessionId: string): SessionRow | null {
    return (
      (this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId) as
        | SessionRow
        | undefined) ?? null
    );
  }

  listSessions(status?: string): SessionRow[] {
    if (status) {
      return this.db
        .prepare('SELECT * FROM sessions WHERE status = ? ORDER BY last_active DESC')
        .all(status) as SessionRow[];
    }
    return this.db
      .prepare('SELECT * FROM sessions ORDER BY last_active DESC')
      .all() as SessionRow[];
  }

  updateSessionStatus(sessionId: string, status: string): void {
    this.db
      .prepare("UPDATE sessions SET status = ?, last_active = datetime('now') WHERE session_id = ?")
      .run(status, sessionId);
  }

  touchSession(sessionId: string): void {
    this.db
      .prepare("UPDATE sessions SET last_active = datetime('now') WHERE session_id = ?")
      .run(sessionId);
  }

  getSdkSessionId(sessionId: string): string | null {
    const row = this.db
      .prepare('SELECT sdk_session_id FROM sessions WHERE session_id = ?')
      .get(sessionId) as { sdk_session_id: string | null } | undefined;
    return row?.sdk_session_id ?? null;
  }

  updateSessionMapping(sessionId: string, sdkSessionId: string): void {
    this.db
      .prepare(
        `UPDATE sessions SET sdk_session_id = ?, last_active = datetime('now')
         WHERE session_id = ?`,
      )
      .run(sdkSessionId, sessionId);
  }

  close(): void {
    this.db.close();
  }
}

function rowToJob(row: JobRow): Job {
  return {
    id: row.id,
    session_id: row.session_id,
    prompt: row.prompt,
    options: row.options ? JSON.parse(row.options) : null,
    status: row.status as JobStatus,
    result: row.result,
    error: row.error,
    tool_calls: row.tool_calls ? JSON.parse(row.tool_calls) : null,
    output_files: row.output_files ? JSON.parse(row.output_files) : null,
    created_at: row.created_at,
    started_at: row.started_at,
    completed_at: row.completed_at,
  };
}
