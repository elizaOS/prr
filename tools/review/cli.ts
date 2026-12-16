/**
 * CLI for the review tool.
 * WHY Commander: Same as prr/story; consistent option parsing.
 */
import { Command } from 'commander';
import chalk from 'chalk';
import { parsePRUrl, parseRepoUrl, isDocsPlaceholderRepo } from '../prr/github/types.js';

export interface ReviewOptions {
  output?: string;
  verbose: boolean;
  /** Post a GitHub PR review. Default false so a dry run never writes to the PR. */
  post: boolean;
  /** GitHub review event when --post. COMMENT never blocks merge; REQUEST_CHANGES does. */
  event: 'COMMENT' | 'REQUEST_CHANGES';
  /** Max files whose patches go into the prompt. */
  maxFiles: number;
  /** Max characters of unified diff in the prompt (across files). */
  maxPatchChars: number;
  /** Max inline comments to attach when posting. Extra findings stay in the summary body. */
  maxInline: number;
  githubCacheDir?: string;
  githubCacheNotOlderThan?: string;
  /**
   * Maintainer first-pass: keep open / close / needs human.
   * Close always posts a submitter note (why + CTAs) before GitHub close when --post.
   */
  sniff: boolean;
  /**
   * Max open PRs to sniff in repo mode. 0 = all.
   * WHY cap: a repo with hundreds of open PRs would burn LLM + GitHub quota in one run.
   */
  limit: number;
  /**
   * PRs per desire LLM call (repo sniff). Not the same as --limit.
   * WHY: 80 PRs in one Messages POST 524'd on Cloudflare proxies.
   */
  desireBatch: number;
  /** Filter getOpenPRs by base branch (repo sniff only). */
  baseBranch?: string;
  /** Force no GitHub writes (overrides --post). */
  dryRun: boolean;
  /** Rewrite .plan-merges.md even if fingerprint matches. */
  forcePlan: boolean;
  /** Audit open GitHub issues (not PRs). Report-only. WHY a flag: a repo arg otherwise implies sniff. */
  issues: boolean;
  pill: boolean;
}

export interface ReviewParsedArgs {
  input: string;
  /** True when the argument is owner/repo (no PR number) — sniff every open PR (up to --limit). */
  repoSweep: boolean;
  options: ReviewOptions;
}

export function createCLI(): Command {
  const program = new Command();
  program
    .name('review')
    .description(
      'LLM review of a GitHub pull request (diff + title/body). Prints a report. Use --post to submit a GitHub review (inline comments when LINE is set). Does not change code — that is prr.'
    )
    .argument(
      '<pr-or-repo>',
      'PR URL (owner/repo#123), repo (owner/repo) to sniff open PRs, or with --issues audit open issue cards'
    )
    .option(
      '-o, --output <file>',
      'Markdown report path. Repo sniff default: .sniff.md. --issues default: .issues-audit.md. Terminal is the action list, not the table.'
    )
    .option('-v, --verbose', 'Verbose logging', false)
    .option('--post', 'Submit a GitHub PR review or apply sniff closes (requires write token). Default: print only.', false)
    .option('--dry-run', 'Never write to GitHub (default unless --post). Explicit alias for batch sniff.', false)
    .option(
      '--event <event>',
      'When posting: COMMENT (default) or REQUEST_CHANGES',
      'COMMENT'
    )
    .option('--max-files <n>', 'Max files with patches in the prompt. Default 80.', '80')
    .option('--max-patch-chars <n>', 'Max unified-diff characters in the prompt. Default 120000.', '120000')
    .option('--max-inline <n>', 'Max inline review comments when --post. Default 20.', '20')
    .option('--github-cache-dir <dir>', 'GitHub getter cache directory (default ~/.prr/github-cache for review)')
    .option(
      '--github-cache-not-older-than <duration>',
      'Max cache age for PR metadata/patches (e.g. 5m). Comments/threads are capped at 1m. 0 always refetches.'
    )
    .option(
      '--sniff',
      'Maintainer first-pass: desire vs AGENTS/CONTRIBUTING dial (file names only, no diffs). Repo mode then clusters desired=yes into .plan-merges.md. Close comments then closes (needs --post). Implied for a repo argument.',
      false
    )
    .option(
      '--limit <n>',
      'Max open PRs or issues this run (newest first). 0 = all. Default 80. Prefer --all when you do not know the queue size.',
      '80'
    )
    .option(
      '--all',
      'Score every open PR (sniff) or issue (--issues). Same as --limit 0. WHY: default 80 is queue width; operators should not guess 800 vs 809.',
      false
    )
    .option(
      '--desire-batch <n>',
      'Repo sniff: PRs per desire LLM call (1–80). Default 25 (or PRR_REVIEW_DESIRE_BATCH).',
      process.env.PRR_REVIEW_DESIRE_BATCH?.trim() || '25'
    )
    .option('--base <branch>', 'Repo sniff: only PRs targeting this base branch')
    .option(
      '--force',
      'Repo sniff: rewrite .plan-merges.md even if the desired-PR fingerprint still matches',
      false
    )
    .option(
      '--issues',
      'Audit open GitHub issues (not PRs): keep / already_resolved / out_of_spec. Report-only; cannot combine with --post. WHY: sniff is PR merge desire; this scores issue cards after slice PRs merged.',
      false
    )
    .option('--pill', 'Run pill analysis on the output log when the run finishes', false);

  return program;
}

