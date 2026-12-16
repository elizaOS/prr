/**
 * CLI argument parsing and validation for prr.
 * 
 * WHY Commander.js: Battle-tested, handles complex option parsing including
 * the special --no-* negation syntax we rely on.
 * 
 * WHY defaults are "full automation": prr is designed to run unattended.
 * --auto-push=true, commit by default, push by default.
 */
import { Command, InvalidOptionArgumentError } from 'commander';
import chalk from 'chalk';
import { validateTool, isValidModelName, type FixerTool } from '../../shared/config.js';
import type { PriorityOrder } from './analyzer/severity.js';

const PRIORITY_ORDER_VALUES: PriorityOrder[] = ['important', 'important-asc', 'easy', 'easy-asc', 'newest', 'oldest', 'none'];

function validatePriorityOrder(value: string): PriorityOrder {
  if (!PRIORITY_ORDER_VALUES.includes(value as PriorityOrder)) {
    throw new InvalidOptionArgumentError(
      `Invalid --priority-order: "${value}". Must be one of: ${PRIORITY_ORDER_VALUES.join(', ')}`
    );
  }
  return value as PriorityOrder;
}

export interface CLIOptions {
  tool: FixerTool | undefined;  // undefined = use PRR_TOOL env var or default
  toolModel: string | undefined;
  codexAddDir: string[];
  autoPush: boolean;
  keepWorkdir: boolean;
  maxFixIterations: number;
  maxPushIterations: number;
  maxStaleCycles: number;
  pollInterval: number;
  dryRun: boolean;
  noCommit: boolean;
  noPush: boolean;
  verbose: boolean;
  noBatch: boolean;
  reverify: boolean;
  maxContextChars: number;
  noBell: boolean;
  mergeBase: boolean;
  incrementalCommits: boolean;
  /** When true (default), make one commit per file when multiple issues fixed in one iteration. */
  commitPerFile: boolean;
  noHandoffPrompt: boolean;
  noAfterAction: boolean;
  /** Use legacy model rotation instead of smart LLM-based model selection */
  modelRotation: boolean;
  /** Don't sync lessons to CLAUDE.md (only use .prr/lessons.md) */
  noClaudeMd: boolean;
  /** Don't sync lessons to AGENTS.md */
  noAgentsMd: boolean;
  /** Cleanup mode: remove prr section from CLAUDE.md */
  cleanClaudeMd: boolean;
  /** Cleanup mode: remove prr section from AGENTS.md */
  cleanAgentsMd: boolean;
  /** Cleanup mode: remove state file from git */
  cleanState: boolean;
  /** Cleanup mode: run both cleanups */
  cleanAll: boolean;
  /** Disable distributed locking */
  noLock: boolean;
  /** Issue processing order */
  priorityOrder: PriorityOrder;
  /** Clear lock file and exit */
  clearLock: boolean;
  /** Check installed tools and exit */
  checkTools: boolean;
  /** Update all installed AI tools and exit */
  updateTools: boolean;
  /** Tidy lessons: re-normalize, deduplicate, prune garbage */
  tidyLessons: boolean;
  /** Before push, run LLM to predict likely new bot feedback (display only) */
  predictBots: boolean;
  /** If true, do not wait for bot re-review after push (use --no-wait-bot). Default is false (wait for bots). */
  noWaitBot: boolean;
  /** Run pill analysis on the output log when the run finishes. */
  pill: boolean;
  /** Post a short reply on each review thread when PRR fixes or dismisses an issue (opt-in). */
  replyToThreads: boolean;
  /** When replying to threads, also resolve the thread (collapse with checkmark). */
  resolveThreads: boolean;
  /** Post 👀 on inline review comments while working each issue (default on; throttled). */
  threadWorkingReactions: boolean;
  githubCacheDir?: string;
  githubCacheNotOlderThan?: string;
}

export interface ParsedArgs {
  prUrl: string;
  options: CLIOptions;
}

function parseIntOrExit(value: string, optionLabel: string): number {
  const parsed = parseInt(value, 10);
  if (Number.isNaN(parsed)) {
    console.error(chalk.red(`Invalid numeric option ${optionLabel}: "${value}"`));
    process.exit(1);
  }
  return parsed;
}

