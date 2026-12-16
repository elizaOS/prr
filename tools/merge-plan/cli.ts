/**
 * CLI for merge-plan — same flags as split-plan (shared pr-plan library).
 */
import { Command } from 'commander';
import { createPlanCLI, parsePlanArgs } from '../pr-plan/cli.js';
import { DEFAULT_MERGE_PLAN_PATH, type PlanToolOptions, type PlanToolParsedArgs } from '../pr-plan/types.js';

export type MergePlanOptions = PlanToolOptions;
export type MergePlanParsedArgs = PlanToolParsedArgs;

export function createCLI(): Command {
  return createPlanCLI({
    name: 'merge-plan',
    description:
      'Write .merge-plan.md (## Merge order). Does not write .split-plan.md. Same flags as split-plan.',
    defaultOutput: DEFAULT_MERGE_PLAN_PATH,
  });
}

export function parseArgs(program: Command): MergePlanParsedArgs {
  return parsePlanArgs(program);
}
