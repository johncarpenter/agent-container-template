import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JobQueue } from '../src/queue.js';

describe('JobQueue', () => {
  let queue: JobQueue;
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'queue-test-'));
    queue = new JobQueue(join(tempDir, 'test.db'));
  });

  afterEach(() => {
    queue.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('enqueue', () => {
    it('creates a job with queued status', () => {
      const job = queue.enqueue('test prompt');
      expect(job.id).toBeTruthy();
      expect(job.prompt).toBe('test prompt');
      expect(job.status).toBe('queued');
      expect(job.session_id).toBeNull();
      expect(job.result).toBeNull();
    });

    it('stores session_id when provided', () => {
      const job = queue.enqueue('test', 'session-1');
      expect(job.session_id).toBe('session-1');
    });

    it('stores options as JSON', () => {
      const job = queue.enqueue('test', undefined, {
        allowed_tools: ['Read', 'Bash'],
        timeout_seconds: 60,
      });
      expect(job.options).toEqual({
        allowed_tools: ['Read', 'Bash'],
        timeout_seconds: 60,
      });
    });
  });

  describe('dequeueNext', () => {
    it('dequeues up to the limit', () => {
      queue.enqueue('prompt 1');
      queue.enqueue('prompt 2');
      queue.enqueue('prompt 3');

      const jobs = queue.dequeueNext(2);
      expect(jobs).toHaveLength(2);
      expect(jobs[0]!.status).toBe('running');
      expect(jobs[1]!.status).toBe('running');

      const remaining = queue.dequeueNext(10);
      expect(remaining).toHaveLength(1);
    });

    it('returns empty when no queued jobs', () => {
      const jobs = queue.dequeueNext(5);
      expect(jobs).toHaveLength(0);
    });

    it('does not dequeue already running jobs', () => {
      queue.enqueue('prompt 1');
      queue.dequeueNext(1);
      const jobs = queue.dequeueNext(1);
      expect(jobs).toHaveLength(0);
    });
  });

  describe('updateJob', () => {
    it('updates status to completed', () => {
      const job = queue.enqueue('test');
      queue.updateJob(job.id, { status: 'completed', result: 'done' });

      const updated = queue.getJob(job.id)!;
      expect(updated.status).toBe('completed');
      expect(updated.result).toBe('done');
      expect(updated.completed_at).toBeTruthy();
    });

    it('updates status to failed with error', () => {
      const job = queue.enqueue('test');
      queue.updateJob(job.id, { status: 'failed', error: 'timeout' });

      const updated = queue.getJob(job.id)!;
      expect(updated.status).toBe('failed');
      expect(updated.error).toBe('timeout');
    });

    it('stores tool_calls and output_files as JSON', () => {
      const job = queue.enqueue('test');
      queue.updateJob(job.id, {
        tool_calls: [{ tool_name: 'Read', tool_input: { path: '/foo' } }],
        output_files: ['gs://bucket/out.txt'],
      });

      const updated = queue.getJob(job.id)!;
      expect(updated.tool_calls).toEqual([{ tool_name: 'Read', tool_input: { path: '/foo' } }]);
      expect(updated.output_files).toEqual(['gs://bucket/out.txt']);
    });
  });

  describe('getJob', () => {
    it('returns null for non-existent job', () => {
      expect(queue.getJob('nonexistent')).toBeNull();
    });
  });

  describe('listJobs', () => {
    it('returns all jobs', () => {
      queue.enqueue('first');
      queue.enqueue('second');
      queue.enqueue('third');

      const jobs = queue.listJobs();
      expect(jobs).toHaveLength(3);
      const prompts = jobs.map((j) => j.prompt).sort();
      expect(prompts).toEqual(['first', 'second', 'third']);
    });

    it('filters by status', () => {
      queue.enqueue('queued1');
      const job = queue.enqueue('queued2');
      queue.updateJob(job.id, { status: 'completed', result: 'ok' });

      const completed = queue.listJobs({ status: 'completed' });
      expect(completed).toHaveLength(1);
      expect(completed[0]!.prompt).toBe('queued2');
    });

    it('filters by session_id', () => {
      queue.enqueue('prompt1', 'session-a');
      queue.enqueue('prompt2', 'session-b');
      queue.enqueue('prompt3', 'session-a');

      const jobs = queue.listJobs({ session_id: 'session-a' });
      expect(jobs).toHaveLength(2);
    });

    it('supports limit and offset', () => {
      for (let i = 0; i < 10; i++) {
        queue.enqueue(`prompt ${i}`);
      }

      const page = queue.listJobs({ limit: 3, offset: 2 });
      expect(page).toHaveLength(3);
    });
  });

  describe('session operations', () => {
    it('creates and retrieves a session', () => {
      queue.createSession('sess-1', 'session/sess-1');
      const session = queue.getSession('sess-1');
      expect(session).not.toBeNull();
      expect(session!.session_id).toBe('sess-1');
      expect(session!.branch).toBe('session/sess-1');
      expect(session!.status).toBe('active');
    });

    it('returns null for unknown session', () => {
      expect(queue.getSession('unknown')).toBeNull();
    });

    it('lists sessions by status', () => {
      queue.createSession('s1', 'session/s1');
      queue.createSession('s2', 'session/s2');
      queue.updateSessionStatus('s2', 'merged');

      const active = queue.listSessions('active');
      expect(active).toHaveLength(1);
      expect(active[0]!.session_id).toBe('s1');
    });

    it('updates session status', () => {
      queue.createSession('s1', 'session/s1');
      queue.updateSessionStatus('s1', 'merging');

      const session = queue.getSession('s1');
      expect(session!.status).toBe('merging');
    });

    it('stores and retrieves SDK session ID', () => {
      queue.createSession('s1', 'session/s1');
      expect(queue.getSdkSessionId('s1')).toBeNull();

      queue.updateSessionMapping('s1', 'sdk-123');
      expect(queue.getSdkSessionId('s1')).toBe('sdk-123');
    });

    it('touches session to update last_active', () => {
      queue.createSession('s1', 'session/s1');
      queue.touchSession('s1');
      const session = queue.getSession('s1');
      expect(session!.last_active).toBeTruthy();
    });
  });

  describe('getRunningCount', () => {
    it('counts running jobs', () => {
      queue.enqueue('p1');
      queue.enqueue('p2');
      queue.enqueue('p3');

      expect(queue.getRunningCount()).toBe(0);

      queue.dequeueNext(2);
      expect(queue.getRunningCount()).toBe(2);
    });
  });
});