const CAT_BANNER = `
    /\\_____/\\
    /  o   o  \\
  ( ==  ^  == )
   )         (
  (           )
 ( (  )   (  ) )
(__(__)___(__)__)

  ${chalk.cyan.bold('prr')} ${chalk.gray('v1.0.0')}
  ${chalk.dim("sits on your PR and won't get up until it's ready")}
`;

export function createCLI(): Command {
  const program = new Command();
  const collectCodexDir = (value: string, previous: string[] = []): string[] => {
    previous.push(value);
    return previous;
  };

  program
    .name('prr')
    .description('Automatically resolve PR review comments')
    .version(CAT_BANNER, '-V, --version', 'output the version number')
    .argument('[pr-url]', 'GitHub PR URL (e.g., https://github.com/owner/repo/pull/123 or owner/repo#123)')
    .option('-t, --tool <tool>', 'LLM tool to use for fixing (elizacloud, auto, cursor, opencode, claude-code, aider, codex, gemini, junie, goose, openhands, llm-api)')
    .option('-m, --model <model>', 'Model for fixer tool (e.g., claude-4-opus-thinking, claude-4-sonnet-thinking, o3)', (value) => {
      validateModelName(value);
      return value;
    })
    .option('--codex-add-dir <dir>', 'Additional writable directory for Codex (repeatable)', collectCodexDir, [])
    .option('--auto-push', 'Push and wait for bot re-review in a loop (full automation)', true)
    .option('--no-auto-push', 'Disable auto-push (just push once)')
    .option('--keep-workdir', 'Keep work directory after completion', true)
    .option('--max-fix-iterations <n>', 'Maximum fix iterations per push cycle (0 = unlimited)', '0')
    .option('--max-push-iterations <n>', 'Maximum push/re-review cycles (0 = unlimited)', '0')
    .option('--max-stale-cycles <n>', 'Bail out after N complete tool/model cycles with zero progress (default: 1)', '1')
    .option('--poll-interval <seconds>', 'Seconds to wait for bot re-review (auto-push mode)', '120')
    .option('--no-wait-bot', 'Do not wait for bot re-review after push; exit and pick up new comments on next run', false)
    .option('--dry-run', 'Show unresolved issues without fixing', false)
    .option('--no-commit', 'Make changes but do not commit (for testing)')
    .option('--no-push', 'Commit but do not push')
    .option('-v, --verbose', 'Verbose debug output', true)
    .option('--no-batch', 'Disable batched LLM calls (slower, but more reliable for complex issues)')
    .option('--reverify', 'Ignore verification cache, re-check all "fixed" issues from scratch', false)
    .option('--max-context <chars>', 'Max characters per LLM batch (default: 400000)', '400000')
    .option('--no-bell', 'Disable terminal bell on completion')
    .option('--incremental-commits', 'Commit after each fix iteration (default: true)', true)
    .option('--no-incremental-commits', 'Batch all fixes into single commit at end')
    .option('--commit-per-file', 'One commit per file when multiple issues fixed in one iteration (default: true)', true)
    .option('--no-commit-per-file', 'Single commit per iteration even when multiple files changed')
    .option('--merge-base', 'Auto-merge base branch (main/master) when conflicts detected (default: true)', true)
    .option('--no-merge-base', 'Skip auto-merging base branch even if conflicts exist')
    .option('--no-handoff-prompt', 'Disable developer handoff prompt in final output')
    .option('--no-after-action', 'Disable after action report in final output')
    .option('--model-rotation', 'Use legacy model rotation instead of smart LLM-based model selection', false)
    .option('--no-claude-md', 'Don\'t sync lessons to CLAUDE.md (only use .prr/lessons.md)')
    .option('--no-agents-md', 'Don\'t sync lessons to AGENTS.md')
    .option('--priority-order <order>', 'Issue processing order: important (default), important-asc, easy, easy-asc, newest, oldest, none', validatePriorityOrder, 'important')
    // Cleanup-only modes (run and exit)
    .option('--clean-claude-md', 'Remove prr section from CLAUDE.md (or delete if only prr content) and exit')
    .option('--clean-agents-md', 'Remove prr section from AGENTS.md (or delete if only prr content) and exit')
    .option('--clean-state', 'Remove .pr-resolver-state.json from git tracking and exit')
    .option('--clean-all', 'Run all cleanup modes (CLAUDE.md, AGENTS.md, state) and exit')
    // Distributed locking for multi-instance coordination
    .option('--no-lock', 'Disable distributed locking (allow parallel instances on same PR)')
    .option('--clear-lock', 'Clear the lock file and exit (use if a previous instance crashed)')
    // Tool/version checking
    .option('--check-tools', 'Check installed AI coding tools and show upgrade instructions, then exit')
    .option('--update-tools', 'Update all installed AI coding tools to latest versions, then exit')
    .option('--tidy-lessons', 'Clean up lessons: re-normalize, deduplicate, remove garbage entries, then exit')
    .option('--predict-bots', 'Before push, predict likely new bot feedback via LLM (display only)', true)
    .option('--no-predict-bots', 'Disable bot prediction (skip extra LLM call before push)')
    .option('--pill', 'Run pill analysis on the output log when the run finishes', false)
    .option('--reply-to-threads', 'Post a short reply on each review thread when PRR fixes or dismisses an issue', false)
    .option('--no-reply-to-threads', 'Do not post replies on review threads (default)')
    .option(
      '--resolve-threads',
      'When using thread replies, also resolve review threads (collapse with checkmark). Default: on whenever replies are enabled.',
      true,
    )
    .option('--no-resolve-threads', 'Leave review threads open after replying (opt out of default resolve)')
    .option(
      '--thread-working-reactions',
      'Post 👀 on inline PR review comments while PRR works each issue (REST; throttled + deduped; see docs/THREAD-REPLIES.md). Default: on — mirrors common bot "looking" signals without requiring --reply-to-threads.',
      true,
    )
    .option(
      '--no-thread-working-reactions',
      'Disable 👀 reactions (use on token-tight CI or when REST budget matters; same as PRR_THREAD_WORKING_REACTIONS=0)',
    )
    .option('--github-cache-dir <dir>', 'Enable GitHub getter cache in this directory (same as PRR_GITHUB_CACHE_DIR)')
    .option(
      '--github-cache-not-older-than <duration>',
      'Max cache age (e.g. 5m, 1h, or milliseconds). Default 5m when the cache dir is set.',
    );

  return program;
}

