/**
 * Execute KEEP/CLOSE/LEAVE. KEEP no-op. CLOSE: comment then close. Stale KEEP SHA skips cluster.
 * WHY KEEP no-op: “you are the survivor” on every re-run would spam.
 * WHY skip cluster on SHA mismatch: closing “dupes” of an old KEEP tip may be wrong — re-run plan-merges.
 * Hard GitHub errors stop the run.
 */
import { readFileSync } from 'node:fs';
import chalk from 'chalk';
import ora from 'ora';
import type { Config } from '../../shared/config.js';
import { bindGithubAuth } from '../../shared/github/resolve-token.js';
import { GITHUB_AUTH_NEEDS } from '../../shared/github/app-permissions.js';
import { formatNumber } from '../../shared/logger.js';
import { githubApiForConfig } from '../prr/github/api.js';
import {
  formatCloseComment,
  parsePlanMerges,
  type PlanMergesCluster,
} from '../plan-merges/parse.js';
import type { DoMergesOptions } from './cli.js';

export interface DoMergesGithub {
  getPullState: (
    owner: string,
    repo: string,
    pullNumber: number
  ) => Promise<{ state: string; headSha: string } | null>;
  postComment: (owner: string, repo: string, prNumber: number, body: string) => Promise<void>;
  closePullRequest: (owner: string, repo: string, pullNumber: number) => Promise<void>;
}

export async function executePlanMerges(params: {
  planMd: string;
  github: DoMergesGithub;
  dryRun: boolean;
}): Promise<{ closed: number; skipped: number; warned: string[]; actions: string[] }> {
  const plan = parsePlanMerges(params.planMd);
  if (!plan.owner || !plan.repo) {
    throw new Error('Plan missing repo: owner/repo');
  }
  let closed = 0;
  let skipped = 0;
  const warned: string[] = [];
  const actions: string[] = [];

  for (const cluster of plan.clusters) {
    const r = await executeCluster(plan.owner, plan.repo, cluster, params.github, params.dryRun);
    closed += r.closed;
    skipped += r.skipped;
    warned.push(...r.warned);
    actions.push(...r.actions);
  }
  return { closed, skipped, warned, actions };
}

async function executeCluster(
  owner: string,
  repo: string,
  cluster: PlanMergesCluster,
  github: DoMergesGithub,
  dryRun: boolean
): Promise<{ closed: number; skipped: number; warned: string[]; actions: string[] }> {
  const warned: string[] = [];
  const actions: string[] = [];
  if (cluster.kind === 'leave') {
    actions.push(`LEAVE #${cluster.leave} (no-op)`);
    return { closed: 0, skipped: 1, warned, actions };
  }

  const keep = await github.getPullState(owner, repo, cluster.keep);
  if (!keep || keep.state !== 'open') {
    const msg = `KEEP #${cluster.keep} missing or closed — skip cluster`;
    warned.push(msg);
    actions.push(msg);
    return { closed: 0, skipped: 1 + cluster.close.length, warned, actions };
  }
  if (cluster.keepSha && keep.headSha.toLowerCase() !== cluster.keepSha.toLowerCase()) {
    const msg = `KEEP #${cluster.keep} HEAD changed (${cluster.keepSha.slice(0, 7)} → ${keep.headSha.slice(0, 7)}) — skip cluster; re-run plan-merges`;
    warned.push(msg);
    actions.push(msg);
    return { closed: 0, skipped: 1 + cluster.close.length, warned, actions };
  }

  actions.push(`KEEP #${cluster.keep} (no-op, survivor)`);
  let closed = 0;
  let skipped = 1;
  const body = formatCloseComment(cluster);
  for (const n of cluster.close) {
    const st = await github.getPullState(owner, repo, n);
    if (!st || st.state !== 'open') {
      actions.push(`CLOSE #${n} skip (already closed or gone)`);
      skipped += 1;
      continue;
    }
    if (dryRun) {
      // WHY print each action: a count-only dry run cannot be audited.
      actions.push(`CLOSE #${n} would comment then close → keep #${cluster.keep}`);
      closed += 1;
      continue;
    }
    // WHY comment then close: same as sniff — a silent close dumps the author; comment failure must abort.
    await github.postComment(owner, repo, n, body);
    await github.closePullRequest(owner, repo, n);
    actions.push(`CLOSE #${n} commented then closed → keep #${cluster.keep}`);
    closed += 1;
  }
  return { closed, skipped, warned, actions };
}

export async function runDoMerges(
  planPath: string,
  config: Config,
  options: DoMergesOptions
): Promise<{ closed: number; skipped: number }> {
  const spinner = ora();
  spinner.start(`Reading ${planPath}`);
  const planMd = readFileSync(planPath, 'utf8');
  spinner.succeed(planPath);

  const planPreview = parsePlanMerges(planMd);
  await bindGithubAuth(config, {
    owner: planPreview.owner,
    repo: planPreview.repo,
    needs: options.dryRun ? GITHUB_AUTH_NEEDS.execRead : GITHUB_AUTH_NEEDS.doMerges,
    toolLabel: 'do-merges',
  });
  const github = githubApiForConfig(config);
  const { closed, skipped, warned, actions } = await executePlanMerges({
    planMd,
    github,
    dryRun: options.dryRun,
  });
  for (const a of actions) {
    console.log(options.dryRun ? chalk.gray(`  ${a}`) : chalk.gray(`  ${a}`));
  }
  for (const w of warned) {
    console.log(chalk.yellow(w));
  }
  console.log(
    chalk.gray(
      (options.dryRun ? 'Dry run: would close ' : 'Closed ') +
        `${formatNumber(closed)} PR(s); skipped ${formatNumber(skipped)}`
    )
  );
  return { closed, skipped };
}
