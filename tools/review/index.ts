#!/usr/bin/env node
/**
 * review — LLM pull-request review (report + optional GitHub post).
 *
 * WHY initOutputLog({ prefix: 'review' }): review-output.log / review-prompts.log so this
 * does not overwrite prr or story logs in the same directory.
 */
import chalk from 'chalk';
import { loadConfig } from '../../shared/config.js';
import { bindGithubAuth, parseOwnerRepoFromCliInput } from '../../shared/github/resolve-token.js';
import { GITHUB_AUTH_NEEDS } from '../../shared/github/app-permissions.js';
import { initOutputLog, closeOutputLog, setVerbose, setPillEnabled, getOutputLogPath, getDebugLogDir, formatNumber } from '../../shared/logger.js';
import { runPillAfterClosedLogs } from '../pill/after-close-logs.js';
import { applyGithubCacheCliEnv, applyReviewGithubCacheDefaults } from '../prr/github/github-api-cache.js';
import { parsePRUrl, parseRepoUrl } from '../prr/github/types.js';
import { createCLI, parseArgs, type ReviewParsedArgs } from './cli.js';
import { runReview, writeOutput } from './run.js';
import { runSniffRepo, DEFAULT_SNIFF_MD, formatSniffBatchConsole } from './sniff-batch.js';
import {
  DEFAULT_ISSUE_AUDIT_MD,
  formatIssueAuditConsole,
  runIssueAuditOne,
  runIssueAuditRepo,
} from './issue-audit.js';

async function closeOutputLogAndPill(): Promise<void> {
  await closeOutputLog();
  await runPillAfterClosedLogs();
}

try {
  initOutputLog({ prefix: 'review' });
} catch (err) {
  console.warn('Warning: Could not initialize output log:', err);
}

async function main(): Promise<void> {
  const program = createCLI();
  let parsed: ReviewParsedArgs;
  try {
    parsed = parseArgs(program);
    applyGithubCacheCliEnv({
      dir: parsed.options.githubCacheDir,
      notOlderThan: parsed.options.githubCacheNotOlderThan,
    });
    applyReviewGithubCacheDefaults();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(chalk.red('Error:'), msg);
    await closeOutputLogAndPill();
    process.exit(1);
  }

  setVerbose(parsed.options.verbose);
  setPillEnabled(parsed.options.pill);
  if (parsed.options.verbose) {
    process.env.DEBUG = process.env.DEBUG || 'prr:*';
  }

  let config;
  try {
    config = loadConfig();
    const spec = parseOwnerRepoFromCliInput(parsed.input);
    if (!spec) {
      throw new Error(`Could not parse owner/repo from: ${parsed.input}`);
    }
    await bindGithubAuth(config, {
      owner: spec.owner,
      repo: spec.repo,
      needs: parsed.options.post ? GITHUB_AUTH_NEEDS.reviewPost : GITHUB_AUTH_NEEDS.reviewRead,
      toolLabel: 'review',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(chalk.red('Error:'), msg);
    await closeOutputLogAndPill();
    process.exit(1);
  }

  console.log(
    chalk.cyan('\nreview') +
      chalk.gray(
        parsed.options.issues
          ? ' — issue audit'
          : parsed.options.sniff
            ? ' — sniff (maintainer first-pass)'
            : ' — LLM pull-request review (does not edit code)'
      ) +
      '\n'
  );

  try {
    if (parsed.options.issues) {
      // WHY before sniff: repoSweep is still true for owner/repo; issues must not write .plan-merges.md.
      const result = parsed.repoSweep
        ? await runIssueAuditRepo(parsed.input, config, parsed.options)
        : await runIssueAuditOne(parsed.input, config, parsed.options);
      const mdPath = parsed.options.output?.trim() || DEFAULT_ISSUE_AUDIT_MD;
      writeOutput(result.markdown, mdPath);
      const spec = parsed.repoSweep
        ? parseRepoUrl(parsed.input)
        : parsePRUrl(parsed.input);
      const owner = spec?.owner ?? 'owner';
      const repo = spec?.repo ?? 'repo';
      console.log(
        '\n' +
          formatIssueAuditConsole(owner, repo, result.listed, result.rows, mdPath)
      );
    } else if (parsed.repoSweep) {
      const { markdown, rows, listed, plan, planPath, planSkippedFresh } = await runSniffRepo(
        parsed.input,
        config,
        parsed.options
      );
      const mdPath = parsed.options.output?.trim() || DEFAULT_SNIFF_MD;
      writeOutput(markdown, mdPath);
      const spec = parseRepoUrl(parsed.input);
      const owner = spec?.owner ?? 'owner';
      const repo = spec?.repo ?? 'repo';
      console.log(
        '\n' +
          formatSniffBatchConsole(owner, repo, rows, {
            listed,
            mdPath,
            plan,
            planPath,
            planSkippedFresh,
            dryRun: !parsed.options.post,
            posted: parsed.options.post,
          })
      );
    } else {
      const { markdown, findings, posted, sniff, sniffClosed, sniffNote } = await runReview(
        parsed.input,
        config,
        parsed.options
      );
      if (parsed.options.output) {
        writeOutput(markdown, parsed.options.output);
      } else {
        console.log('\n' + markdown);
      }
      if (sniff) {
        console.log(chalk.gray(`\nSniff desired: ${sniff.desired}; verdict: ${sniff.verdict}${sniff.why ? ` — ${sniff.why}` : ''}`));
        if (sniff.verdict === 'close' && sniffNote && !sniffClosed) {
          console.log('\n' + sniffNote);
          console.log(chalk.yellow('PR not closed (pass --post to comment and close).'));
        }
        if (sniffClosed) {
          console.log(chalk.yellow('Posted close note, then closed the PR.'));
        }
      } else {
        console.log(
          chalk.gray(
            `\n${formatNumber(findings.length)} finding(s)` +
              (posted ? '; GitHub write done' : parsed.options.post ? '' : '; not posted (pass --post to submit)')
          )
        );
      }
    }
    const logPath = getOutputLogPath();
    if (logPath) console.log(chalk.gray(`Output log: ${logPath}`));
    const debugDir = getDebugLogDir();
    if (parsed.options.verbose && debugDir) console.log(chalk.gray(`Debug logs: ${debugDir}`));
    await closeOutputLogAndPill();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(chalk.red('Error:'), msg);
    await closeOutputLogAndPill();
    process.exit(1);
  }
}

main();
