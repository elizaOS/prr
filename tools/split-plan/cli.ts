/**
 * CLI for split-plan — thin wrapper over shared pr-plan flags.
 */
import { Command } from 'commander';
import { createPlanCLI, parsePlanArgs } from '../pr-plan/cli.js';
import { DEFAULT_SPLIT_PLAN_PATH, type PlanToolOptions, type PlanToolParsedArgs } from '../pr-plan/types.js';

export type SplitPlanOptions = PlanToolOptions;
export type SplitPlanParsedArgs = PlanToolParsedArgs;

export function createCLI(): Command {
  return createPlanCLI({
    name: 'split-plan',
    description:
      'Analyze a PR and output a human-editable decomposition plan (.split-plan.md). Same flags as merge-plan.',
    defaultOutput: DEFAULT_SPLIT_PLAN_PATH,
  });
}

export function parseArgs(program: Command): SplitPlanParsedArgs {
  return parsePlanArgs(program);
}
