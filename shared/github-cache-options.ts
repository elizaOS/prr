/**
 * Env/CLI options for the GitHub getter disk cache (no I/O).
 * Lives in shared so loadConfig() does not import tools/prr.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_GITHUB_CACHE_NOT_OLDER_THAN_MS = 5 * 60 * 1000;
/** Default disk cache for review/sniff getters (comments, PR info, patches). */
export const DEFAULT_GITHUB_CACHE_DIR = join(homedir(), '.prr', 'github-cache');
/** Default TTL for PR metadata / patches. Comment getters are capped at 1m (see github-api-cache). */
export const DEFAULT_GITHUB_CACHE_TTL = '5m';

export interface GitHubApiCacheOptions {
  dir: string;
  notOlderThan: number;
}

export function parseNotOlderThan(raw: string): number {
  const t = raw.trim();
  if (!t) {
    throw new Error('GitHub cache notOlderThan is empty');
  }
  if (/^\d+$/.test(t)) {
    return parseInt(t, 10);
  }
  const m = t.match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i);
  if (!m) {
    throw new Error(
      `Invalid GitHub cache notOlderThan "${raw}". Use milliseconds (e.g. 300000) or a duration (30s, 5m, 1h, 2d).`
    );
  }
  const n = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  const mult =
    unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  return Math.round(n * mult);
}

export function githubCacheOptionsFromEnv(): GitHubApiCacheOptions | undefined {
  const dir = process.env.PRR_GITHUB_CACHE_DIR?.trim();
  if (!dir) return undefined;
  const raw = process.env.PRR_GITHUB_CACHE_NOT_OLDER_THAN?.trim();
  const notOlderThan = raw ? parseNotOlderThan(raw) : DEFAULT_GITHUB_CACHE_NOT_OLDER_THAN_MS;
  if (notOlderThan < 0) {
    throw new Error('PRR_GITHUB_CACHE_NOT_OLDER_THAN must be >= 0');
  }
  return { dir, notOlderThan };
}

export function githubCacheOptionsFromConfig(config: {
  githubCacheDir?: string;
  githubCacheNotOlderThanMs?: number;
}): GitHubApiCacheOptions | undefined {
  const dir = config.githubCacheDir?.trim();
  if (!dir) return githubCacheOptionsFromEnv();
  const notOlderThan =
    config.githubCacheNotOlderThanMs != null
      ? config.githubCacheNotOlderThanMs
      : githubCacheOptionsFromEnv()?.notOlderThan ?? DEFAULT_GITHUB_CACHE_NOT_OLDER_THAN_MS;
  if (notOlderThan < 0) {
    throw new Error('githubCacheNotOlderThanMs must be >= 0');
  }
  return { dir, notOlderThan };
}

export function githubCacheFieldsFromEnv(): {
  githubCacheDir?: string;
  githubCacheNotOlderThanMs?: number;
} {
  const opts = githubCacheOptionsFromEnv();
  if (!opts) return {};
  return { githubCacheDir: opts.dir, githubCacheNotOlderThanMs: opts.notOlderThan };
}

/** CLI flags win over existing env when provided. Call before loadConfig(). */
export function applyGithubCacheCliEnv(opts: { dir?: string; notOlderThan?: string }): void {
  if (opts.dir?.trim()) {
    process.env.PRR_GITHUB_CACHE_DIR = opts.dir.trim();
  }
  if (opts.notOlderThan?.trim()) {
    process.env.PRR_GITHUB_CACHE_NOT_OLDER_THAN = opts.notOlderThan.trim();
  }
}

/**
 * Review/sniff always uses the getter cache (patches ~5m; review comments capped at 1m).
 * WHY default-on here: a repo sweep calls getReviewComments per PR; without a dir, the proxy is off.
 * prr stays opt-in (does not call this). CLI/env still override. `PRR_GITHUB_CACHE_NOT_OLDER_THAN=0` always refetches.
 */
export function applyReviewGithubCacheDefaults(): void {
  if (!process.env.PRR_GITHUB_CACHE_DIR?.trim()) {
    process.env.PRR_GITHUB_CACHE_DIR = DEFAULT_GITHUB_CACHE_DIR;
  }
  if (!process.env.PRR_GITHUB_CACHE_NOT_OLDER_THAN?.trim()) {
    process.env.PRR_GITHUB_CACHE_NOT_OLDER_THAN = DEFAULT_GITHUB_CACHE_TTL;
  }
}
