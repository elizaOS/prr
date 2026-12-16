/**
 * do-merges CLI — execute .plan-merges.md
 * WHY a second binary: exec must be re-runnable and dry-runnable without calling the clustering LLM.
 * WHY not merge-exec: that GitHub-merges split PRs; this comments then closes duplicate open PRs.
 */
import { Command } from 'commander';
import { existsSync } from 'node:fs';
import { DEFAULT_PLAN_MERGES_PATH } from '../plan-merges/parse.js';

export interface DoMergesOptions {
  dryRun: boolean;
  verbose: boolean;
  pill: boolean;
  githubCacheDir?: string;
  githubCacheNotOlderThan?: string;
}

export interface DoMergesParsedArgs {
  planPath: string;
  options: DoMergesOptions;
}

export function createCLI(): Command {
  const program = new Command();
  program
    .name('do-merges')
    .description(
      'Execute .plan-merges.md: comment then close duplicate PRs. KEEP is a no-op. Not merge-exec (does not GitHub-merge splits).'
    )
    .argument('[plan-file]', 'Plan path (default .plan-merges.md)')
    .option('-n, --dry-run', 'Print actions; do not write to GitHub', false)
    .option('-v, --verbose', 'Verbose logging', false)
    .option('--github-cache-dir <dir>', 'GitHub getter cache directory')
    .option('--github-cache-not-older-than <duration>', 'Max cache age')
    .option('--pill', 'Run pill after logs close', false);
  return program;
}

export function parseArgs(program: Command): DoMergesParsedArgs {
  program.parse();
  const args = program.args as string[];
  const opts = program.opts();
  const planPath = args[0] ? String(args[0]) : DEFAULT_PLAN_MERGES_PATH;
  if (!existsSync(planPath)) {
    throw new Error(`Plan file not found: ${planPath} (run plan-merges first)`);
  }
  return {
    planPath,
    options: {
      dryRun: Boolean(opts.dryRun),
      verbose: Boolean(opts.verbose),
      pill: Boolean(opts.pill),
      githubCacheDir: opts.githubCacheDir ? String(opts.githubCacheDir) : undefined,
      githubCacheNotOlderThan: opts.githubCacheNotOlderThan
        ? String(opts.githubCacheNotOlderThan)
        : undefined,
    },
  };
}
