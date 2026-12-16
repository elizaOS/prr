/**
 * Run setup phase: workdir, clone, state, recovery, and base merge.
 *
 * WHY this order: We clone first so we have a repo to recover state from;
 * then ensure .pr-resolver-state.json is in .gitignore so we don't commit it;
 * then recover verification state from git log (prr-fix markers); then check
 * remote and merge base so the fix loop runs against an up-to-date tree. WHY
 * recover verification before merge: So we know which comments are already
 * verified and don't re-analyze them; merge may add conflicts but doesn't
 * change which comments we've already fixed. Fork PRs: prefetch **`upstream/<base>`** before
 * recovery so **`scanCommittedFixes`** can use the same base as GitHub.
 */

import type { Ora } from 'ora';
import { simpleGit, type SimpleGit } from 'simple-git';
import type { Config } from '../../../shared/config.js';
import { ensureFreshGithubToken } from '../../../shared/github/resolve-token.js';
import type { CLIOptions } from '../cli.js';
import type { PRInfo } from '../github/types.js';
import type { GitHubAPI } from '../github/api.js';
import type { StateContext } from '../state/state-context.js';
import type { LessonsContext, LessonsSyncTarget } from '../state/lessons-context.js';
import type { LockConfig } from '../state/lock-functions.js';
import type { ReviewComment } from '../github/types.js';
import type { Runner } from '../../../shared/runners/types.js';
import chalk from 'chalk';
import { githubPrSaysNotMergeable } from '../github/pr-mergeable.js';
import { debug, debugStep, warn } from '../../../shared/logger.js';
import * as LessonsAPI from '../state/lessons-index.js';
import * as ResolverProc from '../resolver-proc.js';
import * as State from '../state/state-core.js';
import { setPhase } from '../state/state-context.js';
import { resolveConflictsWithLLM as resolveConflictsImpl } from '../git/git-conflict-resolve.js';
import { LLMClient } from '../llm/client.js';
import {
  ensureForkBaseRemote,
  fetchRemoteBranch,
  FORK_PR_BASE_REMOTE,
} from '../../../shared/git/git-clone-index.js';

