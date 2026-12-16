/**
 * Default plan-file paths. merge-plan never writes `.split-plan.md` unless `-o` says so.
 */
import { existsSync } from 'fs';
import { DEFAULT_MERGE_PLAN_PATH, DEFAULT_SPLIT_PLAN_PATH, type PlanToolOptions } from './types.js';

export interface MergePlanIo {
  /** File merge-plan will write. */
  outputPath: string;
  /**
   * Existing plan to read splits from (output file, else `.split-plan.md`).
   * Null = generate from open PRs. Never used as the write target unless it equals outputPath.
   */
  sourcePlanPath: string | null;
}

export type PathExists = (path: string) => boolean;

/**
 * Resolve merge-plan read/write paths.
 * WHY: Reading `.split-plan.md` is fine; writing it is not — that file belongs to split-plan.
 */
export function resolveMergePlanIo(
  options: PlanToolOptions,
  exists: PathExists = existsSync
): MergePlanIo {
  const outputPath = options.output?.trim() || DEFAULT_MERGE_PLAN_PATH;
  if (exists(outputPath)) {
    return { outputPath, sourcePlanPath: outputPath };
  }
  if (outputPath !== DEFAULT_SPLIT_PLAN_PATH && exists(DEFAULT_SPLIT_PLAN_PATH)) {
    return { outputPath, sourcePlanPath: DEFAULT_SPLIT_PLAN_PATH };
  }
  return { outputPath, sourcePlanPath: null };
}

/** merge-exec with no path: prefer `.merge-plan.md`, else `.split-plan.md`. */
export function resolveMergeExecPlanPath(
  explicit: string | undefined,
  exists: PathExists = existsSync
): string {
  const t = explicit != null ? String(explicit).trim() : '';
  if (t) return t;
  if (exists(DEFAULT_MERGE_PLAN_PATH)) return DEFAULT_MERGE_PLAN_PATH;
  return DEFAULT_SPLIT_PLAN_PATH;
}
