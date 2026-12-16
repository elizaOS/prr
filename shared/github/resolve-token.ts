/**
 * Resolve GitHub auth: App install token (preferred) or PAT.
 *
 * WHY App preferred: leftover GITHUB_TOKEN in .env would hide App mode.
 * WHY GITHUB_AUTH=token: PAT escape hatch without deleting App env.
 * WHY bind after owner/repo: GET /repos/{owner}/{repo}/installation.
 * WHY live getter: ghs_ expires ~1h; do not snapshot onto Octokit.
 * WHY APP_TOKEN_REFRESH_MS 5m: remint before GitHub 401s a long run.
 */
import chalk from 'chalk';
import type { Config } from '../config.js';
import {
  fetchAppRequestedPermissions,
  forceGithubPatAuth,
  hasGithubAppCredentials,
  mintInstallationToken,
  type GithubAppFetch,
  type InstallationTokenResult,
} from './app-installation-token.js';
import {
  assertAppPermissions,
  type GithubAuthNeeds,
} from './app-permissions.js';

export const APP_TOKEN_REFRESH_MS = 5 * 60 * 1000;

export type GithubAuthMode = 'pat' | 'app';

export interface BindGithubAuthOptions {
  owner: string;
  repo: string;
  needs: GithubAuthNeeds;
  toolLabel: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: GithubAppFetch;
  now?: () => number;
  log?: (msg: string) => void;
}

interface AppCacheEntry {
  owner: string;
  repo: string;
  token: string;
  expiresAtMs: number;
  installationId: number;
  permissions: Record<string, string>;
}

let appCache: AppCacheEntry | undefined;
let appRequestedCache: Record<string, string> | undefined;
let loggedIgnorePat = false;

export function resetGithubAuthCacheForTests(): void {
  appCache = undefined;
  appRequestedCache = undefined;
  loggedIgnorePat = false;
}

function readExistingPat(config: Config, env: NodeJS.ProcessEnv): string {
  const fromEnv = env.GITHUB_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    if (typeof config.getGithubToken === 'function') {
      const t = config.getGithubToken();
      if (t?.trim()) return t.trim();
    }
  } catch {
    /* unbound app getter */
  }
  return (config.githubToken || '').trim();
}