function isEnvTruthy(key: string): boolean {
  const v = process.env[key]?.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/**
 * Execute complete setup phase
 * 
 * WORKFLOW:
 * 1. Check CodeRabbit status
 * 2. Setup workdir and initialize managers
 * 3. Setup runner (detect or use specified)
 * 4. Restore tool/model rotation state
 * 5. Clone or update repository
 * 6. Ensure state file in .gitignore
 * 7. Recover verification state from git
 * 8. Check and sync with remote
 * 9. Merge base branch if needed
 * 
 * @returns Setup results and git instance
 */
export async function executeSetupPhase(
  config: Config,
  options: CLIOptions,
  owner: string,
  repo: string,
  number: number,
  prInfo: PRInfo,
  github: GitHubAPI,
  spinner: Ora,
  setupRunner: () => Promise<Runner>,
  ensureStateFileIgnored: (workdir: string) => Promise<void>,
  resolveConflictsWithLLM: (git: SimpleGit, files: string[], source: string) => Promise<{ success: boolean; remainingConflicts: string[] }>,
  getRotationContext: () => any,
  getCurrentModel: () => string | undefined,
  /** Called as soon as workdir and stateContext exist so resolver can be synced before clone. Pill #4: interrupt during clone then persists state for resume. */
  onManagersReady?: (workdir: string, stateContext: StateContext) => void
): Promise<{
  workdir: string;
  stateContext: StateContext;
  lessonsContext: LessonsContext;
  lockConfig: LockConfig;
  runner: Runner;
  runners: Runner[];
  currentRunnerIndex: number;
  modelIndices: Map<string, number>;
  git: SimpleGit;
  shouldExit: boolean;
  exitReason?: string;
  exitDetails?: string;
  codeRabbitTriggered?: boolean;
  /** Cached CodeRabbit mode from first check (avoids re-detection and double trigger messaging). */
  codeRabbitMode?: string;
  /** Comments already fetched during CodeRabbit polling — avoids redundant API call */
  prefetchedComments?: ReviewComment[];
}> {
  await ensureFreshGithubToken(config, { owner, repo });

  // Check CodeRabbit status
  debugStep('CHECKING CODERABBIT STATUS');
  const crStatus = await ResolverProc.checkCodeRabbitStatus(github, owner, repo, number, prInfo.branch, prInfo.headSha, spinner, options.noWaitBot);
  const codeRabbitTriggered = crStatus.triggered;
  const codeRabbitMode = crStatus.codeRabbitMode;
  
  // Setup workdir and managers
  const managers = await ResolverProc.setupWorkdirAndManagers(config, options, owner, repo, number, prInfo);
  const { workdir, stateContext, lessonsContext, lockConfig } = managers;
  if (!stateContext.state) {
    throw new Error('State not initialized after setupWorkdirAndManagers');
  }
  const state = stateContext.state;
  stateContext.staleBotInlineReviewVsHead = crStatus.staleInlineReviewVsHead;
  onManagersReady?.(workdir, stateContext);

  // Setup runner
  debugStep('SETTING UP RUNNERS');
  const runner = await setupRunner();
  debug('Using runner', runner.name);
  
  // Restore tool/model rotation state
  const ctx = getRotationContext();
  const rotationState = ResolverProc.restoreRunnerRotationState(stateContext, ctx.runners, ctx.modelIndices, getCurrentModel);
  let currentRunnerIndex = ctx.currentRunnerIndex;
  let resolvedRunner = runner;
  if (rotationState.runner) {
    currentRunnerIndex = rotationState.runnerIndex;
    resolvedRunner = rotationState.runner;
  }

  // Optional hard stop before clone when bot inline review is behind PR HEAD (pill: CodeRabbit SHA mismatch).
  if (isEnvTruthy('PRR_EXIT_ON_STALE_BOT_REVIEW') && crStatus.staleInlineReviewVsHead) {
    const gitStub = simpleGit(workdir);
    return {
      workdir,
      stateContext,
      lessonsContext,
      lockConfig,
      runner: resolvedRunner,
      runners: ctx.runners,
      currentRunnerIndex,
      modelIndices: ctx.modelIndices,
      git: gitStub,
      shouldExit: true,
      exitReason: 'stale_bot_review',
      exitDetails:
        'Bot review targets an older commit than PR HEAD (inline comments may be stale). Wait for CodeRabbit to re-review, or unset PRR_EXIT_ON_STALE_BOT_REVIEW to proceed.',
      codeRabbitTriggered,
      codeRabbitMode,
      prefetchedComments: crStatus.prefetchedComments,
    };
  }

  const githubSaysNotMergeable = githubPrSaysNotMergeable(prInfo);
  if (
    isEnvTruthy('PRR_EXIT_ON_UNMERGEABLE') &&
    githubSaysNotMergeable &&
    !options.mergeBase
  ) {
    const gitStub = simpleGit(workdir);
    const ms = prInfo.mergeableState ?? '(unset)';
    const mb = prInfo.mergeable === null || prInfo.mergeable === undefined ? 'unknown' : String(prInfo.mergeable);
    return {
      workdir,
      stateContext,
      lessonsContext,
      lockConfig,
      runner: resolvedRunner,
      runners: ctx.runners,
      currentRunnerIndex,
      modelIndices: ctx.modelIndices,
      git: gitStub,
      shouldExit: true,
      exitReason: 'github_unmergeable',
      exitDetails: `GitHub reports mergeable=${mb}, mergeableState=${ms}. Resolve conflicts or pass --merge-base, or unset PRR_EXIT_ON_UNMERGEABLE to run anyway.`,
      codeRabbitTriggered,
      codeRabbitMode,
      prefetchedComments: crStatus.prefetchedComments,
    };
  }

  // Clone or update repo (set phase so interrupt during clone persists for resume — pill-output #4)
  setPhase(stateContext, 'cloning');
  const hasVerifiedFixes = state.verifiedFixed.length > 0;
  const git = await ResolverProc.cloneOrUpdateRepository(prInfo, workdir, config.githubToken, hasVerifiedFixes, spinner, github);
  setPhase(stateContext, 'setup');

  if (githubSaysNotMergeable) {
    const mb = prInfo.mergeable === null || prInfo.mergeable === undefined ? 'unknown' : String(prInfo.mergeable);
    const ms = prInfo.mergeableState ?? '(unset)';
    if (!options.mergeBase) {
      warn(
        `GitHub reports this PR is not cleanly mergeable (mergeable: ${mb}, state: ${ms}). ` +
          `PRR will still run; use --merge-base (default) to integrate the PR base, or set PRR_EXIT_ON_UNMERGEABLE=1 to exit before clone.`,
      );
      console.log(
        chalk.yellow.bold('\n  GitHub: PR not cleanly mergeable ') +
          chalk.yellow(`(mergeable=${mb}, mergeableState=${ms}) with --no-merge-base`) +
          chalk.gray('\n     Review anchors may not match what GitHub will merge. Prefer removing --no-merge-base unless you intend to fix without base integration.\n'),
      );
    } else {
      warn(
        `GitHub reports this PR is not cleanly mergeable (mergeable: ${mb}, state: ${ms}) — PRR will still merge/sync locally; the API may stay dirty until conflicts are resolved and pushed.`,
      );
      console.log(
        chalk.yellow(
          `\n  GitHub: PR not cleanly mergeable (mergeable=${mb}, state=${ms}) — continuing with base merge enabled.`,
        ),
      );
      console.log(
        chalk.gray(
          '     If this persists across push iterations, resolve base conflicts or check latent merge probes in the log (Cycle 80: merge noise / wasted fix cycles).\n',
        ),
      );
    }
  }

  // Re-detect sync target existence so we don't delete repo-owned CLAUDE.md/AGENTS.md at final cleanup.
  // WHY: setWorkdir runs before clone, so on first run the workdir was empty and we recorded "didn't exist".
  // After clone, those files may exist in the repo; refresh state so cleanup only removes files we created.
  LessonsAPI.Detect.autoDetectSyncTargets(lessonsContext);

  // When we preserved the workdir, disk state may show CLAUDE.md missing (deleted by a prior run's cleanup).
  // Override from git HEAD so we don't delete a file that exists in the repo.
  if (hasVerifiedFixes) {
    const headPaths: Array<[string, LessonsSyncTarget]> = [
      ['CLAUDE.md', 'claude-md'],
      ['AGENTS.md', 'agents-md'],
      ['CONVENTIONS.md', 'conventions-md'],
    ];
    for (const [path, target] of headPaths) {
      try {
        const out = await git.raw(['ls-tree', 'HEAD', '--', path]);
        if (out.trim().length > 0) lessonsContext.originalSyncTargetState.set(target, true);
      } catch {
        // Path not in HEAD — leave state from autoDetectSyncTargets
      }
    }
  }

  // Ensure state file is in .gitignore
  await ensureStateFileIgnored(workdir);

  // Recover verification state from git history (fork PRs: fetch upstream base so `prr-fix:` scan uses same merge base as GitHub)
  if (prInfo.baseRepoCloneUrl?.trim()) {
    await ensureForkBaseRemote(git, prInfo.baseRepoCloneUrl.trim());
    try {
      await fetchRemoteBranch(git, FORK_PR_BASE_REMOTE, prInfo.baseBranch, {
        githubToken: config.githubToken,
      });
    } catch (err) {
      debug('Pre-recovery upstream fetch failed; prr-fix scan may fall back to origin/<base>', {
        baseBranch: prInfo.baseBranch,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  await ResolverProc.recoverVerificationState(git, prInfo.branch, stateContext, workdir, {
    prBaseBranch: prInfo.baseBranch,
    useUpstreamPrBaseForGitRecovery: Boolean(prInfo.baseRepoCloneUrl?.trim()),
  });

  // Create conflict resolution wrapper with setup phase context
  // WHY: During setup, resolver's workdir/runner are not set yet, so we need to
  // create a callback that captures the setup phase's workdir and runner
  const resolveConflictsInSetup = async (git: SimpleGit, files: string[], source: string) => {
    const llm = new LLMClient(config);
    const partialResolutions = stateContext.state
      ? {
          get: () => stateContext.state!.partialConflictResolutions ?? {},
          add: (file: string, content: string) => {
            if (!stateContext.state) return;
            stateContext.state.partialConflictResolutions = stateContext.state.partialConflictResolutions ?? {};
            stateContext.state.partialConflictResolutions[file] = content;
          },
          remove: (file: string) => {
            if (stateContext.state?.partialConflictResolutions) delete stateContext.state.partialConflictResolutions[file];
          },
        }
      : undefined;
    return resolveConflictsImpl(git, files, source, workdir, config, llm, resolvedRunner, getCurrentModel, partialResolutions);
  };

  const clearPartialResolutionsOnMergeSuccess = (): void => {
    if (stateContext.state) {
      stateContext.state.partialConflictResolutions = {};
      stateContext.state.partialConflictSavedOriginBaseSha = undefined;
    }
  };

  // Check for conflicts and sync with remote (pass token so fetch does not prompt for password)
  const syncResult = await ResolverProc.checkAndSyncWithRemote(
    git,
    prInfo.branch,
    spinner,
    resolveConflictsInSetup,
    config.githubToken,
    options.noPush,
    prInfo.baseBranch,
    prInfo.baseRepoCloneUrl,
  );
  if (!syncResult.success) {
    return {
      workdir, stateContext, lessonsContext, lockConfig, runner: resolvedRunner, runners: ctx.runners, currentRunnerIndex, modelIndices: ctx.modelIndices, git,
      shouldExit: true,
      exitReason: 'sync_failed',
      exitDetails: 'Failed to sync with remote',
    };
  }

  // Check and merge base branch (pass githubToken so merge-commit push uses same auth as fix push)
  const mergeResult = await ResolverProc.checkAndMergeBaseBranch(
    git,
    prInfo,
    options,
    spinner,
    resolveConflictsInSetup,
    config.githubToken,
    github,
    clearPartialResolutionsOnMergeSuccess,
    stateContext,
  );
  if (!mergeResult.success) {
    // Persist state so partial conflict resolutions (if any) are saved for the next run
    await State.saveState(stateContext);
    return {
      workdir, stateContext, lessonsContext, lockConfig, runner: resolvedRunner, runners: ctx.runners, currentRunnerIndex, modelIndices: ctx.modelIndices, git,
      shouldExit: true,
      exitReason: mergeResult.exitReason,
      exitDetails: mergeResult.exitDetails,
    };
  }

  return {
    workdir, stateContext, lessonsContext, lockConfig, runner: resolvedRunner, runners: ctx.runners, currentRunnerIndex, modelIndices: ctx.modelIndices, git,
    shouldExit: false,
    codeRabbitTriggered,
    codeRabbitMode,
    prefetchedComments: crStatus.prefetchedComments,
  };
}
