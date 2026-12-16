#!/usr/bin/env node
/**
 * do-merges — execute .plan-merges.md (comment + close dupes). Not merge-exec.
 */
import { existsSync } from 'node:fs';
import chalk from 'chalk';
import { loadConfig } from '../../shared/config.js';
import {
  initOutputLog,
  closeOutputLog,
  setVerbose,
  setPillEnabled,
  getOutputLogPath,
} from '../../shared/logger.js';
import { runPillAfterClosedLogs } from '../pill/after-close-logs.js';
import { applyGithubCacheCliEnv, applyReviewGithubCacheDefaults } from '../prr/github/github-api-cache.js';
import { createCLI, parseArgs, type DoMergesParsedArgs } from './cli.js';
import { runDoMerges } from './run.js';

async function closeOutputLogAndPill(): Promise<void> {
  await closeOutputLog();
  await runPillAfterClosedLogs();
}

try {
  initOutputLog({ prefix: 'do-merges' });
} catch (err) {
  console.warn('Warning: Could not initialize output log:', err);
}

async function main(): Promise<void> {
  const program = createCLI();
  let parsed: DoMergesParsedArgs;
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

  if (!existsSync(parsed.planPath)) {
    console.error(chalk.red('Error:'), `Plan not found: ${parsed.planPath} (run plan-merges first)`);
    await closeOutputLogAndPill();
    process.exit(1);
  }

  setVerbose(parsed.options.verbose);
  setPillEnabled(parsed.options.pill);

  let config;
  try {
    config = loadConfig();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(chalk.red('Error:'), msg);
    await closeOutputLogAndPill();
    process.exit(1);
  }

  console.log(
    chalk.cyan('\ndo-merges') +
      chalk.gray(parsed.options.dryRun ? ' — dry run (no GitHub writes)\n' : ' — close duplicate PRs from plan\n')
  );

  try {
    await runDoMerges(parsed.planPath, config, parsed.options);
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
