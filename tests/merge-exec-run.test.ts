import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runMergeExec } from '../tools/merge-exec/run.js';
import type { GitHubAPI } from '../tools/prr/github/api.js';
import type { Config } from '../shared/config.js';
import type { MergeExecOptions } from '../tools/merge-exec/cli.js';

const baseOptions: MergeExecOptions = {
  dryRun: false,
  verbose: false,
  pill: false,
  mergeMethod: 'squash',
  rebuildSuffix: '-rebuild',
  waitMergeable: true,
  waitChecks: false,
  updateBranch: false,
  closeSource: false,
  pollMs: 1,
  timeoutMs: 5000,
};

function planFile(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'merge-exec-run-'));
  const path = join(dir, '.split-plan.md');
  writeFileSync(
    path,
    [
      '---',
      'source_pr: https://github.com/o/r/pull/9',
      'source_branch: feat',
      'target_branch: main',
      '---',
      '## Split',
      '### 1. One',
      '- **New PR:** `split-one`',
      '## Merge order',
      '1. Split 1',
      '',
    ].join('\n'),
    'utf-8'
  );
  return { dir, path };
}

describe('runMergeExec', () => {
  it('skips already-merged PRs and sets exit 2 when nothing new merged', async () => {
    const { dir, path } = planFile();
    const github = {
      getDefaultBranch: vi.fn().mockResolvedValue('main'),
      findPullRequestByHead: vi.fn().mockResolvedValue({
        number: 11,
        title: 'One',
        htmlUrl: 'https://github.com/o/r/pull/11',
        state: 'closed',
        merged: true,
        headRef: 'split-one',
        baseRef: 'main',
      }),
      getPRInfo: vi.fn(),
      mergePullRequest: vi.fn(),
      closePullRequest: vi.fn(),
      updatePRBranch: vi.fn(),
      getPRStatus: vi.fn(),
    };
    const prev = process.exitCode;
    process.exitCode = 0;
    try {
      const result = await runMergeExec(
        path,
        { githubToken: 't' } as Config,
        baseOptions,
        github as unknown as GitHubAPI
      );
      expect(result.alreadyMerged).toBe(1);
      expect(result.merged).toBe(0);
      expect(github.mergePullRequest).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(2);
    } finally {
      process.exitCode = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges an open mergeable PR', async () => {
    const { dir, path } = planFile();
    const github = {
      getDefaultBranch: vi.fn().mockResolvedValue('main'),
      findPullRequestByHead: vi.fn().mockResolvedValue({
        number: 11,
        title: 'One',
        htmlUrl: 'https://github.com/o/r/pull/11',
        state: 'open',
        merged: false,
        headRef: 'split-one',
        baseRef: 'main',
      }),
      getPRInfo: vi.fn().mockResolvedValue({
        number: 11,
        mergeable: true,
        mergeableState: 'clean',
        headSha: 'abc',
        branch: 'split-one',
        baseBranch: 'main',
      }),
      mergePullRequest: vi.fn().mockResolvedValue({ merged: true, sha: 'deadbeef', message: 'ok' }),
      closePullRequest: vi.fn(),
      updatePRBranch: vi.fn(),
      getPRStatus: vi.fn(),
    };
    try {
      const result = await runMergeExec(
        path,
        { githubToken: 't' } as Config,
        baseOptions,
        github as unknown as GitHubAPI
      );
      expect(result.merged).toBe(1);
      expect(github.mergePullRequest).toHaveBeenCalledWith('o', 'r', 11, 'squash');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
