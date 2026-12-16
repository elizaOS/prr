/**
 * Shared planner options for split-plan and merge-plan.
 * WHY one bag: Same flags so operators do not learn two CLIs.
 * WHY two default files: merge-plan must not write `.split-plan.md` (that file is split-plan / split-exec).
 */
export const DEFAULT_SPLIT_PLAN_PATH = '.split-plan.md';
export const DEFAULT_MERGE_PLAN_PATH = '.merge-plan.md';

export const DEFAULT_MAX_PATCH_CHARS = 120000;

export interface PlanToolOptions {
  output?: string;
  verbose: boolean;
  /** Budget for total patch content in the prompt (chars). Unused for merge-order refresh; kept so flags match. */
  maxPatchChars: number;
  pill: boolean;
}

export interface PlanToolParsedArgs {
  prUrl: string;
  options: PlanToolOptions;
}

export interface CreatePlanCLIConfig {
  name: string;
  description: string;
  /** Default `-o` path shown in help and used when the flag is omitted. */
  defaultOutput: string;
}
