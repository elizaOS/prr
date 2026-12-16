/**
 * merge-exec runner: resolve split PRs on GitHub and merge them in dependency order.
 * WHY no clone: merging is a GitHub operation (protections, required checks); local merge of base would skip that.
 */
import chalk from 'chalk';
import { existsSync } from 'fs';
import ora from 'ora';
import type { Config } from '../../shared/config.js';
import { bindGithubAuth } from '../../shared/github/resolve-token.js';
import { GITHUB_AUTH_NEEDS } from '../../shared/github/app-permissions.js';
import { debug, formatNumber } from '../../shared/logger.js';
import { parsePRUrl } from '../prr/github/types.js';
import { githubApiForConfig, type GitHubAPI } from '../prr/github/api.js';
import { githubPrSaysNotMergeable, githubPrMergeableUnknown } from '../prr/github/pr-mergeable.js';
import { parsePlanFile, type ParsedPlan, type ParsedSplit } from '../split-exec/parse-plan.js';
import type { MergeExecOptions } from './cli.js';
import { candidateHeadBranches, filterSplitsByOnly, parseOnlyIndexes, resolveMergeSequence } from './order.js';

export interface MergeExecResult {
  merged: number;
  alreadyMerged: number;
  skipped: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function findPrForSplit(
  github: GitHubAPI,
  plan: ParsedPlan,
  split: ParsedSplit,
  rebuildSuffix: string
): Promise<{
  number: number;
  title: string;
  htmlUrl: string;
  state: string;
  merged: boolean;
  headRef: string;
  baseRef: string;
} | null> {
  if (split.routeToPrNumber != null) {
    const info = await github.getPRInfo(plan.owner, plan.repo, split.routeToPrNumber);
    return {
      number: info.number,
      title: info.title,
      htmlUrl: `https://github.com/${plan.owner}/${plan.repo}/pull/${info.number}`,
      state: 'open',
      merged: false,
      headRef: info.branch,
      baseRef: info.baseBranch,
    };
  }
  for (const head of candidateHeadBranches(split, rebuildSuffix)) {
    const found = await github.findPullRequestByHead(plan.owner, plan.repo, head, 'all');
    if (found) return found;
  }
  return null;
}

async function waitUntilReady(
  github: GitHubAPI,
  plan: ParsedPlan,
  prNumber: number,
  options: MergeExecOptions,
  label: string
): Promise<void> {
  const started = Date.now();
  let updatedOnce = false;
  for (;;) {
    const info = await github.getPRInfo(plan.owner, plan.repo, prNumber);
    const dirty = githubPrSaysNotMergeable(info);
    const unknown = githubPrMergeableUnknown(info);

    if (options.updateBranch && dirty && !updatedOnce) {
      console.log(chalk.yellow(`  ${label}: dirty vs base — updating branch…`));
      const ok = await github.updatePRBranch(plan.owner, plan.repo, prNumber);
      updatedOnce = true;
      if (!ok) {
        throw new Error(`${label}: GitHub update-branch failed (PR #${prNumber})`);
      }
    } else if (options.waitMergeable && (unknown || dirty)) {
      debug('merge-exec: waiting for mergeable', {
        pr: prNumber,
        mergeable: info.mergeable,
        mergeableState: info.mergeableState,
      });
    } else if (!options.waitMergeable && (dirty || unknown)) {
      throw new Error(
        `${label}: not mergeable (mergeable=${String(info.mergeable)}, state=${info.mergeableState}). ` +
          'Wait for GitHub, pass --update-branch if behind, or omit --no-wait-mergeable.'
      );
    } else if (info.mergeable === false) {
      throw new Error(
        `${label}: GitHub reports not mergeable (state=${info.mergeableState}). Resolve conflicts or update the branch.`
      );
    } else if (options.waitChecks) {
      const status = await github.getPRStatus(plan.owner, plan.repo, prNumber, info.headSha);
      if (status.ciState === 'pending') {
        debug('merge-exec: waiting for CI', {
          pr: prNumber,
          pending: status.pendingChecks,
          inProgress: status.inProgressChecks,
        });
      } else if (status.ciState === 'failure' || status.ciState === 'error') {
        throw new Error(`${label}: CI ${status.ciState} — not merging PR #${prNumber}`);
      } else {
        return;
      }
    } else {
      return;
    }

    if (Date.now() - started > options.timeoutMs) {
      throw new Error(
        `${label}: timed out after ${formatNumber(options.timeoutMs)} ms waiting for mergeable` +
          (options.waitChecks ? '/CI' : '')
      );
    }
    await sleep(options.pollMs);
  }
}

export async function runMergeExec(
  planPath: string,
  config: Config,
  options: MergeExecOptions,
  github?: GitHubAPI,
): Promise<MergeExecResult> {
  if (!existsSync(planPath)) {
    throw new Error(`Plan file not found: ${planPath}. Usage: merge-exec <plan-file> (e.g. .split-plan.md)`);
  }

  const spinner = ora();
  spinner.start('Parsing plan...');
  const plan: ParsedPlan = parsePlanFile(planPath);
  const only = parseOnlyIndexes(options.only);
  const sequence = filterSplitsByOnly(resolveMergeSequence(plan), only);
  spinner.succeed(
    `Plan: ${formatNumber(sequence.length)} split(s) to merge (${plan.sourceBranch} → ${plan.targetBranch}, method ${options.mergeMethod})`
  );

  if (sequence.length === 0) {
    throw new Error('No splits to merge (plan empty or --only matched nothing).');
  }

  if (!github) {
    await bindGithubAuth(config, {
      owner: plan.owner,
      repo: plan.repo,
      needs: options.dryRun ? GITHUB_AUTH_NEEDS.execRead : GITHUB_AUTH_NEEDS.mergeExec,
      toolLabel: 'merge-exec',
    });
    github = githubApiForConfig(config);
  }

  if (!options.dryRun) {
    spinner.start('Checking GitHub token...');
    await github.getDefaultBranch(plan.owner, plan.repo);
    spinner.succeed('Token valid');
  }

  const result: MergeExecResult = { merged: 0, alreadyMerged: 0, skipped: 0 };
  const urls: string[] = [];

  for (const split of sequence) {
    const label = `[${formatNumber(split.index)}] ${split.title}`;
    spinner.start(`${label}: looking up PR…`);
    const pr = options.dryRun && !config.githubToken
      ? null
      : await findPrForSplit(github, plan, split, options.rebuildSuffix);

    if (!pr) {
      spinner.fail(`${label}: no PR found for ${split.newBranch ?? `PR #${split.routeToPrNumber}`}`);
      throw new Error(
        `No GitHub PR for split ${formatNumber(split.index)} (looked up ${candidateHeadBranches(split, options.rebuildSuffix).join(', ') || 'route-to'}). Run split-exec first.`
      );
    }

    if (pr.merged || pr.state === 'closed') {
      if (pr.merged) {
        spinner.succeed(`${label}: already merged (#${pr.number})`);
        result.alreadyMerged += 1;
      } else {
        spinner.warn(`${label}: PR #${pr.number} is closed and not merged — skipping`);
        result.skipped += 1;
      }
      urls.push(pr.htmlUrl);
      continue;
    }

    if (options.dryRun) {
      spinner.succeed(`${label}: would merge #${pr.number} ${pr.htmlUrl}`);
      urls.push(pr.htmlUrl);
      continue;
    }

    spinner.stop();
    await waitUntilReady(github, plan, pr.number, options, label);
    spinner.start(`${label}: merging #${pr.number} (${options.mergeMethod})…`);
    try {
      const merged = await github.mergePullRequest(plan.owner, plan.repo, pr.number, options.mergeMethod);
      if (!merged.merged) {
        throw new Error(merged.message || 'GitHub did not merge');
      }
      spinner.succeed(`${label}: merged #${pr.number} ${merged.sha ? merged.sha.slice(0, 7) : ''}`);
      console.log(chalk.cyan(`  ${pr.htmlUrl}`));
      result.merged += 1;
      urls.push(pr.htmlUrl);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      spinner.fail(`${label}: merge failed — ${msg}`);
      throw err;
    }
  }

  if (options.closeSource && !options.dryRun) {
    try {
      const { number: sourceNum } = parsePRUrl(plan.sourcePrUrl);
      const listed = await github.findPullRequestByHead(plan.owner, plan.repo, plan.sourceBranch, 'open');
      if (listed && listed.number === sourceNum) {
        await github.closePullRequest(plan.owner, plan.repo, sourceNum);
        console.log(chalk.gray(`Closed source PR #${sourceNum}`));
      } else if (listed == null) {
        debug('merge-exec: source PR already closed or not found as open', { sourceNum });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(chalk.yellow(`Could not close source PR: ${msg}`));
    }
  }

  const summary = [
    `${formatNumber(result.merged)} merged`,
    `${formatNumber(result.alreadyMerged)} already merged`,
    `${formatNumber(result.skipped)} skipped`,
  ].join(', ');
  console.log(chalk.green('\nDone:') + ` ${summary}`);
  if (urls.length > 0) {
    console.log(chalk.cyan('PRs:') + ` ${urls.join(' ')}`);
  }

  if (result.merged === 0 && result.alreadyMerged > 0 && result.skipped === 0 && !options.dryRun) {
    process.exitCode = 2;
  }

  return result;
}
