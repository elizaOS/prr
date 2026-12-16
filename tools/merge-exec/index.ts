#!/usr/bin/env node
/**
 * merge-exec — Merge PRs produced by split-exec, in ## Merge order from the group plan.
 *
 * WHY initOutputLog({ prefix: 'merge-exec' }): Separate logs from split-exec / prr.
 */
import chalk from 'chalk';
import { loadConfig } from '../../shared/config.js';
import { initOutputLog, closeOutputLog, setVerbose, setPillEnabled } from '../../shared/logger.js';
import { runPillAfterClosedLogs } from '../pill/after-close-logs.js';
import { createCLI, parseArgs, type MergeExecParsedArgs } from './cli.js';
import { runMergeExec } from './run.js';

async function closeOutputLogAndPill(): Promise<void> {
  await closeOutputLog();
  await runPillAfterClosedLogs();
}

try {
  initOutputLog({ prefix: 'merge-exec' });
} catch (err) {
  console.warn('Warning: Could not initialize output log:', err);
}

async function main(): Promise<void> {
  const program = createCLI();
  let parsed: MergeExecParsedArgs;
  try {
    parsed = parseArgs(program);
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
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(chalk.red('Error:'), msg);
    await closeOutputLogAndPill();
    process.exit(1);
  }

  console.log(chalk.cyan('\nmerge-exec') + chalk.gray(' — merge split PRs in plan order\n'));

  try {
    await runMergeExec(parsed.planPath, config, parsed.options);
    await closeOutputLogAndPill();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(chalk.red('Error:'), msg);
    await closeOutputLogAndPill();
    process.exit(1);
  }
}

main();
