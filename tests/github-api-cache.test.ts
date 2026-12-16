import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { pullsGetMock, createReviewMock, graphqlWithAuthMock } = vi.hoisted(() => ({
  pullsGetMock: vi.fn(),
  createReviewMock: vi.fn(),
  graphqlWithAuthMock: vi.fn(),
}));

vi.mock('@octokit/rest', () => ({
  Octokit: vi.fn().mockImplementation(() => ({
    pulls: { get: pullsGetMock, createReview: createReviewMock },
    users: { getAuthenticated: vi.fn().mockResolvedValue({ data: { login: 'test-user' } }) },
  })),
}));

vi.mock('@octokit/graphql', () => ({
  graphql: Object.assign(vi.fn(), {
    defaults: vi.fn(() => graphqlWithAuthMock),
  }),
}));

import { GitHubAPI } from '../tools/prr/github/api.js';
import {
  cacheEntryPath,
  GITHUB_API_GETTER_NAMES,
  GITHUB_API_MAP_GETTER_NAMES,
  getterCacheTtlMs,
  GITHUB_COMMENT_CACHE_TTL_MS,
} from '../tools/prr/github/github-api-cache.js';
import {
  applyReviewGithubCacheDefaults,
  DEFAULT_GITHUB_CACHE_TTL,
  parseNotOlderThan,
} from '../shared/github-cache-options.js';

function restPull(): Record<string, unknown> {
  return {
    title: 't',
    body: '',
    head: { ref: 'feat', sha: 'abc', repo: { clone_url: 'https://github.com/o/r.git' } },
    base: { ref: 'main' },
    mergeable: true,
    mergeable_state: 'clean',
  };
}

describe('parseNotOlderThan', () => {
  it('parses milliseconds and durations', () => {
    expect(parseNotOlderThan('300000')).toBe(300000);
    expect(parseNotOlderThan('30s')).toBe(30_000);
    expect(parseNotOlderThan('5m')).toBe(300_000);
    expect(parseNotOlderThan('1h')).toBe(3_600_000);
    expect(parseNotOlderThan('2d')).toBe(172_800_000);
  });

  it('rejects invalid strings', () => {
    expect(() => parseNotOlderThan('nope')).toThrow(/Invalid GitHub cache/);
  });
});