function parseOwnerRepoFallback(raw: string | undefined): { owner: string; repo: string } | undefined {
  const m = raw?.trim().match(/^([^/]+)\/([^/#?\s]+)$/);
  if (!m) return undefined;
  return { owner: m[1]!, repo: m[2]!.replace(/\.git$/, '') };
}

export function parseOwnerRepoFromCliInput(input: string): { owner: string; repo: string } | undefined {
  const trimmed = input.trim();
  const pr = trimmed.match(/(?:https?:\/\/)?github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/i);
  if (pr) return { owner: pr[1]!, repo: pr[2]! };
  const shortPr = trimmed.match(/^([^/]+)\/([^#]+)#\d+$/);
  if (shortPr) return { owner: shortPr[1]!, repo: shortPr[2]! };
  const repoUrl = trimmed.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/]+)\/([^/#?]+?)(?:\.git)?\/?$/i);
  if (repoUrl) return { owner: repoUrl[1]!, repo: repoUrl[2]!.replace(/\.git$/i, '') };
  const shorthand = trimmed.match(/^([^/]+)\/([^/#@]+)$/);
  if (shorthand) return { owner: shorthand[1]!, repo: shorthand[2]! };
  return parseOwnerRepoFallback(process.env.GITHUB_APP_INSTALL_REPO);
}

function attachLiveToken(config: Config, get: () => string): void {
  Object.defineProperty(config, 'githubToken', {
    configurable: true,
    enumerable: true,
    get,
  });
  config.getGithubToken = get;
}

function minutesUntil(expiresAtMs: number, nowMs: number): number {
  return Math.max(0, Math.round((expiresAtMs - nowMs) / 60_000));
}

async function mintFresh(
  owner: string,
  repo: string,
  env: NodeJS.ProcessEnv,
  fetchImpl: GithubAppFetch | undefined,
  nowMs: number,
): Promise<AppCacheEntry> {
  const minted: InstallationTokenResult = await mintInstallationToken({
    owner,
    repo,
    env,
    fetchImpl,
  });
  const expiresAtMs = Date.parse(minted.expiresAt);
  appCache = {
    owner,
    repo,
    token: minted.token,
    expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : nowMs + 60 * 60 * 1000,
    installationId: minted.installationId,
    permissions: minted.permissions,
  };
  return appCache;
}

function cacheValid(
  owner: string,
  repo: string,
  nowMs: number,
): AppCacheEntry | undefined {
  if (!appCache) return undefined;
  if (appCache.owner !== owner || appCache.repo !== repo) return undefined;
  if (appCache.expiresAtMs - nowMs < APP_TOKEN_REFRESH_MS) return undefined;
  return appCache;
}

/**
 * Bind App or PAT auth onto config. App creds win unless GITHUB_AUTH=token.
 * PAT-only: no network. App: mint/refresh + permission check.
 *
 * WHY log PAT every time: silent PAT looked like App was on.
 * WHY ignore leftover PAT once: one line, not per tool in a pipeline.
 */
export async function bindGithubAuth(
  config: Config,
  options: BindGithubAuthOptions,
): Promise<void> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((msg: string) => console.log(chalk.gray(`  ${msg}`)));
  const { owner, repo, needs, toolLabel, fetchImpl } = options;

  const forcePat = forceGithubPatAuth(env);
  const appCreds = hasGithubAppCredentials(env);
  const pat = readExistingPat(config, env);

  if (forcePat || !appCreds) {
    const token = pat || config.githubToken?.trim();
    if (!token) {
      throw new Error(
        'Missing required environment variable: GITHUB_TOKEN (or set GITHUB_APP_CLIENT_ID / GITHUB_APP_ID and a private key)',
      );
    }
    const get = () => token;
    attachLiveToken(config, get);
    config.githubAuthMode = 'pat';
    log(
      `GitHub auth: token (${forcePat ? 'GITHUB_AUTH=token' : 'PAT'}) ${owner}/${repo}`,
    );
    return;
  }

  if (pat && !loggedIgnorePat) {
    loggedIgnorePat = true;
    log('Ignoring GITHUB_TOKEN (GITHUB_AUTH=token to force PAT).');
  }

  const nowMs = now();
  let entry = cacheValid(owner, repo, nowMs);
  if (!entry) {
    entry = await mintFresh(owner, repo, env, fetchImpl, nowMs);
  }

  if (!appRequestedCache) {
    appRequestedCache = await fetchAppRequestedPermissions(env, fetchImpl);
  }
  assertAppPermissions(toolLabel, owner, repo, needs, entry.permissions, appRequestedCache);

  const get = (): string => {
    if (appCache && appCache.owner === owner && appCache.repo === repo) {
      return appCache.token;
    }
    throw new Error('GitHub App token not bound; call bindGithubAuth first');
  };

  attachLiveToken(config, get);
  config.githubAuthMode = 'app';
  config.refreshGithubAppToken = async () => {
    const t = now();
    const fresh =
      cacheValid(owner, repo, t) ?? (await mintFresh(owner, repo, env, fetchImpl, t));
    return fresh.token;
  };

  const mins = minutesUntil(entry.expiresAtMs, nowMs);
  log(
    `GitHub auth: app install ${entry.installationId} (${owner}/${repo}), expires ${mins}m`,
  );
}

/**
 * Return a current token, minting if the App cache is within the refresh window.
 * PAT mode: returns the bound getter.
 *
 * WHY sync getter: Octokit/git need a string now. Remint is async — call
 * refreshGithubAppToken / githubApiForConfig first, then this.
 */
export function liveGithubToken(config: Config): () => string {
  return () =>
    typeof config.getGithubToken === 'function' ? config.getGithubToken() : config.githubToken;
}

export async function ensureFreshGithubToken(
  config: Config,
  options: {
    owner: string;
    repo: string;
    env?: NodeJS.ProcessEnv;
    fetchImpl?: GithubAppFetch;
    now?: () => number;
  },
): Promise<string> {
  if (config.githubAuthMode !== 'app') {
    return liveGithubToken(config)();
  }
  if (config.refreshGithubAppToken) {
    return config.refreshGithubAppToken();
  }
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const nowMs = now();
  const { owner, repo } = options;
  const entry =
    cacheValid(owner, repo, nowMs) ??
    (await mintFresh(owner, repo, env, options.fetchImpl, nowMs));
  return entry.token;
}
