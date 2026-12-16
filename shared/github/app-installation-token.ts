/**
 * Mint GitHub App installation tokens (JWT → install → ghs_).
 * WHY no webhook: token mint is outbound HTTPS only.
 */
import { createSign } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const GH_API = 'https://api.github.com';
const GH_API_VERSION = '2022-11-28';

export interface InstallationTokenResult {
  token: string;
  expiresAt: string;
  installationId: number;
  permissions: Record<string, string>;
}

export interface GithubAppFetch {
  (input: string, init?: RequestInit): Promise<Response>;
}

function repoRootFromThisModule(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  return resolve(moduleDir, '../..');
}

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/** JWT iss: Client ID preferred (GitHub’s current guidance). */
export function resolveAppIssuerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const clientId = env.GITHUB_APP_CLIENT_ID?.trim();
  if (clientId) return clientId;
  const appId = env.GITHUB_APP_ID?.trim();
  if (appId) return appId;
  throw new Error('Set GITHUB_APP_CLIENT_ID (preferred) or GITHUB_APP_ID');
}

export function hasGithubAppCredentials(env: NodeJS.ProcessEnv = process.env): boolean {
  const iss = env.GITHUB_APP_CLIENT_ID?.trim() || env.GITHUB_APP_ID?.trim();
  if (!iss) return false;
  const inline = env.GITHUB_APP_PRIVATE_KEY?.replace(/\\n/g, '\n');
  if (inline?.includes('BEGIN')) return true;
  if (env.GITHUB_APP_PRIVATE_KEY_PATH?.trim()) return true;
  // WHY not scan auth/*.pem: leftover keys must not switch PAT-only CLIs into App mode.
  return false;
}

export function forceGithubPatAuth(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GITHUB_AUTH?.trim().toLowerCase() === 'token';
}

/**
 * WHY iat skew: GitHub rejects JWTs that appear from the future.
 */
export function createAppJwt(
  iss: string,
  privateKeyPem: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const header = base64urlJson({ alg: 'RS256', typ: 'JWT' });
  const payload = base64urlJson({
    iat: nowSec - 60,
    exp: nowSec + 9 * 60,
    iss,
  });
  const data = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(data);
  signer.end();
  const signature = signer.sign(privateKeyPem).toString('base64url');
  return `${data}.${signature}`;
}

export function resolvePrivateKeyPem(
  env: NodeJS.ProcessEnv = process.env,
  root: string = repoRootFromThisModule(),
): string {
  const inline = env.GITHUB_APP_PRIVATE_KEY?.replace(/\\n/g, '\n');
  if (inline?.includes('BEGIN')) return inline;

  const fromEnv = env.GITHUB_APP_PRIVATE_KEY_PATH?.trim();
  if (fromEnv) {
    const p = resolve(root, fromEnv);
    if (!existsSync(p)) {
      throw new Error(`GITHUB_APP_PRIVATE_KEY_PATH not found: ${p}`);
    }
    return readFileSync(p, 'utf8');
  }

  const authDir = join(root, 'auth');
  // WHY scan here but not in hasGithubAppCredentials: mode is explicit env;
  // mint may still load the only pem once App mode is already on.
  let pems: string[] = [];
  try {
    pems = readdirSync(authDir).filter((f) => f.endsWith('.pem'));
  } catch {
    pems = [];
  }
  if (pems.length === 1) {
    return readFileSync(join(authDir, pems[0]!), 'utf8');
  }
  if (pems.length > 1) {
    throw new Error(
      `Multiple .pem files in auth/; set GITHUB_APP_PRIVATE_KEY_PATH (found: ${pems.join(', ')})`,
    );
  }
  throw new Error(
    'Set GITHUB_APP_PRIVATE_KEY_PATH or GITHUB_APP_PRIVATE_KEY, or place a single .pem under auth/',
  );
}

async function ghJson<T>(
  url: string,
  init: RequestInit & { token: string; fetchImpl?: GithubAppFetch },
): Promise<T> {
  const { token, fetchImpl, ...rest } = init;
  const doFetch = fetchImpl ?? fetch;
  const res = await doFetch(url, {
    ...rest,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': GH_API_VERSION,
      'User-Agent': 'prr-github-app-token',
      ...(rest.headers ?? {}),
    },
  });
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const msg =
      typeof body === 'object' && body && 'message' in body
        ? String((body as { message: string }).message)
        : text.slice(0, 200);
    const err = new Error(`GitHub ${res.status} ${url}: ${msg}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }
  return body as T;
}

export async function fetchAuthenticatedApp(
  jwt: string,
  fetchImpl?: GithubAppFetch,
): Promise<{ slug?: string; permissions?: Record<string, string> }> {
  return ghJson(`${GH_API}/app`, { token: jwt, fetchImpl });
}

export interface MintInstallationTokenOptions {
  owner: string;
  repo: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: GithubAppFetch;
  nowSec?: number;
}

export async function mintInstallationToken(
  options: MintInstallationTokenOptions,
): Promise<InstallationTokenResult> {
  const env = options.env ?? process.env;
  const iss = resolveAppIssuerFromEnv(env);
  const pem = resolvePrivateKeyPem(env);
  const jwt = createAppJwt(iss, pem, options.nowSec);
  const { owner, repo } = options;
  const fetchImpl = options.fetchImpl;

  let appSlug = 'GitHub App';
  try {
    const app = await fetchAuthenticatedApp(jwt, fetchImpl);
    if (app.slug?.trim()) appSlug = app.slug.trim();
  } catch {
    /* WHY best-effort: 404 copy should name the App; mint must still try install lookup. */
  }

  let installation: { id: number };
  try {
    installation = await ghJson<{ id: number }>(
      `${GH_API}/repos/${owner}/${repo}/installation`,
      { token: jwt, fetchImpl },
    );
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 404) {
      throw new Error(
        `${appSlug} is not installed on ${owner}/${repo}. Install it on that org/repo, then retry.`,
      );
    }
    throw err;
  }

  const tokenRes = await ghJson<{
    token: string;
    expires_at: string;
    permissions?: Record<string, string>;
  }>(`${GH_API}/app/installations/${installation.id}/access_tokens`, {
    method: 'POST',
    token: jwt,
    fetchImpl,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });

  return {
    token: tokenRes.token,
    expiresAt: tokenRes.expires_at,
    installationId: installation.id,
    permissions: tokenRes.permissions ?? {},
  };
}

export async function fetchAppRequestedPermissions(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: GithubAppFetch,
): Promise<Record<string, string>> {
  const jwt = createAppJwt(resolveAppIssuerFromEnv(env), resolvePrivateKeyPem(env));
  const app = await fetchAuthenticatedApp(jwt, fetchImpl);
  return app.permissions ?? {};
}
