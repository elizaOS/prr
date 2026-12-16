#!/usr/bin/env node
/**
 * plan-merges — write .plan-merges.md (KEEP/CLOSE/LEAVE). Not merge-plan.
 */
import chalk from 'chalk';
import { loadConfig } from '../../shared/config.js';
import { bindGithubAuth, parseOwnerRepoFromCliInput } from '../../shared/github/resolve-token.js';
import { GITHUB_AUTH_NEEDS } from '../../shared/github/app-permissions.js';
import {
  initOutputLog,
  closeOutputLog,
  setVerbose,
  setPillEnabled,
  getOutputLogPath,
  formatNumber,
} from '../../shared/logger.js';
import { runPillAfterClosedLogs } from '../pill/after-close-logs.js';
import { applyGithubCacheCliEnv, applyReviewGithubCacheDefaults } from '../prr/github/github-api-cache.js';
import { createCLI, parseArgs, type PlanMergesParsedArgs } from './cli.js';
import { runPlanMerges } from './run.js';

async function closeOutputLogAndPill(): Promise<void> {
  await closeOutputLog();
  await runPillAfterClosedLogs();
}

try {
  initOutputLog({ prefix: 'plan-merges' });
} catch (err) {
  console.warn('Warning: Could not initialize output log:', err);
}

async function main(): Promise<void> {
  const program = createCLI();
  let parsed: PlanMergesParsedArgs;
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

  let config;
  try {
    config = loadConfig();
    const spec = parseOwnerRepoFromCliInput(parsed.input);
    if (!spec) throw new Error(`Could not parse owner/repo from: ${parsed.input}`);
    await bindGithubAuth(config, {
      owner: spec.owner,
      repo: spec.repo,
      needs: GITHUB_AUTH_NEEDS.repoRead,
      toolLabel: 'plan-merges',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(chalk.red('Error:'), msg);
    await closeOutputLogAndPill();
    process.exit(1);
  }

  console.log(chalk.cyan('\nplan-merges') + chalk.gray(' — KEEP/CLOSE/LEAVE plan for open PRs\n'));

  try {
    const { skippedFresh, clusterCount } = await runPlanMerges(parsed.input, config, parsed.options);
    console.log(
      chalk.gray(
        skippedFresh
          ? `Plan unchanged (${formatNumber(clusterCount)} cluster(s))`
          : `${formatNumber(clusterCount)} cluster(s)`
      )
    );
    const logPath = getOutputLogPath();
    if (logPath) console.log(chalk.gray(`Output log: ${logPath}`));
    await closeOutputLogAndPill();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(chalk.red('Error:'), msg);
    await closeOutputLogAndPill();
    process.exit(1);
  }
}

main();
