#!/usr/bin/env node
/**
 * merge-plan — Merge-order planner (same flags and default file as split-plan).
 */
import { writeFileSync } from 'fs';
import chalk from 'chalk';
import { loadConfig } from '../../shared/config.js';
import { bindGithubAuth } from '../../shared/github/resolve-token.js';
import { GITHUB_AUTH_NEEDS } from '../../shared/github/app-permissions.js';
import { parsePRUrl } from '../prr/github/types.js';
import {
  initOutputLog,
  closeOutputLog,
  setVerbose,
  setPillEnabled,
  getOutputLogPath,
  getDebugLogDir,
} from '../../shared/logger.js';
import { runPillAfterClosedLogs } from '../pill/after-close-logs.js';
import { DEFAULT_MERGE_PLAN_PATH } from '../pr-plan/types.js';
import { runMergePlan } from '../pr-plan/run-merge.js';
import { createCLI, parseArgs, type MergePlanParsedArgs } from './cli.js';

async function closeOutputLogAndPill(): Promise<void> {
  await closeOutputLog();
  await runPillAfterClosedLogs();
}

try {
  initOutputLog({ prefix: 'merge-plan' });
} catch (err) {
  console.warn('Warning: Could not initialize output log:', err);
}

async function main(): Promise<void> {
  const program = createCLI();
  let parsed: MergePlanParsedArgs;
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
  if (parsed.options.verbose) {
    process.env.DEBUG = process.env.DEBUG || 'prr:*';
  }

  let config;
  try {
    config = loadConfig();
    const { owner, repo } = parsePRUrl(parsed.prUrl);
    await bindGithubAuth(config, {
      owner,
      repo,
      needs: GITHUB_AUTH_NEEDS.repoRead,
      toolLabel: 'merge-plan',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(chalk.red('Error:'), msg);
    await closeOutputLogAndPill();
    process.exit(1);
  }

  console.log(chalk.cyan('\nmerge-plan') + chalk.gray(' — merge-order planner (same flags as split-plan)\n'));

  const outputPath = parsed.options.output ?? DEFAULT_MERGE_PLAN_PATH;

  try {
    const content = await runMergePlan(parsed.prUrl, config, parsed.options);
    writeFileSync(outputPath, content, 'utf-8');
    console.log(chalk.gray(`Plan written to ${outputPath}`));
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
