/**
 * Push iteration loop
 * 
 * Execute single push iteration:
 * 1. Process comments and prepare fix loop
 * 2. Run fix iterations until all fixed or max iterations
 * 3. Commit and push if changes
 */

import chalk from 'chalk';
import type { Ora } from 'ora';
import type { SimpleGit } from 'simple-git';
import type { Config } from '../../../shared/config.js';
import { ensureFreshGithubToken } from '../../../shared/github/resolve-token.js';
import type { CLIOptions } from '../cli.js';
import type { ReviewComment, PRInfo } from '../github/types.js';
import { applyFreshPrInfoFromRest, githubPrSaysNotMergeable } from '../github/pr-mergeable.js';
import { getIssuePrimaryPath, type UnresolvedIssue } from '../analyzer/types.js';
import type { Runner } from '../../../shared/runners/types.js';
import type { GitHubAPI } from '../github/api.js';
import type { StateContext } from '../state/state-context.js';
import { setPhase } from '../state/state-context.js';
import * as State from '../state/state-core.js';
import * as Verification from '../state/state-verification.js';
import * as Dismissed from '../state/state-dismissed.js';
import * as CommentStatusAPI from '../state/state-comment-status.js';
import * as Iterations from '../state/state-iterations.js';
import * as Lessons from '../state/state-lessons.js';
import * as Performance from '../state/state-performance.js';
import type { LessonsContext } from '../state/lessons-context.js';
import type { LLMClient } from '../llm/client.js';
import { hasChanges } from '../../../shared/git/git-clone-index.js';
import { formatNumber, debugStep, startTimer, endTimer, debug, warn } from '../../../shared/logger.js';
import {
  COULD_NOT_INJECT_CREATE_FILE_THRESHOLD,
  COULD_NOT_INJECT_DISMISS_THRESHOLD,
  DELETE_ENTIRELY_DISMISS_THRESHOLD,
  getDiminishingReturnsIterationThreshold,
} from '../../../shared/constants.js';
import { maybeResetSessionSkippedModelsAfterFixIteration } from '../models/rotation.js';
import * as ResolverProc from '../resolver-proc.js';
import * as Bailout from '../state/state-bailout.js';
import * as LessonsAPI from '../state/lessons-index.js';
import { assessSolvability, recheckSolvability } from './helpers/solvability.js';
import type { FindUnresolvedIssuesOptions } from './issue-analysis.js';
import {
  dismissDuplicateClusterFromComments,
  getClusterIdsAccountedOnState,
  resolveEffectiveDuplicateMapForComments,
} from './issue-analysis-dedup.js';
import { looksLikeCreateFileIssue } from './utils.js';

/** Git and GitHub context for a push iteration */
export interface PushIterationGitContext {
  git: SimpleGit;
  github: GitHubAPI;
  owner: string;
  repo: string;
  number: number;
  workdir: string;
}

/** Mutable iteration state tracked across push iterations */
export interface PushIterationState {
  pushIteration: number;
  maxPushIterations: number;
  rapidFailureCount: number;
  lastFailureTime: number;
  consecutiveFailures: number;
  modelFailuresInCycle: number;
  progressThisCycle: number;
  expectedBotResponseTime: Date | null;
}

/** Contextual objects passed through the push iteration */
export interface PushIterationContexts {
  prInfo: PRInfo;
  stateContext: StateContext;
  lessonsContext: LessonsContext;
  finalUnresolvedIssues: UnresolvedIssue[];
  finalComments: ReviewComment[];
  /** Mutation refs for cross-iteration state */
  prInfoRef: { current: PRInfo };
  finalUnresolvedIssuesRef: { current: UnresolvedIssue[] };
  finalCommentsRef: { current: ReviewComment[] };
  expectedBotResponseTimeRef: { current: Date | null };
  /**
   * Comments already fetched during setup phase (e.g., CodeRabbit polling).
   * WHY: Avoids redundant GitHub API fetch (~3s, 3 pages) when the same data
   * was already retrieved. Consumed once on first push iteration, then cleared.
   */
  prefetchedComments?: ReviewComment[];
  /** CodeRabbit mode from setup so post-push trigger reuses it (avoids manual→unknown flip). */
  codeRabbitMode?: string;
  /**
   * Cache of last analysis result (comment IDs + headSha + file hashes → unresolved, duplicateMap).
   * When comment set and file content for comment paths unchanged, reuse to skip expensive findUnresolvedIssues (output.log audit).
   */
  lastAnalysisCacheRef?: {
    current: {
      commentCount: number;
      headSha: string;
      commentIds?: string;
      fileHashesKeyDigest?: string;
      unresolvedIssues: UnresolvedIssue[];
      comments: ReviewComment[];
      duplicateMap: Map<string, string[]>;
      changedFiles?: string[];
      blastRadiusPaths?: string[];
    } | null;
  };
  /** Thread IDs we have already replied to this run (one reply per thread). */
  repliedThreadIds: Set<string>;
}