describe('GitHubAPI getter cache', () => {
  afterEach(() => {
    pullsGetMock.mockReset();
    createReviewMock.mockReset();
    graphqlWithAuthMock.mockReset();
    delete process.env.PRR_MERGEABLE_POLL_ATTEMPTS;
  });

  it('serves a second getPRInfo from disk within notOlderThan', async () => {
    process.env.PRR_MERGEABLE_POLL_ATTEMPTS = '0';
    pullsGetMock.mockResolvedValue({ data: restPull() });
    const dir = mkdtempSync(join(tmpdir(), 'prr-gh-cache-'));
    const api = new GitHubAPI('fake-token', { dir, notOlderThan: 60_000 });

    const a = await api.getPRInfo('o', 'r', 1);
    const b = await api.getPRInfo('o', 'r', 1);

    expect(a.title).toBe('t');
    expect(b.headSha).toBe('abc');
    expect(pullsGetMock).toHaveBeenCalledTimes(1);
  });

  it('refetches when the entry is older than notOlderThan', async () => {
    process.env.PRR_MERGEABLE_POLL_ATTEMPTS = '0';
    pullsGetMock.mockResolvedValue({ data: restPull() });
    const dir = mkdtempSync(join(tmpdir(), 'prr-gh-cache-'));
    const api = new GitHubAPI('fake-token', { dir, notOlderThan: 5_000 });
    await api.getPRInfo('o', 'r', 1);

    const path = cacheEntryPath(dir, 'getPRInfo', ['o', 'r', 1]);
    const env = JSON.parse(readFileSync(path, 'utf8')) as { storedAt: number; method: string; value: unknown };
    env.storedAt = Date.now() - 60_000;
    writeFileSync(path, JSON.stringify(env));

    await api.getPRInfo('o', 'r', 1);
    expect(pullsGetMock).toHaveBeenCalledTimes(2);
  });

  it('does not cache submitPullRequestReview', async () => {
    createReviewMock.mockResolvedValue({});
    const dir = mkdtempSync(join(tmpdir(), 'prr-gh-cache-'));
    const api = new GitHubAPI('fake-token', { dir, notOlderThan: 60_000 });
    await api.submitPullRequestReview('o', 'r', 1, 'COMMENT', 'hi');
    await api.submitPullRequestReview('o', 'r', 1, 'COMMENT', 'hi');
    expect(createReviewMock).toHaveBeenCalledTimes(2);
  });

  it('lists getReviewComments as a cached getter', () => {
    expect(GITHUB_API_GETTER_NAMES.has('getReviewComments')).toBe(true);
    expect(GITHUB_API_GETTER_NAMES.has('getReviewThreads')).toBe(true);
    expect(GITHUB_API_GETTER_NAMES.has('getClosingIssuesForPulls')).toBe(true);
    expect(GITHUB_API_GETTER_NAMES.has('getIssueOrPullSummaries')).toBe(true);
    expect(GITHUB_API_GETTER_NAMES.has('getOpenIssues')).toBe(true);
    expect(GITHUB_API_GETTER_NAMES.has('getIssueCard')).toBe(true);
    expect(GITHUB_API_GETTER_NAMES.has('getClosingPullsForIssues')).toBe(true);
    expect(GITHUB_API_MAP_GETTER_NAMES.has('getClosingPullsForIssues')).toBe(true);
  });

  it('round-trips Map getters through disk (JSON.stringify(Map) is otherwise {})', async () => {
    graphqlWithAuthMock.mockResolvedValue({
      repository: {
        p0: {
          number: 7,
          closingIssuesReferences: {
            nodes: [{ number: 99, title: 'linked', state: 'OPEN' }],
          },
        },
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'prr-gh-cache-'));
    const api = new GitHubAPI('fake-token', { dir, notOlderThan: 60_000 });
    const a = await api.getClosingIssuesForPulls('o', 'r', [7]);
    const b = await api.getClosingIssuesForPulls('o', 'r', [7]);
    expect(a).toBeInstanceOf(Map);
    expect(b).toBeInstanceOf(Map);
    expect(a.get(7)?.[0]?.number).toBe(99);
    expect(b.get(7)?.[0]?.title).toBe('linked');
    expect(graphqlWithAuthMock).toHaveBeenCalledTimes(1);
  });

  it('refetches Map getters when a legacy {} cache file is present', async () => {
    graphqlWithAuthMock.mockResolvedValue({
      repository: {
        p0: {
          number: 8,
          closingIssuesReferences: { nodes: [{ number: 1, title: 'x', state: 'OPEN' }] },
        },
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'prr-gh-cache-'));
    const api = new GitHubAPI('fake-token', { dir, notOlderThan: 60_000 });
    const path = cacheEntryPath(dir, 'getClosingIssuesForPulls', ['o', 'r', [8]]);
    writeFileSync(
      path,
      JSON.stringify({ storedAt: Date.now(), method: 'getClosingIssuesForPulls', value: {} })
    );
    const got = await api.getClosingIssuesForPulls('o', 'r', [8]);
    expect(got).toBeInstanceOf(Map);
    expect(got.get(8)?.[0]?.number).toBe(1);
    expect(graphqlWithAuthMock).toHaveBeenCalledTimes(1);
  });

  it('serves a second getReviewComments from disk within notOlderThan', async () => {
    graphqlWithAuthMock.mockResolvedValue({
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: 'T1',
                isResolved: false,
                isOutdated: false,
                path: 'src/a.ts',
                line: 10,
                diffSide: 'RIGHT',
                comments: {
                  nodes: [
                    {
                      id: 'C1',
                      databaseId: 1,
                      author: { login: 'coderabbitai[bot]' },
                      body: 'Possible null deref',
                      createdAt: '2026-01-01T00:00:00Z',
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'prr-gh-cache-'));
    const api = new GitHubAPI('fake-token', { dir, notOlderThan: 5 * 60 * 1000 });
    const a = await api.getReviewComments('o', 'r', 1);
    const b = await api.getReviewComments('o', 'r', 1);
    expect(a[0]?.body).toContain('null deref');
    expect(b).toHaveLength(a.length);
    expect(graphqlWithAuthMock).toHaveBeenCalledTimes(1);
  });

  it('refetches getReviewComments after 1m even when global TTL is 5m', async () => {
    graphqlWithAuthMock.mockResolvedValue({
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [],
          },
        },
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'prr-gh-cache-'));
    const api = new GitHubAPI('fake-token', { dir, notOlderThan: 5 * 60 * 1000 });
    await api.getReviewComments('o', 'r', 2);
    for (const method of ['getReviewComments', 'getReviewThreads'] as const) {
      const path = cacheEntryPath(dir, method, ['o', 'r', 2]);
      const env = JSON.parse(readFileSync(path, 'utf8')) as { storedAt: number };
      env.storedAt = Date.now() - 90_000;
      writeFileSync(path, JSON.stringify(env));
    }
    await api.getReviewComments('o', 'r', 2);
    expect(graphqlWithAuthMock).toHaveBeenCalledTimes(2);
  });
});

describe('getterCacheTtlMs', () => {
  it('caps comment getters at 1m', () => {
    expect(getterCacheTtlMs('getReviewComments', 5 * 60 * 1000)).toBe(GITHUB_COMMENT_CACHE_TTL_MS);
    expect(getterCacheTtlMs('getReviewThreads', 5 * 60 * 1000)).toBe(60_000);
    expect(getterCacheTtlMs('getPRInfo', 5 * 60 * 1000)).toBe(5 * 60 * 1000);
    expect(getterCacheTtlMs('getReviewComments', 30_000)).toBe(30_000);
    expect(getterCacheTtlMs('getReviewComments', 0)).toBe(0);
  });
});

describe('applyReviewGithubCacheDefaults', () => {
  const prevDir = process.env.PRR_GITHUB_CACHE_DIR;
  const prevTtl = process.env.PRR_GITHUB_CACHE_NOT_OLDER_THAN;

  afterEach(() => {
    if (prevDir === undefined) delete process.env.PRR_GITHUB_CACHE_DIR;
    else process.env.PRR_GITHUB_CACHE_DIR = prevDir;
    if (prevTtl === undefined) delete process.env.PRR_GITHUB_CACHE_NOT_OLDER_THAN;
    else process.env.PRR_GITHUB_CACHE_NOT_OLDER_THAN = prevTtl;
  });

  it('sets ~/.prr/github-cache and 5m when unset', () => {
    delete process.env.PRR_GITHUB_CACHE_DIR;
    delete process.env.PRR_GITHUB_CACHE_NOT_OLDER_THAN;
    applyReviewGithubCacheDefaults();
    expect(process.env.PRR_GITHUB_CACHE_DIR).toMatch(/\.prr[/\\]github-cache$/);
    expect(process.env.PRR_GITHUB_CACHE_NOT_OLDER_THAN).toBe(DEFAULT_GITHUB_CACHE_TTL);
    expect(parseNotOlderThan(DEFAULT_GITHUB_CACHE_TTL)).toBe(300_000);
  });

  it('does not override an existing dir or TTL', () => {
    process.env.PRR_GITHUB_CACHE_DIR = '/tmp/custom-gh-cache';
    process.env.PRR_GITHUB_CACHE_NOT_OLDER_THAN = '2m';
    applyReviewGithubCacheDefaults();
    expect(process.env.PRR_GITHUB_CACHE_DIR).toBe('/tmp/custom-gh-cache');
    expect(process.env.PRR_GITHUB_CACHE_NOT_OLDER_THAN).toBe('2m');
  });
});
