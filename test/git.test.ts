import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { GitOps } from '../src/git.js';

describe('GitOps', () => {
  let tempDir: string;
  let git: GitOps;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'git-test-'));
    mkdirSync(join(tempDir, 'repo'), { recursive: true });
    mkdirSync(join(tempDir, 'main'), { recursive: true });
    mkdirSync(join(tempDir, 'sessions'), { recursive: true });
    git = new GitOps(tempDir, 'test-agent');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function createSourceDir(): string {
    const src = join(tempDir, 'source');
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'README.md'), '# Test Project');
    writeFileSync(join(src, 'CLAUDE.md'), 'You are a test agent');
    return src;
  }

  describe('initRepo', () => {
    it('initializes a git repo from a source directory', async () => {
      const src = createSourceDir();
      await git.initRepo(src);

      // Verify it's a git repo
      const result = execFileSync('git', ['log', '--oneline', '-1'], {
        cwd: join(tempDir, 'repo'),
        encoding: 'utf-8',
      });
      expect(result).toContain('initial');
    });
  });

  describe('worktrees', () => {
    it('creates and removes session worktrees', async () => {
      const src = createSourceDir();
      await git.initRepo(src);
      await git.ensureMainWorktree();

      // Create a session worktree
      const path = await git.createSessionWorktree('test-session');
      expect(path).toBe(join(tempDir, 'sessions', 'test-session'));

      // Verify the worktree has the project files
      const { existsSync } = await import('node:fs');
      expect(existsSync(join(path, 'README.md'))).toBe(true);

      // Remove it
      await git.removeSessionWorktree('test-session');
    });
  });

  describe('autoCommit', () => {
    it('commits changes in a session worktree', async () => {
      const src = createSourceDir();
      await git.initRepo(src);
      await git.ensureMainWorktree();
      const sessionPath = await git.createSessionWorktree('commit-test');

      // Make a change
      writeFileSync(join(sessionPath, 'new-file.txt'), 'hello');

      const sha = await git.autoCommit('commit-test', 'agent: Edit');
      expect(sha).toBeTruthy();
      expect(sha!.length).toBeGreaterThan(5);

      // Verify the commit exists
      const logResult = execFileSync('git', ['log', '--oneline', '-1'], {
        cwd: sessionPath,
        encoding: 'utf-8',
      });
      expect(logResult).toContain('agent: Edit');

      await git.removeSessionWorktree('commit-test');
    });

    it('returns null when no changes', async () => {
      const src = createSourceDir();
      await git.initRepo(src);
      await git.ensureMainWorktree();
      await git.createSessionWorktree('no-changes');

      const sha = await git.autoCommit('no-changes', 'agent: nothing');
      expect(sha).toBeNull();

      await git.removeSessionWorktree('no-changes');
    });
  });

  describe('mergeSession', () => {
    it('merges a clean session back to main', async () => {
      const src = createSourceDir();
      await git.initRepo(src);
      await git.ensureMainWorktree();
      const sessionPath = await git.createSessionWorktree('merge-test');

      // Make changes in session
      writeFileSync(join(sessionPath, 'new-file.txt'), 'session content');
      await git.autoCommit('merge-test', 'agent: added file');

      // Merge
      const result = await git.mergeSession('merge-test');
      expect(result.status).toBe('clean');
      expect(result.mergeCommit).toBeTruthy();

      // Verify the file exists in main
      const { existsSync } = await import('node:fs');
      expect(existsSync(join(tempDir, 'main', 'new-file.txt'))).toBe(true);

      await git.removeSessionWorktree('merge-test');
    });
  });

  describe('getChangedFiles', () => {
    it('returns list of files changed in session', async () => {
      const src = createSourceDir();
      await git.initRepo(src);
      await git.ensureMainWorktree();
      const sessionPath = await git.createSessionWorktree('changes-test');

      writeFileSync(join(sessionPath, 'file1.txt'), 'content');
      writeFileSync(join(sessionPath, 'file2.txt'), 'content');
      await git.autoCommit('changes-test', 'agent: added files');

      const files = await git.getChangedFiles('changes-test');
      expect(files).toContain('file1.txt');
      expect(files).toContain('file2.txt');

      await git.removeSessionWorktree('changes-test');
    });
  });

  describe('getCommitsAhead', () => {
    it('returns count of commits ahead of main', async () => {
      const src = createSourceDir();
      await git.initRepo(src);
      await git.ensureMainWorktree();
      const sessionPath = await git.createSessionWorktree('ahead-test');

      writeFileSync(join(sessionPath, 'file1.txt'), 'content');
      await git.autoCommit('ahead-test', 'commit 1');
      writeFileSync(join(sessionPath, 'file2.txt'), 'content');
      await git.autoCommit('ahead-test', 'commit 2');

      const ahead = await git.getCommitsAhead('ahead-test');
      expect(ahead).toBe(2);

      await git.removeSessionWorktree('ahead-test');
    });
  });
});