/** Callback functions used during push iteration */
export interface PushIterationCallbacks {
  findUnresolvedIssues: (comments: ReviewComment[], totalCount: number, options?: FindUnresolvedIssuesOptions) => Promise<{
    unresolved: UnresolvedIssue[];
    recommendedModels?: string[];
    recommendedModelIndex: number;
    modelRecommendationReasoning?: string;
    duplicateMap: Map<string, string[]>;
  }>;
  resolveConflictsWithLLM: (git: SimpleGit, files: string[], source: string) => Promise<{ success: boolean; remainingConflicts: string[] }>;
  getCodeSnippet: (path: string, line: number | null, commentBody?: string) => Promise<string>;
  printUnresolvedIssues: (issues: UnresolvedIssue[]) => void;
  getCurrentModel: () => string | undefined;
  getRunner: () => Runner;
  parseNoChangesExplanation: (output: string) => string | null;
  trySingleIssueFix: (
    issues: UnresolvedIssue[],
    git: SimpleGit,
    verifiedThisSession?: Set<string>,
    comments?: ReviewComment[],
  ) => Promise<boolean>;
  tryRotation: (failureErrorType?: string) => boolean;
  tryDirectLLMFix: (
    issues: UnresolvedIssue[],
    git: SimpleGit,
    verifiedThisSession?: Set<string>,
    comments?: ReviewComment[],
  ) => Promise<boolean>;
  executeBailOut: (issues: UnresolvedIssue[], comments: ReviewComment[]) => Promise<void>;
  /** Called when a runner fails with tool_config (e.g. unknown option) so it's skipped for rest of run */
  onDisableRunner?: (runnerName: string) => void;
  /** Reset model rotation to first model for this push iteration. Call when pushIteration > 1. */
  resetRotationToFirstModel?: () => void;
  checkForNewBotReviews: (owner: string, repo: string, number: number, existingIds: Set<string>, headSha?: string) => Promise<{ newComments: ReviewComment[]; message: string } | null>;
  calculateExpectedBotResponseTime: (lastCommitTime: Date) => Date | null;
  waitForBotReviews: (owner: string, repo: string, number: number, sha: string) => Promise<void>;
  /** Post 👀 on inline review comments before batch fixer work (optional). */
  notifyThreadWorking?: (issues: UnresolvedIssue[]) => Promise<void>;
}

/** Service dependencies for push iteration */
export interface PushIterationServices {
  llm: LLMClient;
  options: CLIOptions;
  config: Config;
  spinner: Ora;
  runner: Runner;
}

/**
 * Execute single push iteration
 * 
 * WORKFLOW:
 * 1. Process comments and prepare fix loop
 * 2. Initialize fix loop state
 * 3. While not all fixed and under max iterations:
 *    - Run pre-iteration checks
 *    - Execute fix iteration
 *    - Verify fixes
 *    - Handle iteration cleanup
 *    - Post-verification handling (rotation if needed)
 * 4. Commit and push if changes exist
 * 
 * @returns Exit control flow
 */
