/**
 * plan-merges CLI — write .plan-merges.md (KEEP/CLOSE/LEAVE).
 * WHY not merge-plan: that file is merge *order* for split-exec PRs.
 */
import { Command } from 'commander';
import chalk from 'chalk';
import { parseRepoUrl, isDocsPlaceholderRepo } from '../prr/github/types.js';
import { DEFAULT_PLAN_MERGES_PATH } from './parse.js';

export interface PlanMergesOptions {
  output: string;
  verbose: boolean;
  limit: number;
  baseBranch?: string;
  force: boolean;
  githubCacheDir?: string;
  githubCacheNotOlderThan?: string;
  pill: boolean;
}

export interface PlanMergesParsedArgs {
  input: string;
  options: PlanMergesOptions;
}

export function createCLI(): Command {
  const program = new Command();
  program
    .name('plan-merges')
    .description(
      'Cluster open PRs into KEEP/CLOSE/LEAVE and write .plan-merges.md (executable by do-merges). Not merge-plan (split merge order).'
    )
    .argument('<repo>', 'owner/repo or GitHub repo URL')
    .option('-o, --output <file>', 'Plan path', DEFAULT_PLAN_MERGES_PATH)
    .option('-v, --verbose', 'Verbose logging', false)
    .option('--limit <n>', 'Max open PRs (newest first). 0 = all. Default 80.', '80')
    .option('--base <branch>', 'Only PRs targeting this base branch')
    .option('--force', 'Rewrite even if fingerprint matches', false)
    .option('--github-cache-dir <dir>', 'GitHub getter cache directory')
    .option('--github-cache-not-older-than <duration>', 'Max cache age (e.g. 5m)')
    .option('--pill', 'Run pill after logs close', false);
  return program;
}

export function parseArgs(program: Command): PlanMergesParsedArgs {
  program.parse();
  const args = program.args as string[];
  const opts = program.opts();
  if (args.length === 0) {
    program.outputHelp();
    process.exit(1);
  }
  const input = args[0]!;
  const spec = parseRepoUrl(input);
  if (!spec) {
    console.error(chalk.red('Error:'), `Invalid repo "${input}". Use owner/repo.`);
    process.exit(1);
  }
  if (isDocsPlaceholderRepo(spec.owner, spec.repo)) {
    console.error(
      chalk.red('Error:'),
      '"owner/repo" is a docs placeholder. Use a real GitHub repo, e.g. elizaos/eliza.'
    );
    process.exit(1);
  }
  const limit = parseInt(String(opts.limit ?? '80'), 10);
  if (Number.isNaN(limit) || limit < 0) {
    console.error(chalk.red('Error:'), '--limit must be >= 0 (0 = all)');
    process.exit(1);
  }
  return {
    input,
    options: {
      output: opts.output ? String(opts.output) : DEFAULT_PLAN_MERGES_PATH,
      verbose: Boolean(opts.verbose),
      limit,
      baseBranch: opts.base ? String(opts.base).trim() : undefined,
      force: Boolean(opts.force),
      githubCacheDir: opts.githubCacheDir ? String(opts.githubCacheDir) : undefined,
      githubCacheNotOlderThan: opts.githubCacheNotOlderThan
        ? String(opts.githubCacheNotOlderThan)
        : undefined,
      pill: Boolean(opts.pill),
    },
  };
}