// Validate model name to prevent command injection
function validateModelName(model: string | undefined): string | undefined {
  if (!model) return undefined;
  
  if (!isValidModelName(model)) {
    console.error(chalk.red(`Invalid model name: "${model}"`));
    console.error(chalk.gray('Model names can only contain letters, numbers, hyphens, underscores, dots, and forward slashes.'));
    process.exit(1);
  }
  
  return model;
}

export function parseArgs(program: Command): ParsedArgs {
  program.parse();

  const args = program.args;
  const opts = program.opts();

  // PR URL is optional for --check-tools, --update-tools, --tidy-lessons, and local cleanup/lock modes
  const noUrlNeeded = opts.checkTools || opts.updateTools || opts.tidyLessons ||
    opts.cleanClaudeMd || opts.cleanAgentsMd || opts.cleanState || opts.cleanAll || opts.clearLock;
  if (args.length === 0 && !noUrlNeeded) {
    program.help();
    process.exit(1);
  }

  // Model name already validated by option parser
  const toolModel = opts.model;
  
  // Tool is optional - if not specified, resolver will use PRR_TOOL env var or default
  const validatedTool = opts.tool ? validateTool(opts.tool) : undefined;
  
  // WHY this pattern: Commander.js handles --no-X specially.
  // It does NOT create opts.noX = true.
  // Instead, it creates opts.X with default true, set to false when --no-X is passed.
  // 
  // Example:
  //   .option('--no-commit', 'description')  // No default needed
  //   - User runs: prr <url>          -> opts.commit = true  (Commander default)
  //   - User runs: prr <url> --no-commit -> opts.commit = false
  //
  // So: noCommit = !opts.commit
  //   - !true = false  (user wants commits - default behavior)
  //   - !false = true  (user passed --no-commit)
  //
  // This is non-obvious and caused bugs. See DEVELOPMENT.md for details.
  return {
    prUrl: args[0] || '',  // Empty string for --check-tools mode
    options: {
      tool: validatedTool,
      toolModel,
      codexAddDir: opts.codexAddDir ?? [],
      autoPush: opts.autoPush ?? true,        // Default: full automation
      keepWorkdir: opts.keepWorkdir ?? true,
      maxFixIterations: parseIntOrExit(opts.maxFixIterations, '--max-fix-iterations'),
      maxPushIterations: parseIntOrExit(opts.maxPushIterations, '--max-push-iterations'),
      maxStaleCycles: parseIntOrExit(opts.maxStaleCycles, '--max-stale-cycles'),
      pollInterval: parseIntOrExit(opts.pollInterval, '--poll-interval'),
      dryRun: opts.dryRun,
      noCommit: !opts.commit,                 // --no-commit sets opts.commit=false
      noPush: !opts.push,                     // --no-push sets opts.push=false
      verbose: opts.verbose ?? true,
      noBatch: !opts.batch,                   // --no-batch sets opts.batch=false
      reverify: opts.reverify ?? false,
      maxContextChars: parseIntOrExit(opts.maxContext, '--max-context'),
      noBell: !opts.bell,                     // --no-bell sets opts.bell=false
      incrementalCommits: opts.incrementalCommits ?? true,  // Default: true
      commitPerFile: opts.commitPerFile ?? true,            // Default: one commit per file when multiple fixes
      mergeBase: opts.mergeBase ?? true,      // Default: auto-merge base branch when conflicts exist
      noHandoffPrompt: !opts.handoffPrompt,   // --no-handoff-prompt sets opts.handoffPrompt=false
      noAfterAction: !opts.afterAction,       // --no-after-action sets opts.afterAction=false
      modelRotation: opts.modelRotation ?? false,  // Default: use smart model selection
      noClaudeMd: !opts.claudeMd,             // --no-claude-md sets opts.claudeMd=false
      noAgentsMd: !opts.agentsMd,             // --no-agents-md sets opts.agentsMd=false
      priorityOrder: validatePriorityOrder(opts.priorityOrder ?? 'important'),
      // Cleanup modes
      cleanClaudeMd: opts.cleanClaudeMd ?? false,
      cleanAgentsMd: opts.cleanAgentsMd ?? false,
      cleanState: opts.cleanState ?? false,
      cleanAll: opts.cleanAll ?? false,
      // Distributed locking
      noLock: !opts.lock,           // --no-lock sets opts.lock=false
      clearLock: opts.clearLock ?? false,
      // Tool checking
      checkTools: opts.checkTools ?? false,
      updateTools: opts.updateTools ?? false,
      tidyLessons: opts.tidyLessons ?? false,
      predictBots: opts.predictBots ?? true,
      // Default: wait for bot re-review after push; pass --no-wait-bot to exit without waiting
      noWaitBot: opts.noWaitBot === true,
      pill: opts.pill ?? false,
      replyToThreads: opts.replyToThreads === true || process.env.PRR_REPLY_TO_THREADS === 'true',
      // When thread replies are on, resolve threads by default (GitHub “job” includes closing conversations).
      // Opt out: `--no-resolve-threads` or `PRR_RESOLVE_THREADS=0` / `false` / `off`.
      resolveThreads: (() => {
        const reply =
          opts.replyToThreads === true || process.env.PRR_REPLY_TO_THREADS === 'true';
        if (!reply) return false;
        const envR = process.env.PRR_RESOLVE_THREADS?.trim().toLowerCase();
        if (envR === '0' || envR === 'false' || envR === 'off') return false;
        return opts.resolveThreads !== false;
      })(),
      threadWorkingReactions: (() => {
        const envT = process.env.PRR_THREAD_WORKING_REACTIONS?.trim().toLowerCase();
        if (envT === '0' || envT === 'false' || envT === 'off') return false;
        return opts.threadWorkingReactions !== false;
      })(),
      githubCacheDir: opts.githubCacheDir ? String(opts.githubCacheDir) : undefined,
      githubCacheNotOlderThan: opts.githubCacheNotOlderThan
        ? String(opts.githubCacheNotOlderThan)
        : undefined,
    },
  };
}
