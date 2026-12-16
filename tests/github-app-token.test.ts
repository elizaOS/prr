import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createAppJwt,
  hasGithubAppCredentials,
  mintInstallationToken,
  resolveAppIssuerFromEnv,
} from '../shared/github/app-installation-token.js';
import {
  bindGithubAuth,
  parseOwnerRepoFromCliInput,
  resetGithubAuthCacheForTests,
} from '../shared/github/resolve-token.js';
import { GITHUB_AUTH_NEEDS } from '../shared/github/app-permissions.js';
import type { Config } from '../shared/config.js';

function testPem(): string {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return privateKey;
}

function decodeJwtPayload(jwt: string): { iss: string } {
  const payload = jwt.split('.')[1]!;
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { iss: string };
}

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  resetGithubAuthCacheForTests();
});

describe('GitHub App JWT / issuer', () => {
  it('prefers GITHUB_APP_CLIENT_ID as iss', () => {
    const pem = testPem();
    const iss = resolveAppIssuerFromEnv({
      GITHUB_APP_CLIENT_ID: 'Iv23abc',
      GITHUB_APP_ID: '4879708',
    } as NodeJS.ProcessEnv);
    expect(iss).toBe('Iv23abc');
    const jwt = createAppJwt(iss, pem, 1_700_000_000);
    expect(decodeJwtPayload(jwt).iss).toBe('Iv23abc');
  });

  it('falls back to GITHUB_APP_ID', () => {
    expect(resolveAppIssuerFromEnv({ GITHUB_APP_ID: '4879708' } as NodeJS.ProcessEnv)).toBe(
      '4879708',
    );
  });

  it('hasGithubAppCredentials requires issuer and PEM', () => {
    expect(
      hasGithubAppCredentials({
        GITHUB_APP_CLIENT_ID: 'Iv23x',
        GITHUB_APP_PRIVATE_KEY: testPem(),
      } as NodeJS.ProcessEnv),
    ).toBe(true);
    expect(
      hasGithubAppCredentials({
        GITHUB_APP_CLIENT_ID: 'Iv23x',
      } as NodeJS.ProcessEnv),
    ).toBe(false);
  });
});

describe('parseOwnerRepoFromCliInput', () => {
  it('parses PR URLs and owner/repo', () => {
    expect(parseOwnerRepoFromCliInput('https://github.com/elizaos/eliza/pull/1')).toEqual({
      owner: 'elizaos',
      repo: 'eliza',
    });
    expect(parseOwnerRepoFromCliInput('elizaos/eliza')).toEqual({
      owner: 'elizaos',
      repo: 'eliza',
    });
  });
});

describe('mintInstallationToken', () => {
  it('maps 404 installation to a how-to error', async () => {
    const pem = testPem();
    const fetchImpl = async (url: string) => {
      if (url.endsWith('/app')) {
        return jsonRes(200, { slug: 'slop-cash' });
      }
      if (url.includes('/installation') && !url.includes('access_tokens')) {
        return jsonRes(404, { message: 'Not Found' });
      }
      return jsonRes(500, { message: 'unexpected' });
    };
    await expect(
      mintInstallationToken({
        owner: 'acme',
        repo: 'widgets',
        env: {
          GITHUB_APP_CLIENT_ID: 'Iv23x',
          GITHUB_APP_PRIVATE_KEY: pem,
        } as NodeJS.ProcessEnv,
        fetchImpl,
      }),
    ).rejects.toThrow(/slop-cash is not installed on acme\/widgets/i);
  });
});

function fakeConfig(token = ''): Config {
  return {
    githubToken: token,
    getGithubToken: () => token,
    llmProvider: 'openai',
    llmModel: 'gpt-4o',
    workdirBase: '/tmp',
  };
}

describe('bindGithubAuth', () => {
  it('uses PAT when App creds are absent', async () => {
    const logs: string[] = [];
    const config = fakeConfig('');
    await bindGithubAuth(config, {
      owner: 'o',
      repo: 'r',
      needs: GITHUB_AUTH_NEEDS.reviewRead,
      toolLabel: 'review',
      env: { GITHUB_TOKEN: 'ghp_only' } as NodeJS.ProcessEnv,
      log: (m) => logs.push(m),
    });
    expect(config.githubAuthMode).toBe('pat');
    expect(config.getGithubToken()).toBe('ghp_only');
    expect(logs.some((l) => /GitHub auth: token \(PAT\) o\/r/.test(l))).toBe(true);
    expect(logs.some((l) => /Ignoring GITHUB_TOKEN/.test(l))).toBe(false);
  });

  it('GITHUB_AUTH=token forces PAT when App creds exist', async () => {
    const logs: string[] = [];
    const config = fakeConfig('');
    await bindGithubAuth(config, {
      owner: 'o',
      repo: 'r',
      needs: GITHUB_AUTH_NEEDS.reviewRead,
      toolLabel: 'review',
      env: {
        GITHUB_TOKEN: 'ghp_force',
        GITHUB_AUTH: 'token',
        GITHUB_APP_CLIENT_ID: 'Iv23x',
        GITHUB_APP_PRIVATE_KEY: testPem(),
      } as NodeJS.ProcessEnv,
      log: (m) => logs.push(m),
    });
    expect(config.githubAuthMode).toBe('pat');
    expect(config.getGithubToken()).toBe('ghp_force');
    expect(logs.some((l) => /GitHub auth: token \(GITHUB_AUTH=token\) o\/r/.test(l))).toBe(true);
  });

  it('prefers App over leftover PAT and refreshes after expiry window', async () => {
    const pem = testPem();
    let mintCount = 0;
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/app') && (!init?.method || init.method === 'GET')) {
        return jsonRes(200, {
          slug: 'slop-cash',
          permissions: { issues: 'read', pull_requests: 'read', metadata: 'read' },
        });
      }
      if (url.includes('/repos/') && url.endsWith('/installation')) {
        return jsonRes(200, { id: 99 });
      }
      if (url.includes('/access_tokens')) {
        mintCount += 1;
        return jsonRes(201, {
          token: `ghs_mint${mintCount}`,
          expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          permissions: { issues: 'read', pull_requests: 'read', metadata: 'read' },
        });
      }
      return jsonRes(500, { message: url });
    };
    const logs: string[] = [];
    const config = fakeConfig('');
    const env = {
      GITHUB_TOKEN: 'ghp_stale',
      GITHUB_APP_CLIENT_ID: 'Iv23x',
      GITHUB_APP_PRIVATE_KEY: pem,
    } as NodeJS.ProcessEnv;
    await bindGithubAuth(config, {
      owner: 'elizaos',
      repo: 'eliza',
      needs: GITHUB_AUTH_NEEDS.reviewRead,
      toolLabel: 'review',
      env,
      fetchImpl,
      log: (m) => logs.push(m),
    });
    expect(config.githubAuthMode).toBe('app');
    expect(config.getGithubToken()).toBe('ghs_mint1');
    expect(logs.some((l) => /Ignoring GITHUB_TOKEN/.test(l))).toBe(true);
    expect(logs.some((l) => /app install 99/.test(l))).toBe(true);

    let now = Date.now() + 56 * 60 * 1000;
    await bindGithubAuth(config, {
      owner: 'elizaos',
      repo: 'eliza',
      needs: GITHUB_AUTH_NEEDS.reviewRead,
      toolLabel: 'review',
      env,
      fetchImpl,
      now: () => now,
      log: () => {},
    });
    expect(mintCount).toBe(2);
    expect(config.getGithubToken()).toBe('ghs_mint2');
  });
});
