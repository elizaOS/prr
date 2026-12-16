/**
 * CLI for merge-exec: merge split PRs in plan merge order.
 * WHY Commander: Same as split-exec / prr.
 */
import { Command } from 'commander';
import { resolveMergeExecPlanPath } from '../pr-plan/paths.js';

export type MergeMethod = 'merge' | 'squash' | 'rebase';

export interface MergeExecOptions {
  dryRun: boolean;
  verbose: boolean;
  pill: boolean;
  mergeMethod: MergeMethod;
  rebuildSuffix: string;
  only?: string;
  waitMergeable: boolean;
  waitChecks: boolean;
  updateBranch: boolean;
  closeSource: boolean;
  pollMs: number;
  timeoutMs: number;
}

export interface MergeExecParsedArgs {
  planPath: string;
  options: MergeExecOptions;
}

const MERGE_METHODS = new Set<MergeMethod>(['merge', 'squash', 'rebase']);

export function createCLI(): Command {
  const program = new Command();
  program
    .name('merge-exec')
    .description(
      'Merge PRs created by split-exec, in ## Merge order from the split plan. GitHub API only (no clone).'
    )
    .argument(
      '[plan-file]',
      'Path to plan (default: .merge-plan.md if present, else .split-plan.md); can also use --plan-file'
    )
    .option('-p, --plan-file <path>', 'Path to .split-plan.md (alternative to positional)')
    .option('-n, --dry-run', 'Resolve PRs and print merge order; do not merge', false)
    .option('-v, --verbose', 'Verbose logging', false)
    .option('--pill', 'Run pill analysis on the output log when the run finishes', false)
    .option('--method <method>', 'GitHub merge method: squash (default), merge, or rebase', 'squash')
    .option('--rebuild-suffix <suffix>', 'Also look up New PR branch + suffix (default: -rebuild)', '-rebuild')
    .option('--only <indexes>', 'Only merge these split indexes (comma-separated, e.g. 1,3)')
    .option('--no-wait-mergeable', 'Do not poll until GitHub reports mergeable (fail immediately if not)')
    .option('--wait-checks', 'Wait until CI combined status is success before each merge', false)
    .option('--update-branch', 'If the PR is dirty vs base, call GitHub "Update branch" then retry', false)
    .option('--close-source', 'After all splits merge, close the original source_pr if still open', false)
    .option('--poll-ms <ms>', 'Poll interval while waiting (default 10000)', '10000')
    .option('--timeout-ms <ms>', 'Max wait per PR for mergeable/CI (default 900000 = 15m)', '900000');

  return program;
}

function parsePositiveInt(raw: string, label: string): number {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid ${label}: ${raw}`);
  }
  return n;
}

export function parseArgs(program: Command): MergeExecParsedArgs {
  program.parse();
  const args = program.args as string[];
  const opts = program.opts();
  const planPath = resolveMergeExecPlanPath(opts.planFile ?? args[0]);
  const methodRaw = String(opts.method ?? 'squash').trim().toLowerCase();
  if (!MERGE_METHODS.has(methodRaw as MergeMethod)) {
    throw new Error(`Invalid --method ${opts.method} (use squash, merge, or rebase)`);
  }
  return {
    planPath,
    options: {
      dryRun: opts.dryRun ?? false,
      verbose: opts.verbose ?? false,
      pill: opts.pill ?? false,
      mergeMethod: methodRaw as MergeMethod,
      rebuildSuffix: opts.rebuildSuffix != null ? String(opts.rebuildSuffix) : '-rebuild',
      only: opts.only ? String(opts.only).trim() : undefined,
      waitMergeable: opts.waitMergeable !== false,
      waitChecks: opts.waitChecks ?? false,
      updateBranch: opts.updateBranch ?? false,
      closeSource: opts.closeSource ?? false,
      pollMs: parsePositiveInt(String(opts.pollMs ?? '10000'), '--poll-ms'),
      timeoutMs: parsePositiveInt(String(opts.timeoutMs ?? '900000'), '--timeout-ms'),
    },
  };
}