export function parseArgs(program: Command, argv?: string[]): ReviewParsedArgs {
  if (argv) program.parse(argv, { from: 'user' });
  else program.parse();
  const args = program.args as string[];
  const opts = program.opts();
  if (args.length === 0) {
    program.outputHelp();
    process.exit(1);
  }
  const maxFiles = parseInt(String(opts.maxFiles ?? '80'), 10);
  const maxPatchChars = parseInt(String(opts.maxPatchChars ?? '120000'), 10);
  const maxInline = parseInt(String(opts.maxInline ?? '20'), 10);
  if (Number.isNaN(maxFiles) || maxFiles < 1) {
    console.error(chalk.red('Error:'), '--max-files must be a positive number');
    process.exit(1);
  }
  if (Number.isNaN(maxPatchChars) || maxPatchChars < 1000) {
    console.error(chalk.red('Error:'), '--max-patch-chars must be a number >= 1000');
    process.exit(1);
  }
  if (Number.isNaN(maxInline) || maxInline < 0) {
    console.error(chalk.red('Error:'), '--max-inline must be a number >= 0');
    process.exit(1);
  }
  const eventRaw = String(opts.event ?? 'COMMENT').trim().toUpperCase();
  const event: 'COMMENT' | 'REQUEST_CHANGES' =
    eventRaw === 'REQUEST_CHANGES' ? 'REQUEST_CHANGES' : 'COMMENT';
  if (eventRaw !== 'COMMENT' && eventRaw !== 'REQUEST_CHANGES') {
    console.error(chalk.red('Error:'), '--event must be COMMENT or REQUEST_CHANGES');
    process.exit(1);
  }
  const dryRun = Boolean(opts.dryRun);
  const post = Boolean(opts.post) && !dryRun;
  if (Boolean(opts.post) && dryRun) {
    console.error(chalk.red('Error:'), 'use either --post or --dry-run, not both');
    process.exit(1);
  }
  const issues = Boolean(opts.issues);
  // WHY throw: --post closes PRs; issue audit has no close executor and must not close epics.
  if (issues && Boolean(opts.post)) {
    throw new Error('issue audit is report-only; drop --post');
  }
  const flagArgv = argv ?? process.argv;
  const hasAll = Boolean(opts.all);
  const hasLimitFlag = flagArgv.some((a) => a === '--limit' || a.startsWith('--limit='));
  if (hasAll && hasLimitFlag) {
    throw new Error('use --all or --limit, not both');
  }
  const limit = hasAll ? 0 : parseInt(String(opts.limit ?? '80'), 10);
  if (Number.isNaN(limit) || limit < 0) {
    console.error(chalk.red('Error:'), '--limit must be a number >= 0 (0 = all; or pass --all)');
    process.exit(1);
  }
  const desireBatchRaw = parseInt(String(opts.desireBatch ?? '25'), 10);
  if (Number.isNaN(desireBatchRaw) || desireBatchRaw < 1) {
    console.error(chalk.red('Error:'), '--desire-batch must be a number >= 1');
    process.exit(1);
  }
  const desireBatch = Math.min(desireBatchRaw, 80);
  const input = args[0]!;
  let repoSweep = false;
  try {
    const pr = parsePRUrl(input);
    if (isDocsPlaceholderRepo(pr.owner, pr.repo)) {
      console.error(
        chalk.red('Error:'),
        '"owner/repo" is a docs placeholder. Use a real GitHub repo, e.g. elizaos/eliza or elizaos/eliza#123.'
      );
      process.exit(1);
    }
  } catch {
    const spec = parseRepoUrl(input);
    if (spec) {
      if (isDocsPlaceholderRepo(spec.owner, spec.repo)) {
        console.error(
          chalk.red('Error:'),
          '"owner/repo" is a docs placeholder. Use a real GitHub repo, e.g. elizaos/eliza --limit 20 --dry-run.'
        );
        process.exit(1);
      }
      repoSweep = true;
    } else {
      console.error(
        chalk.red('Error:'),
        `Invalid input "${input}". Use a PR (owner/repo#123) or a repo (owner/repo).`
      );
      process.exit(1);
    }
  }
  return {
    input,
    repoSweep,
    options: {
      output: opts.output ? String(opts.output) : undefined,
      verbose: Boolean(opts.verbose),
      post,
      dryRun: dryRun || !post,
      event,
      maxFiles,
      maxPatchChars,
      maxInline,
      githubCacheDir: opts.githubCacheDir ? String(opts.githubCacheDir) : undefined,
      githubCacheNotOlderThan: opts.githubCacheNotOlderThan
        ? String(opts.githubCacheNotOlderThan)
        : undefined,
      // WHY sniff false: a repo arg would otherwise imply PR desire+cluster.
      sniff: issues ? false : Boolean(opts.sniff) || repoSweep,
      limit,
      desireBatch,
      baseBranch: opts.base ? String(opts.base).trim() : undefined,
      forcePlan: Boolean(opts.force),
      issues,
      pill: Boolean(opts.pill),
    },
  };
}
