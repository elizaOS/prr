#!/usr/bin/env node
/**
 * Debug CLI: mint a GitHub App installation token.
 * Daily tools mint via bindGithubAuth — this is for inspecting ghs_ tokens.
 *
 * WHY separate from tools: no owner/repo until CLI parse; this is a one-shot debug path.
 * WHY no webhook: same mint as production (JWT → install → ghs_).
 *
 *   bun auth/mint-installation-token.ts elizaos/eliza
 *   bun auth/mint-installation-token.ts --export elizaos/eliza
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { mintInstallationToken } from '../shared/github/app-installation-token.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
loadDotenv({ path: join(repoRoot, '.env') });

function parseOwnerRepo(arg: string): { owner: string; repo: string } {
  const m = arg.trim().match(/^([^/]+)\/([^/#?\s]+)$/);
  if (!m) throw new Error(`Expected owner/repo, got: ${arg}`);
  return { owner: m[1]!, repo: m[2]!.replace(/\.git$/, '') };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2).filter((a) => a !== '--');
  const exportShell = argv.includes('--export');
  const positional = argv.filter((a) => !a.startsWith('--'));
  const ownerRepo =
    positional[0] ?? process.env.GITHUB_APP_INSTALL_REPO ?? 'elizaos/eliza';
  const { owner, repo } = parseOwnerRepo(ownerRepo);
  const minted = await mintInstallationToken({ owner, repo });
  const permSummary = Object.entries(minted.permissions)
    .map(([k, v]) => `${k}:${v}`)
    .join(', ');
  console.error(
    `installation=${minted.installationId} repo=${owner}/${repo} expires_at=${minted.expiresAt}`,
  );
  console.error(`permissions: ${permSummary || '(unknown)'}`);
  if (!minted.permissions.contents) {
    console.error(
      'note: no contents permission — API read/comment OK; git push / file write needs Contents on the app',
    );
  }
  if (exportShell) {
    process.stdout.write(`export GITHUB_TOKEN=${JSON.stringify(minted.token)}\n`);
  } else {
    process.stdout.write(`${minted.token}\n`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
