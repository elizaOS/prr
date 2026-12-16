/**
 * Fetch open PRs, LLM-cluster, write .plan-merges.md.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import chalk from 'chalk';
import ora from 'ora';
import type { Config } from '../../shared/config.js';
import { formatNumber } from '../../shared/logger.js';
import { githubApiForConfig } from '../prr/github/api.js';
import { parseRepoUrl } from '../prr/github/types.js';
import { LLMClient } from '../prr/llm/client.js';
import { selectOpenPrsForSniff } from '../review/sniff-batch.js';
import type { PlanMergesOptions } from './cli.js';
import { clusterPrsWithLlm, loadOpenPrFileSummaries } from './cluster.js';
import { loadRelatedIssueDigests } from './related-issues.js';
import { formatPlanMerges, isPlanFresh, parsePlanMerges, fingerprintOpenPrs } from './parse.js';

export async function runPlanMerges(
  input: string,
  config: Config,
  options: PlanMergesOptions
): Promise<{ path: string; skippedFresh: boolean; clusterCount: number }> {
  const spec = parseRepoUrl(input);
  if (!spec) throw new Error(`Expected owner/repo, got: ${input}`);
  const { owner, repo } = spec;
  const github = githubApiForConfig(config);
  const llm = new LLMClient(config);
  const spinner = ora();

  spinner.start(`Listing open PRs in ${owner}/${repo}…`);
  const listed = await github.getOpenPRs(owner, repo, options.baseBranch);
  const selected = selectOpenPrsForSniff(listed, options.limit);
  spinner.succeed(
    `${formatNumber(listed.length)} open` +
      (options.limit > 0 ? `, planning first ${formatNumber(selected.length)}` : '')
  );

  const fingerprint = fingerprintOpenPrs(selected);
  if (!options.force && existsSync(options.output)) {
    const existing = readFileSync(options.output, 'utf8');
    if (isPlanFresh(existing, fingerprint)) {
      console.log(chalk.gray(`Plan fresh (fingerprint match): ${options.output}`));
      const parsed = parsePlanMerges(existing);
      return { path: options.output, skippedFresh: true, clusterCount: parsed.clusters.length };
    }
  }

  spinner.start('Fetching file names…');
  const fileSummaries = await loadOpenPrFileSummaries(github, owner, repo, selected);
  spinner.succeed('File names loaded');

  spinner.start('Resolving related issues…');
  const relatedByNumber = await loadRelatedIssueDigests(github, owner, repo, selected);
  spinner.succeed('Related issues loaded');

  spinner.start('Clustering with LLM…');
  const { plan } = await clusterPrsWithLlm({
    owner,
    repo,
    prs: selected,
    fileSummaries,
    llm,
    model: config.llmModel,
    relatedByNumber,
  });
  spinner.succeed('Clusters ready');

  writeFileSync(options.output, formatPlanMerges(plan), 'utf8');
  console.log(chalk.gray(`Wrote ${options.output}`));
  return { path: options.output, skippedFresh: false, clusterCount: plan.clusters.length };
}