export async function executePushIteration(
  gitCtx: PushIterationGitContext,
  iterState: PushIterationState,
  contexts: PushIterationContexts,
  callbacks: PushIterationCallbacks,
  services: PushIterationServices
): Promise<{
  shouldBreak: boolean;
  exitReason?: string;
  exitDetails?: string;
  updatedRapidFailureCount: number;
  updatedLastFailureTime: number;
  updatedConsecutiveFailures: number;
  updatedModelFailuresInCycle: number;
  updatedProgressThisCycle: number;
  updatedHeadSha?: string;
  /** True when this iteration created a commit (with ≥1 file).
   * WHY: Orchestrator counts consecutive iterations with no commit and exits after 3 to avoid infinite loop when fixer produces no real changes. */
  committedThisIteration?: boolean;
}> {
  // Destructure parameter objects for local use
  const { git, github, owner, repo, number, workdir } = gitCtx;
  let { rapidFailureCount, lastFailureTime, consecutiveFailures, modelFailuresInCycle, progressThisCycle } = iterState;
  const { pushIteration, maxPushIterations } = iterState;
  const { prInfo, stateContext, lessonsContext } = contexts;
  const { prInfoRef, finalUnresolvedIssuesRef, finalCommentsRef, expectedBotResponseTimeRef } = contexts;
  const {
    findUnresolvedIssues, resolveConflictsWithLLM, getCodeSnippet, printUnresolvedIssues,
    getCurrentModel, getRunner, parseNoChangesExplanation, trySingleIssueFix, tryRotation,
    tryDirectLLMFix, executeBailOut, checkForNewBotReviews, calculateExpectedBotResponseTime, waitForBotReviews,
    notifyThreadWorking,
  } = callbacks;
  const { llm, options, config, spinner } = services;

  await ensureFreshGithubToken(config, { owner, repo });

  function envExitOnUnmergeable(): boolean {
    const v = process.env.PRR_EXIT_ON_UNMERGEABLE?.trim().toLowerCase();
    return v === '1' || v === 'true' || v === 'yes' || v === 'on';
  }

  // Refresh mergeable / head from GitHub so push iterations see current API state (Cycle 80).
  try {
    const freshPr = await github.getPRInfo(owner, repo, number);
    applyFreshPrInfoFromRest(prInfoRef.current, freshPr);
  } catch (err) {
    warn(
      `Could not refresh PR from GitHub (mergeable state may be stale): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const pr = prInfoRef.current;
  if (envExitOnUnmergeable() && !options.mergeBase && githubPrSaysNotMergeable(pr)) {
    const ms = pr.mergeableState ?? '(unset)';
    const mb = pr.mergeable === null || pr.mergeable === undefined ? 'unknown' : String(pr.mergeable);
    return {
      shouldBreak: true,
      exitReason: 'github_unmergeable',
      exitDetails: `GitHub reports mergeable=${mb}, mergeableState=${ms}. Resolve conflicts, drop --no-merge-base to integrate base, or unset PRR_EXIT_ON_UNMERGEABLE.`,
      updatedRapidFailureCount: rapidFailureCount,
      updatedLastFailureTime: lastFailureTime,
      updatedConsecutiveFailures: consecutiveFailures,
      updatedModelFailuresInCycle: modelFailuresInCycle,
      updatedProgressThisCycle: progressThisCycle,
      committedThisIteration: false,
    };
  }
  if (githubPrSaysNotMergeable(pr)) {
    if (!options.mergeBase) {
      if (pushIteration > 1) {
        console.log(
          chalk.gray(
            `  GitHub still not mergeable (mergeable=${String(pr.mergeable)}, state=${pr.mergeableState ?? '(unset)'}) — push iteration ${formatNumber(pushIteration)}; omit ${chalk.white('--no-merge-base')} for default base integration, or ${chalk.white('PRR_EXIT_ON_UNMERGEABLE=1')} to exit.`,
          ),
        );
      }
    } else {
      stateContext.githubDirtyMergeBasePushCount = (stateContext.githubDirtyMergeBasePushCount ?? 0) + 1;
      const dirtyCount = stateContext.githubDirtyMergeBasePushCount;
      if (dirtyCount >= 3 && !stateContext.githubDirtyMergeBaseNudgePrinted) {
        stateContext.githubDirtyMergeBaseNudgePrinted = true;
        console.log(
          chalk.yellow(
            `\n  GitHub still reports not mergeable after ${formatNumber(dirtyCount)} push iteration(s) — fixes may churn until base conflicts are resolved and mergeable clears.`,
          ),
        );
        console.log(
          chalk.gray(
            '     Check latent merge / base-merge messages in output.log; resolve conflicts on GitHub or locally, then re-run.\n',
          ),
        );
      } else if (pushIteration > 1) {
        console.log(
          chalk.gray(
            `  GitHub mergeable=${String(pr.mergeable)}, state=${pr.mergeableState ?? '(unset)'} — push iteration ${formatNumber(pushIteration)} (${formatNumber(dirtyCount)} consecutive while API reports not mergeable)`,
          ),
        );
      }
    }
  } else {
    stateContext.githubDirtyMergeBasePushCount = 0;
  }

  if (options.autoPush && pushIteration > 1) {
    const iterLabel = maxPushIterations === Infinity ? `${pushIteration}` : `${pushIteration}/${maxPushIterations}`;
    console.log(chalk.blue(`\n--- Push iteration ${iterLabel} ---\n`));
    // WHY: Each push cycle should start with the first model in rotation, not wherever the previous cycle left off (often a model that had just 500'd or timed out).
    callbacks.resetRotationToFirstModel?.();
  }

  // Process comments and prepare fix loop.
  // Pass prefetched comments from setup phase to avoid redundant API call on first iteration.
  const prefetched = contexts.prefetchedComments;
  // Clear after first use — subsequent push iterations must fetch fresh data
  contexts.prefetchedComments = undefined;
  
  const loopResult = await ResolverProc.processCommentsAndPrepareFixLoop(
    git, github, owner, repo, number, prInfo, stateContext, lessonsContext, llm, options, config, workdir, spinner,
    findUnresolvedIssues, resolveConflictsWithLLM, getCodeSnippet, printUnresolvedIssues, prefetched,
    contexts.lastAnalysisCacheRef
  );
  
  const { comments, unresolvedIssues, duplicateMap, changedFiles: prChangedFiles } = loopResult;
  stateContext.prChangedFilesForRecovery = prChangedFiles;
  stateContext.duplicateMapForSession = duplicateMap;
  debug('Push iteration: comments processed', {
    pushIteration,
    commentCount: comments.length,
    unresolvedCount: unresolvedIssues.length,
    shouldBreak: loopResult.shouldBreak,
    exitReason: loopResult.exitReason,
    usedPrefetched: !!prefetched?.length,
  });

  const prevCommentCount = finalCommentsRef.current.length;
  if (pushIteration > 1 && comments.length > prevCommentCount) {
    const delta = comments.length - prevCommentCount;
    console.log(
      chalk.gray(
        `  Review comments grew from ${formatNumber(prevCommentCount)} to ${formatNumber(comments.length)} (+${formatNumber(delta)}); new threads are triaged with the current queue.`,
      ),
    );
  }

  if (loopResult.shouldBreak) {
    // Snapshot for AAR/remaining count (same as other exit paths); usually empty when breaking here (e.g. no comments).
    finalUnresolvedIssuesRef.current = [...unresolvedIssues];
    finalCommentsRef.current = [...comments];
    return {
      shouldBreak: true,
      exitReason: loopResult.exitReason,
      exitDetails: loopResult.exitDetails,
      updatedRapidFailureCount: rapidFailureCount,
      updatedLastFailureTime: lastFailureTime,
      updatedConsecutiveFailures: consecutiveFailures,
      updatedModelFailuresInCycle: modelFailuresInCycle,
      updatedProgressThisCycle: progressThisCycle,
      committedThisIteration: false,
    };
  }

  // Initialize fix loop
  // WHY effectiveMaxFixIterations: CLI documents default 0 as "unlimited". Raw 0 made fixIteration < 0
  // always false so the loop ran zero iterations (analysis-only with no fix attempts); we map 0/null to Infinity.
  const effectiveMaxFixIterations =
    (options.maxFixIterations == null || options.maxFixIterations === 0) ? Infinity : options.maxFixIterations;
  // WHY log string: JSON.stringify(Infinity) is null; log "unlimited" so debug output is clear (audit: logs showed effectiveMaxFixIterations: null).
  debug('Fix loop config', { pushIteration, maxFixIterations: options.maxFixIterations, effectiveMaxFixIterations: effectiveMaxFixIterations === Infinity ? 'unlimited' : effectiveMaxFixIterations, unresolvedCount: unresolvedIssues.length });
  const loopState = ResolverProc.initializeFixLoop(comments.map(c => c.id));
  let { fixIteration, allFixed, verifiedThisSession: initialVerifiedThisSession, alreadyCommitted, existingCommentIds } = loopState;

  // Persist verifiedThisSession across push iterations so RESULTS SUMMARY "N this session" is correct.
  // WHY: initializeFixLoop() creates a new Set each time; without this, fixes verified in push iter N
  // are lost when push iter N+1 starts, so we'd show "0 new this session" despite fixes this run (output.log audit).
  const verifiedThisSession = stateContext.verifiedThisSession instanceof Set
    ? stateContext.verifiedThisSession
    : initialVerifiedThisSession;
  stateContext.verifiedThisSession = verifiedThisSession;

  // Reset stalemate counter at the start of each push iteration's fix loop.
  // WHY: noProgressCycles persists in state across push iterations. Without this,
  // a bail-out in push iteration N leaves the counter at threshold, so push
  // iteration N+1 bails immediately on its first cycle (even if that cycle was
  // timeout-only and should not count as stalemate).
  Bailout.resetNoProgressCycles(stateContext);

  let exitReason = '';
  let exitDetails = '';
  let committedThisIteration = false;
  const filesModifiedThisRun = new Set<string>();

  // This is the primary fix iteration loop - runs until we've fixed all issues or hit max iterations
  while (fixIteration < effectiveMaxFixIterations && !allFixed) {
    fixIteration++;
    maybeResetSessionSkippedModelsAfterFixIteration(stateContext, fixIteration);

    // Pre-iteration checks
    const preChecks = await ResolverProc.executePreIterationChecks(
      fixIteration, git, github, owner, repo, number, prInfo, comments, unresolvedIssues, existingCommentIds, verifiedThisSession, stateContext, getRunner(), options,
      callbacks.resolveConflictsWithLLM,
      checkForNewBotReviews, getCodeSnippet, getCurrentModel, config.githubToken,
      workdir,
      prChangedFiles,
      duplicateMap,
    );
    
    if (preChecks.shouldBreak) {
      exitReason = preChecks.exitReason || '';
      exitDetails = preChecks.exitDetails || '';
      break;
    }
    if (preChecks.updatedHeadSha) {
      prInfoRef.current.headSha = preChecks.updatedHeadSha;
    }

    const effectiveDuplicateMap = resolveEffectiveDuplicateMapForComments(
      stateContext,
      duplicateMap,
      comments,
    );

    // Dismiss issues that hit couldNotInject threshold (file unresolved in repo + no-change cycles).
    // WHY: The threshold is also checked in findUnresolvedIssues, but that only runs at the start of
    // a push iteration. Inside the fix loop we keep retrying single-issue focus without re-running
    // analysis, so we must apply the same dismissal here to stop burning tokens (output.log audit).
    const couldNotInjectDismiss = unresolvedIssues.filter((i) => {
      const count = stateContext.state?.couldNotInjectCountByCommentId?.[i.comment.id] ?? 0;
      const threshold = looksLikeCreateFileIssue(i.comment) ? COULD_NOT_INJECT_CREATE_FILE_THRESHOLD : COULD_NOT_INJECT_DISMISS_THRESHOLD;
      return count >= threshold;
    });
    if (couldNotInjectDismiss.length > 0) {
      const reason = 'Target file could not be resolved in the repository (repeated could-not-inject + no-change cycles)';
      const dismissedIds = new Set<string>();
      for (const issue of couldNotInjectDismiss) {
        dismissDuplicateClusterFromComments(stateContext, issue.comment, effectiveDuplicateMap, comments, reason, 'file-unchanged');
        for (const cid of getClusterIdsAccountedOnState(stateContext, issue.comment.id, effectiveDuplicateMap)) {
          dismissedIds.add(cid);
        }
      }
      unresolvedIssues.splice(0, unresolvedIssues.length, ...unresolvedIssues.filter((i) => !dismissedIds.has(i.comment.id)));
      console.log(chalk.yellow(`  ${formatNumber(couldNotInjectDismiss.length)} issue(s) dismissed (file not in repo after repeated could-not-inject + no-change cycles)`));
      debug('Dismissed issues at couldNotInject threshold (in fix loop)', {
        count: couldNotInjectDismiss.length,
        commentIds: [...dismissedIds],
        resolvedPaths: couldNotInjectDismiss.map((i) => getIssuePrimaryPath(i)),
      });
      // WHY: If every remaining issue was couldNotInject, queue is now empty; treat as all fixed and exit instead of running fixer with no issues.
      if (unresolvedIssues.length === 0) {
        allFixed = true;
        break;
      }
    }

    // Dismiss issues that hit "delete entirely" verdict threshold (Cycle 13 M2).
    const deleteEntirelyDismiss = unresolvedIssues.filter(
      (i) => (stateContext.state?.deleteEntirelyVerdictCountByCommentId?.[i.comment.id] ?? 0) >= DELETE_ENTIRELY_DISMISS_THRESHOLD
    );
    if (deleteEntirelyDismiss.length > 0) {
      const reason = 'Requires file deletion (use <deletefile path="..."/> or resolve manually)';
      const dismissedIds = new Set<string>();
      for (const issue of deleteEntirelyDismiss) {
        dismissDuplicateClusterFromComments(stateContext, issue.comment, effectiveDuplicateMap, comments, reason, 'remaining');
        for (const cid of getClusterIdsAccountedOnState(stateContext, issue.comment.id, effectiveDuplicateMap)) {
          dismissedIds.add(cid);
        }
      }
      unresolvedIssues.splice(0, unresolvedIssues.length, ...unresolvedIssues.filter((i) => !dismissedIds.has(i.comment.id)));
      console.log(chalk.yellow(`  ${formatNumber(deleteEntirelyDismiss.length)} issue(s) dismissed (requires file deletion after ${DELETE_ENTIRELY_DISMISS_THRESHOLD}+ verifier verdicts)`));
      debug('Dismissed issues at deleteEntirely threshold (in fix loop)', { count: deleteEntirelyDismiss.length, commentIds: [...dismissedIds] });
      if (unresolvedIssues.length === 0) {
        allFixed = true;
        break;
      }
    }

    // 3.1(a): Re-fetch file content for issues where verifier said still exists
    const verifierRefreshCount = await ResolverProc.refreshSnippetsForVerifierContradiction(unresolvedIssues, getCodeSnippet);
    if (verifierRefreshCount > 0) {
      debug('Refreshed snippets for verifier-contradiction retry', { count: verifierRefreshCount });
    }

    // Stagnation: issues that already had wrong-file edits get single-issue focus first so we don't burn batch attempts.
    // WHY cap at 2: After 3+ wrong-file attempts, skip single-issue focus to avoid endless retries (audit: wrong-file issues wasted iterations).
    const WRONG_FILE_SINGLE_ISSUE_MAX = 2;
    const wrongFileIssues = unresolvedIssues.filter((i) => {
      const n = stateContext.state?.wrongFileLessonCountByCommentId?.[i.comment.id] ?? 0;
      return n >= 1 && n <= WRONG_FILE_SINGLE_ISSUE_MAX;
    });
    if (wrongFileIssues.length > 0) {
      debug('Trying single-issue first for issues with wrong-file history (1–2 attempts)', { count: wrongFileIssues.length });
      const singleFixed = await trySingleIssueFix(wrongFileIssues, git, verifiedThisSession, comments);
      if (singleFixed) {
        unresolvedIssues.splice(0, unresolvedIssues.length, ...unresolvedIssues.filter((i) => !verifiedThisSession.has(i.comment.id)));
        if (unresolvedIssues.length === 0) {
          allFixed = true;
          break;
        }
        await State.saveState(stateContext);
        await LessonsAPI.Save.save(lessonsContext);
        continue;
      }
    }

    // Pre-iteration snapshot: capture the issue list BEFORE executeFixIteration runs.
    // WHY: If executeFixIteration throws (unhandled error, network failure), execution
    // jumps to the catch in run-orchestrator which reads these refs for the AAR and
    // remaining count. Without this snapshot the refs would still hold the previous
    // iteration's list (or the initial [] on the first iteration), making "Remaining: 0"
    // appear even when issues are still open. The post-shouldExit snapshot (below) then
    // overwrites this with the post-error-handler list which may be smaller (e.g. auth
    // errors dismiss the batch) — so both snapshots are needed.
    finalUnresolvedIssuesRef.current = [...unresolvedIssues];
    finalCommentsRef.current = [...comments];

    // Execute fix iteration
    // WHY getRunner(): After tryRotation() updates this.runner via syncRotationContext,
    // a destructured `runner` variable would still hold the OLD runner reference.
    // getRunner() always returns the current runner from the PRResolver instance.
    const iterResult = await ResolverProc.executeFixIteration(
      unresolvedIssues, comments, git, workdir, getRunner(), stateContext, lessonsContext, llm, options, config.openaiApiKey, prInfo, verifiedThisSession,
      rapidFailureCount, lastFailureTime, consecutiveFailures, modelFailuresInCycle, progressThisCycle,
      getCurrentModel, parseNoChangesExplanation, trySingleIssueFix, tryRotation, tryDirectLLMFix, executeBailOut,
      fixIteration,
      effectiveDuplicateMap,
      callbacks.onDisableRunner,
      notifyThreadWorking,
    );
    
    // Audit: don't count duplicate-prompt skip as an iteration (next iteration keeps same number).
    if (iterResult.skippedDuplicatePrompt) {
      fixIteration--;
    }

    // Update state
    rapidFailureCount = iterResult.updatedRapidFailureCount;
    lastFailureTime = iterResult.updatedLastFailureTime;
    consecutiveFailures = iterResult.updatedConsecutiveFailures;
    modelFailuresInCycle = iterResult.updatedModelFailuresInCycle;
    progressThisCycle = iterResult.updatedProgressThisCycle;
    unresolvedIssues.splice(0, unresolvedIssues.length, ...iterResult.updatedUnresolvedIssues);
    const lessonsBeforeFix = iterResult.lessonsBeforeFix;
    
    if (iterResult.shouldExit) {
      // Ensure AAR and RESULTS SUMMARY get current remaining list on auth/early exit (audit: remaining count on early exit).
      finalUnresolvedIssuesRef.current = [...unresolvedIssues];
      finalCommentsRef.current = [...comments];
      return { shouldBreak: true, exitReason: iterResult.exitReason || 'bail_out', exitDetails: iterResult.exitDetails || 'Fix iteration requested early exit', updatedRapidFailureCount: rapidFailureCount, updatedLastFailureTime: lastFailureTime, updatedConsecutiveFailures: consecutiveFailures, updatedModelFailuresInCycle: modelFailuresInCycle, updatedProgressThisCycle: progressThisCycle, committedThisIteration: false };
    }
    if (iterResult.shouldBreak) {
      // Non-empty reason for analytics (output.log audit: avoid empty exitReason on push iteration).
      exitReason = iterResult.exitReason || 'no_progress';
      exitDetails = iterResult.exitDetails || '';
      break;
    }
    if (iterResult.allFixed) {
      allFixed = true;
      break;
    }
    if (iterResult.shouldContinue) {
      await State.saveState(stateContext);
      await LessonsAPI.Save.save(lessonsContext);
      continue;
    }

    // Verify fixes; run git fetch in parallel so refs are warm for the next iteration.
    // WHY: Verification result is what we need; fetch has no shared mutable state with it.
    // Best-effort fetch so a network blip does not fail the iteration.
    const [verifyResult] = await Promise.all([
      ResolverProc.verifyFixes(
        git,
        unresolvedIssues,
        stateContext,
        lessonsContext,
        llm,
        verifiedThisSession,
        options.noBatch,
        effectiveDuplicateMap,
        workdir,
        getCurrentModel,
        getRunner,
        filesModifiedThisRun,
        comments,
      ),
      git.fetch().catch(() => {}),
    ]);
    const { verifiedCount, failedCount, changedIssues, unchangedIssues, changedFiles } = verifyResult;
    const totalIssues = unresolvedIssues.length;
    const currentModel = getCurrentModel();

    // Invalidate "open" comment statuses for files that were modified by the fixer.
    // HISTORY: Comment statuses persist the LLM's "issue still exists" verdict
    // keyed by file content hash. After the fixer modifies a file, the hash is
    // stale — the issue may now be resolved. By invalidating here, the next
    // iteration's findUnresolvedIssues will re-analyze only these comments
    // instead of the entire set.
    if (changedFiles.length > 0) {
      for (const f of changedFiles) filesModifiedThisRun.add(f);
      const invalidated = CommentStatusAPI.invalidateForFiles(stateContext, changedFiles);
      if (invalidated > 0) {
        debug(`Invalidated ${invalidated} comment status(es) for ${changedFiles.length} changed file(s)`);
      }
      // Refresh in-memory code snippets for remaining issues in the modified files.
      // WHY: After the fixer edits a file, the cached snippet for other issues in
      // that file is stale — line numbers may have shifted and context changed.
      // The next fix iteration would send outdated code, causing duplicate patches
      // or wrong-location errors.
      const snippetRefreshCount = await ResolverProc.refreshSnippetsForChangedFiles(unresolvedIssues, changedFiles, getCodeSnippet);
      if (snippetRefreshCount > 0) {
        debug(`Refreshed ${snippetRefreshCount} snippet(s) for changed file(s)`, { changedFiles });
      }
    }

    // Report verification failures to runner for escalation tracking.
    // HISTORY: The runner only tracked search/replace matching failures.
    // Files with structural corruption got patched (S/R matched) but failed
    // verification, so they never escalated to full-file-rewrite. Now both
    // signal types count, so persistent failures trigger escalation.
    if (failedCount > 0 && changedIssues.length > 0) {
      const failedFiles = new Set<string>();
      for (const issue of changedIssues) {
        if (!Verification.isVerified(stateContext, issue.comment.id)) {
          failedFiles.add(getIssuePrimaryPath(issue));
        }
      }
      if (failedFiles.size > 0) {
        const runner = getRunner();
        runner.reportVerificationFailures?.(Array.from(failedFiles));
      }
    }
    
    // Handle iteration cleanup
    const threadReplyContext = options.replyToThreads
      ? { comments, prInfo, github: gitCtx.github, repliedThreadIds: contexts.repliedThreadIds }
      : undefined;
    const cleanupResult = await ResolverProc.handleIterationCleanup(verifiedCount, failedCount, totalIssues, changedIssues, unchangedIssues, getRunner(), currentModel,
      stateContext, lessonsContext, verifiedThisSession, alreadyCommitted, lessonsBeforeFix, fixIteration, git, workdir, prInfo.branch, config.githubToken, options, calculateExpectedBotResponseTime, progressThisCycle, threadReplyContext);
    
    progressThisCycle += cleanupResult.progressMade;
    if (cleanupResult.expectedBotResponseTime !== undefined) expectedBotResponseTimeRef.current = cleanupResult.expectedBotResponseTime;

    const drThreshold = getDiminishingReturnsIterationThreshold();
    if (drThreshold > 0) {
      if (cleanupResult.progressMade <= 0) {
        stateContext.diminishingReturnsZeroVerifyStreak = (stateContext.diminishingReturnsZeroVerifyStreak ?? 0) + 1;
        if (!stateContext.diminishingReturnsWarned && stateContext.diminishingReturnsZeroVerifyStreak >= drThreshold) {
          stateContext.diminishingReturnsWarned = true;
          warn(
            `No new verified fixes in the last ${formatNumber(drThreshold)} iteration(s) — consider a stronger fixer model, manual review, or dismissing non-actionable comments. ` +
              `(Set PRR_DIMINISHING_RETURNS_ITERATIONS=0 to disable.)`,
          );
        }
      } else {
        stateContext.diminishingReturnsZeroVerifyStreak = 0;
      }
    }

    // Remove verified issues from the queue so "all fixed" and next iteration see the true remaining set.
    // WHY: allFixed was previously (failedCount === 0), which is true when no verification failures
    // occurred — so we broke out after fixing 2 of 17, thinking we were done. Now we only consider
    // the queue empty when there are no unresolved issues left.
    let stillUnresolved = unresolvedIssues.filter((i) => !Verification.isVerified(stateContext, i.comment.id));

    // WHY re-check solvability after cleanup: The iteration may have incremented counters
    // (ALREADY_FIXED, chronic failure) that now cross dismissal thresholds. Checking here
    // removes issues mid-loop so the next iteration doesn't waste time on them.
    const chronicDismissed: string[] = [];
    const alreadyFixedDismissed: string[] = [];
    const remainingDismissed: string[] = [];
    for (const issue of stillUnresolved) {
      const solvability = assessSolvability(gitCtx.workdir, issue.comment, stateContext);
      if (!solvability.solvable && solvability.dismissCategory === 'chronic-failure') {
        dismissDuplicateClusterFromComments(
          stateContext,
          issue.comment,
          effectiveDuplicateMap,
          comments,
          solvability.reason ?? 'Chronic failure — too many fix attempts with no success',
          'chronic-failure',
        );
        chronicDismissed.push(...getClusterIdsAccountedOnState(stateContext, issue.comment.id, effectiveDuplicateMap));
      } else if (!solvability.solvable && solvability.dismissCategory === 'already-fixed') {
        dismissDuplicateClusterFromComments(
          stateContext,
          issue.comment,
          effectiveDuplicateMap,
          comments,
          solvability.reason ?? 'Multiple models reported already fixed — dismissing',
          'already-fixed',
        );
        alreadyFixedDismissed.push(...getClusterIdsAccountedOnState(stateContext, issue.comment.id, effectiveDuplicateMap));
      } else if (!solvability.solvable && solvability.dismissCategory === 'remaining') {
        dismissDuplicateClusterFromComments(
          stateContext,
          issue.comment,
          effectiveDuplicateMap,
          comments,
          solvability.reason ?? 'Repeated failures — dismissing for human follow-up',
          'remaining',
        );
        remainingDismissed.push(...getClusterIdsAccountedOnState(stateContext, issue.comment.id, effectiveDuplicateMap));
      }
    }
    if (chronicDismissed.length > 0) {
      console.log(chalk.yellow(`  ${formatNumber(chronicDismissed.length)} issue(s) dismissed (chronic failure — too many attempts, need human attention)`));
    }
    if (alreadyFixedDismissed.length > 0) {
      console.log(chalk.green(`  ${formatNumber(alreadyFixedDismissed.length)} issue(s) dismissed (already fixed — multiple models agreed)`));
    }
    if (remainingDismissed.length > 0) {
      console.log(chalk.yellow(`  ${formatNumber(remainingDismissed.length)} issue(s) dismissed (verifier rejections or wrong-file edits — resolve by fix or conversation)`));
    }
    const midLoopDismissed = new Set([...chronicDismissed, ...alreadyFixedDismissed, ...remainingDismissed]);
    if (midLoopDismissed.size > 0) {
      stillUnresolved = stillUnresolved.filter((i) => !midLoopDismissed.has(i.comment.id));
    }
    unresolvedIssues.splice(0, unresolvedIssues.length, ...stillUnresolved);

    // All fixed only when the queue is empty, not when this batch had no verification failures.
    allFixed = unresolvedIssues.length === 0;
    if (allFixed && !exitReason.startsWith('all')) {
      exitReason = 'all_fixed';
      exitDetails = 'All issues fixed and verified in fix loop';
      debug('Fix loop exit: all_fixed', { fixIteration });
    }

    if (!allFixed) {
      // Post-verification handling
      const postVerif = await ResolverProc.handlePostVerification(verifiedCount, allFixed, unresolvedIssues, comments, verifiedThisSession, git, consecutiveFailures, modelFailuresInCycle, progressThisCycle,
        stateContext, lessonsContext, options, getRunner().name, trySingleIssueFix, tryRotation, tryDirectLLMFix, executeBailOut);
      
      consecutiveFailures = postVerif.updatedConsecutiveFailures;
      modelFailuresInCycle = postVerif.updatedModelFailuresInCycle;
      progressThisCycle = postVerif.updatedProgressThisCycle;
      unresolvedIssues.splice(0, unresolvedIssues.length, ...postVerif.updatedUnresolvedIssues);
      
      // Phase 2: Refresh snippets for issues whose files were touched by fixer
      const getCodeSnippetFn = (path: string, line: number | null, body?: string) =>
        ResolverProc.getCodeSnippet(gitCtx.workdir, path, line, body);
      const refreshResult = await recheckSolvability(
        unresolvedIssues,
        changedFiles,
        gitCtx.workdir,
        stateContext,
        getCodeSnippetFn,
        effectiveDuplicateMap,
        comments,
      );
      if (refreshResult.dismissed > 0) {
        console.log(chalk.yellow(`  ${refreshResult.dismissed} issue(s) became stale (files deleted by fixer)`));
      }
      if (refreshResult.refreshed > 0) {
        console.log(chalk.gray(`  ${refreshResult.refreshed} issue(s) refreshed (snippets updated)`));
      }
      unresolvedIssues.splice(0, unresolvedIssues.length, ...refreshResult.updated);
      
      if (postVerif.shouldBreak) {
        exitReason = 'bail_out';
        exitDetails = `Stalemate detected: fix loop tried all strategies with ${formatNumber(unresolvedIssues.length)} issue(s) remaining`;
        debug('Fix loop exit: bail_out (stalemate)', { fixIteration, remaining: unresolvedIssues.length });
        break;
      }
    }
  }

  // Single check for max iterations exit condition - no inner duplicate needed since we already broke out of the loop
  if (!allFixed && fixIteration >= effectiveMaxFixIterations) {
    console.log(chalk.yellow(`\nMax fix iterations (${formatNumber(effectiveMaxFixIterations)}) reached. ${formatNumber(unresolvedIssues.length)} issues remain.`));
    exitReason = 'max_iterations';
    exitDetails = `Hit max fix iterations (${effectiveMaxFixIterations}) with ${unresolvedIssues.length} issue(s) remaining`;
    finalUnresolvedIssuesRef.current = [...unresolvedIssues];
    finalCommentsRef.current = [...comments];
  }

  // Reflect mid-loop commits so orchestrator and exit summary are accurate when COMMIT PHASE has nothing left to commit.
  committedThisIteration = alreadyCommitted.size > 0;
  const newlyVerifiedUncommitted = Array.from(verifiedThisSession).filter((id) => !alreadyCommitted.has(id));

  // Commit changes if we have any
  debugStep('COMMIT PHASE');
  if (await hasChanges(git)) {
    if (newlyVerifiedUncommitted.length === 0) {
      debug('Skipping commit/push: worktree changed but no newly verified fixes were produced in this push iteration');
      if (alreadyCommitted.size === 0) {
        console.log(chalk.yellow('\nSkipping commit: no newly verified fixes in this push iteration'));
      }
    } else {
    // After bail-out (or --no-wait-bot), skip the bot review wait so we continue
    // and pick up new bot comments when they land on the next run or iteration.
    const isBailOut = exitReason === 'bail_out';
    const skipBotWait = isBailOut || (options.noWaitBot ?? false);
    const commitResult = await ResolverProc.handleCommitAndPush(git, prInfo, owner, repo, number, comments, stateContext, lessonsContext, options, config.githubToken, github, workdir, spinner, services.llm, pushIteration, maxPushIterations,
      resolveConflictsWithLLM, waitForBotReviews, allFixed, skipBotWait, contexts.codeRabbitMode, options.replyToThreads ? contexts.repliedThreadIds : undefined);
    if (commitResult.shouldBreak) {
      // Ensure AAR has remaining issues when we exit (e.g. bail-out with no committable changes)
      if (unresolvedIssues.length > 0) {
        finalUnresolvedIssuesRef.current = [...unresolvedIssues];
        finalCommentsRef.current = [...comments];
      }
      return {
        shouldBreak: true,
        exitReason: commitResult.exitReason,
        exitDetails: commitResult.exitDetails,
        updatedRapidFailureCount: rapidFailureCount,
        updatedLastFailureTime: lastFailureTime,
        updatedConsecutiveFailures: consecutiveFailures,
        updatedModelFailuresInCycle: modelFailuresInCycle,
        updatedProgressThisCycle: progressThisCycle,
        committedThisIteration: false,
      };
    }
    // Committed and pushed this iteration
    committedThisIteration = true;
    // Invalidate analysis cache so next iteration re-analyzes with new head
    if (contexts.lastAnalysisCacheRef) contexts.lastAnalysisCacheRef.current = null;
    }
  } else {
    if (alreadyCommitted.size === 0) {
      console.log(chalk.yellow('\nNo changes to commit'));
    }
    // Only treat as "still need attention" issues that are not yet verified.
    // WHY: After a push, the next iteration may re-analyze before state is fully
    // synced or duplicate comment IDs can leave the queue with issues that were
    // already verified in the previous iteration — counting them would show a
    // misleading "X issues still need attention" when they were just fixed.
    const actuallyUnresolved = unresolvedIssues.filter(
      (issue) => !Verification.isVerified(stateContext, issue.comment.id)
    );
    finalUnresolvedIssuesRef.current = [...actuallyUnresolved];
    finalCommentsRef.current = [...comments];

    // If intermediate pushes happened during this iteration's fix loop, optionally
    // wait for bot reviews. With --no-wait-bot we skip the wait and continue;
    // new bot comments (e.g. CodeRabbit) are picked up when they land on next run.
    if (alreadyCommitted.size > 0 && options.autoPush && pushIteration < maxPushIterations && !(options.noWaitBot ?? false)) {
      const headSha = await git.revparse(['HEAD']);
      await waitForBotReviews(owner, repo, number, headSha);
      // Don't break — let the outer loop re-fetch comments and process any new
      // bot feedback. If no new issues, the next iteration exits immediately
      // (alreadyCommitted will be empty since no fixes were made).
      return {
        shouldBreak: false,
        exitReason: exitReason || 'all_fixed',
        exitDetails: exitDetails || 'No new changes (waiting for bot review cycle)',
        updatedRapidFailureCount: rapidFailureCount,
        updatedLastFailureTime: lastFailureTime,
        updatedConsecutiveFailures: consecutiveFailures,
        updatedModelFailuresInCycle: modelFailuresInCycle,
        updatedProgressThisCycle: progressThisCycle,
        committedThisIteration,
      };
    }

    // No intermediate pushes (or not in auto-push mode) — truly done.
    const preserveExitReason = exitReason === 'bail_out' || alreadyCommitted.size > 0;
    const stillNeedAttention = actuallyUnresolved.length;
    const noChangesDetails =
      stillNeedAttention > 0
        ? `No changes to commit (fixer made no modifications); ${formatNumber(stillNeedAttention)} issue${stillNeedAttention === 1 ? '' : 's'} still ${stillNeedAttention === 1 ? 'needs' : 'need'} attention`
        : 'All issues were already resolved (fixed or dismissed); nothing new to commit or push.';
    return {
      shouldBreak: true,
      exitReason: preserveExitReason ? exitReason : 'no_changes',
      exitDetails: preserveExitReason ? exitDetails : noChangesDetails,
      updatedRapidFailureCount: rapidFailureCount,
      updatedLastFailureTime: lastFailureTime,
      updatedConsecutiveFailures: consecutiveFailures,
      updatedModelFailuresInCycle: modelFailuresInCycle,
      updatedProgressThisCycle: progressThisCycle,
      committedThisIteration,
    };
  }

  // After commit+push, if we broke out due to bail-out, DON'T immediately exit.
  // The pushed fixes may trigger bot reviews with NEW issues worth processing.
  // The outer loop will re-enter, re-fetch comments, and process new bot feedback.
  // Convergence: if no new issues, the next iteration's fix loop exits immediately
  // → no changes → alreadyCommitted empty → shouldBreak: true.
  const bailedOut = exitReason === 'bail_out';
  if (bailedOut) {
    // Same issue refs (with verifierContradiction when set) for AAR and handoff
    finalUnresolvedIssuesRef.current = [...unresolvedIssues];
    finalCommentsRef.current = [...comments];
  }

  return {
    shouldBreak: false,
    exitReason,
    exitDetails,
    updatedRapidFailureCount: rapidFailureCount,
    updatedLastFailureTime: lastFailureTime,
    updatedConsecutiveFailures: consecutiveFailures,
    updatedModelFailuresInCycle: modelFailuresInCycle,
    updatedProgressThisCycle: progressThisCycle,
    committedThisIteration,
  };
}
