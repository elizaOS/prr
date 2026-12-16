/**
 * Disk cache for GitHubAPI getters.
 * WHY: Sniff / review / multi-tool runs re-hit the same pulls.get and listFiles; a TTL cache
 * (notOlderThan) cuts rate-limit burn without ETag plumbing on every Octokit call.
 * Writes (reviews, comments, merge) are never cached — only methods in GITHUB_API_GETTER_NAMES.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { debug, formatNumber } from '../../../shared/logger.js';
import type { GitHubApiCacheOptions } from '../../../shared/github-cache-options.js';

export type { GitHubApiCacheOptions } from '../../../shared/github-cache-options.js';
export {
  DEFAULT_GITHUB_CACHE_DIR,
  DEFAULT_GITHUB_CACHE_NOT_OLDER_THAN_MS,
  DEFAULT_GITHUB_CACHE_TTL,
  applyGithubCacheCliEnv,
  applyReviewGithubCacheDefaults,
  githubCacheOptionsFromConfig,
  githubCacheOptionsFromEnv,
  parseNotOlderThan,
} from '../../../shared/github-cache-options.js';


/**
 * Getters that return `Map`. `JSON.stringify(map)` is `{}` (no enumerable keys), so a later
 * cache hit would throw `closing.get is not a function`. Replacer tags these; legacy `{}`
 * files are treated as a miss (refetch) rather than an empty map.
 */
export const GITHUB_API_MAP_GETTER_NAMES = new Set<string>([
  'getClosingIssuesForPulls',
  'getClosingPullsForIssues',
  'getIssueOrPullSummaries',
]);

/** GitHubAPI methods that are reads. Mutations must not be listed. */
export const GITHUB_API_GETTER_NAMES = new Set<string>([
  'getAuthenticatedLogin',
  'getPRInfo',
  'getRepoSizeKb',
  'getPRStatus',
  'getReviewThreads',
  'getReviewComments',
  'getFileContent',
  'getThreadComments',
  'hasBotCommented',
  'getBotReviewStatus',
  'getCodeRabbitMode',
  'getPRCommits',
  'getPRFiles',
  'getPRFilesWithPatches',
  'getOpenPRs',
  'getOpenIssues',
  'getIssueCard',
  'getClosingIssuesForPulls',
  'getClosingPullsForIssues',
  'getIssueOrPullSummaries',
  'getPullState',
  'getRecentPRTitles',
  'findPullRequestByHead',
  'getBranchCommitHistory',
  'getDefaultBranch',
  'getBranchComparison',
  'getBranchComparisonEitherDirection',
  'getBranchComparisonWithFallback',
  'analyzeBotResponseTiming',
  'checkBotRateLimits',
]);

/** WHY 1m: agent/human comments arrive fast; a 5m hit can miss a whole review wave. */
export const GITHUB_COMMENT_CACHE_TTL_MS = 60_000;

export const GITHUB_COMMENT_CACHE_GETTERS = new Set<string>([
  'getReviewComments',
  'getReviewThreads',
  'getThreadComments',
]);

/** `0` always refetches. Comment getters never live longer than 1m even if the global TTL is 5m. */
export function getterCacheTtlMs(method: string, notOlderThan: number): number {
  if (notOlderThan === 0) return 0;
  if (GITHUB_COMMENT_CACHE_GETTERS.has(method)) {
    return Math.min(notOlderThan, GITHUB_COMMENT_CACHE_TTL_MS);
  }
  return notOlderThan;
}

interface CacheEnvelope {
  storedAt: number;
  method: string;
  value: unknown;
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (value instanceof Date) {
    return { __t: 'Date', v: value.toISOString() };
  }
  if (value instanceof Map) {
    return { __t: 'Map', v: [...value.entries()] };
  }
  if (value instanceof Set) {
    return { __t: 'Set', v: [...value.values()] };
  }
  return value;
}

function jsonReviver(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  const tag = (value as { __t?: string }).__t;
  if (tag === 'Date') {
    return new Date((value as { v: string }).v);
  }
  if (tag === 'Map' && Array.isArray((value as { v?: unknown }).v)) {
    return new Map((value as { v: Array<[unknown, unknown]> }).v);
  }
  if (tag === 'Set' && Array.isArray((value as { v?: unknown }).v)) {
    return new Set((value as { v: unknown[] }).v);
  }
  return value;
}

export function cacheEntryPath(dir: string, method: string, args: unknown[]): string {
  const key = JSON.stringify({ method, args });
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return join(dir, `${method}-${hash}.json`);
}

export class GitHubApiDiskCache {
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(private readonly options: GitHubApiCacheOptions) {}

  async readThrough<T>(method: string, args: unknown[], fetch: () => Promise<T>): Promise<T> {
    const path = cacheEntryPath(this.options.dir, method, args);
    const hit = this.tryRead<T>(path, method);
    if (hit !== undefined) {
      debug('GitHub API cache hit', { method, path });
      return hit;
    }
    const existing = this.inflight.get(path);
    if (existing) {
      return existing as Promise<T>;
    }
    const pending = (async () => {
      const value = await fetch();
      this.write(path, method, value);
      return value;
    })();
    this.inflight.set(path, pending);
    try {
      return (await pending) as T;
    } finally {
      this.inflight.delete(path);
    }
  }

  private tryRead<T>(path: string, method: string): T | undefined {
    const ttl = getterCacheTtlMs(method, this.options.notOlderThan);
    if (ttl === 0) return undefined;
    if (!existsSync(path)) return undefined;
    try {
      const raw = readFileSync(path, 'utf8');
      const env = JSON.parse(raw, jsonReviver) as CacheEnvelope;
      if (typeof env.storedAt !== 'number') return undefined;
      const age = Date.now() - env.storedAt;
      if (age > ttl) {
        debug('GitHub API cache stale', {
          path,
          method,
          ageMs: formatNumber(age),
          notOlderThan: formatNumber(ttl),
        });
        return undefined;
      }
      // WHY miss on non-Map: `JSON.stringify(new Map())` is `{}`; sniff then crashed on `.get`.
      if (GITHUB_API_MAP_GETTER_NAMES.has(method) && !(env.value instanceof Map)) {
        debug('GitHub API cache miss (Map getter lost prototype)', { method, path });
        return undefined;
      }
      return env.value as T;
    } catch {
      return undefined;
    }
  }

  private write(path: string, method: string, value: unknown): void {
    try {
      mkdirSync(this.options.dir, { recursive: true });
      const envelope: CacheEnvelope = { storedAt: Date.now(), method, value };
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(envelope, jsonReplacer), 'utf8');
      renameSync(tmp, path);
    } catch (err) {
      debug('GitHub API cache write failed', {
        path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
