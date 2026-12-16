/**
 * Shared Commander CLI for split-plan and merge-plan.
 * WHY identical flags: DX — one set of parameters (`<pr-url>`, `-o`, `-v`, `--max-patch-chars`, `--pill`).
 */
import { Command } from 'commander';
import chalk from 'chalk';
import {
  DEFAULT_MAX_PATCH_CHARS,
  type CreatePlanCLIConfig,
  type PlanToolParsedArgs,
} from './types.js';

export function createPlanCLI(config: CreatePlanCLIConfig): Command {
  const program = new Command();
  program
    .name(config.name)
    .description(config.description)
    .argument(
      '<pr-url>',
      'PR URL (e.g. https://github.com/owner/repo/pull/123 or owner/repo#123)'
    )
    .option('-o, --output <file>', `Write plan to this file (default: ${config.defaultOutput} in cwd)`)
    .option('-v, --verbose', 'Verbose logging', false)
    .option(
      '--max-patch-chars <n>',
      `Max total patch content in prompt (chars). Default ${String(DEFAULT_MAX_PATCH_CHARS)}.`,
      String(DEFAULT_MAX_PATCH_CHARS)
    )
    .option('--pill', 'Run pill analysis on the output log when the run finishes', false);

  return program;
}

export function parsePlanArgs(program: Command): PlanToolParsedArgs {
  program.parse();
  const args = program.args as string[];
  const opts = program.opts();
  if (args.length === 0) {
    program.outputHelp();
    process.exit(1);
  }
  const maxPatchChars = parseInt(String(opts.maxPatchChars ?? String(DEFAULT_MAX_PATCH_CHARS)), 10);
  if (Number.isNaN(maxPatchChars) || maxPatchChars < 10000) {
    console.error(chalk.red('Error:'), '--max-patch-chars must be a number >= 10000');
    process.exit(1);
  }
  const output = opts.output ? String(opts.output).trim() : undefined;
  return {
    prUrl: args[0],
    options: {
      output: output && output.length > 0 ? output : undefined,
      verbose: opts.verbose ?? false,
      maxPatchChars,
      pill: opts.pill ?? false,
    },
  };
}
