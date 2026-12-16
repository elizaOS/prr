/**
 * Merge-order resolution for merge-exec.
 * WHY separate from parse-plan: split-exec still runs splits in document order; only merge-exec reorders.
 */
import type { ParsedPlan, ParsedSplit } from '../split-exec/parse-plan.js';

/**
 * Head branch names to look up on GitHub, preferred first.
 * WHY rebuild first: after split-exec with a rewrite plan, the live PR is often `branch-rebuild` until `--promote`.
 */
export function candidateHeadBranches(split: ParsedSplit, rebuildSuffix: string): string[] {
  const names: string[] = [];
  if (split.newBranch) {
    const suffix = rebuildSuffix.trim();
    if (suffix) names.push(`${split.newBranch}${suffix}`);
    names.push(split.newBranch);
  }
  return names;
}

function matchSplit(splits: ParsedSplit[], item: string): ParsedSplit | undefined {
  const splitN = item.match(/^Split\s+(\d+)\b/i);
  if (splitN) {
    const n = parseInt(splitN[1], 10);
    return splits.find(s => s.index === n);
  }
  const byBranch = splits.find(s => s.newBranch && (item.includes(`\`${s.newBranch}\``) || item.includes(s.newBranch)));
  if (byBranch) return byBranch;
  const lower = item.toLowerCase();
  return splits.find(s => s.title && lower.includes(s.title.toLowerCase()));
}

/**
 * Order splits for merge: ## Merge order first, then any remaining splits in plan order.
 * WHY leftover append: a missing merge-order line should not silently drop a split.
 */
export function resolveMergeSequence(plan: ParsedPlan): ParsedSplit[] {
  if (plan.mergeOrder.length === 0) return [...plan.splits];
  const used = new Set<number>();
  const out: ParsedSplit[] = [];
  for (const item of plan.mergeOrder) {
    const split = matchSplit(plan.splits, item);
    if (split && !used.has(split.index)) {
      used.add(split.index);
      out.push(split);
    }
  }
  for (const s of plan.splits) {
    if (!used.has(s.index)) out.push(s);
  }
  return out;
}

/** Filter to `--only` split indexes; empty only list means all. */
export function filterSplitsByOnly(splits: ParsedSplit[], onlyIndexes: number[]): ParsedSplit[] {
  if (onlyIndexes.length === 0) return splits;
  const want = new Set(onlyIndexes);
  return splits.filter(s => want.has(s.index));
}

export function parseOnlyIndexes(raw: string | undefined): number[] {
  if (!raw?.trim()) return [];
  const out: number[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    if (!part) continue;
    const n = parseInt(part, 10);
    if (!Number.isFinite(n) || n < 1) {
      throw new Error(`Invalid --only value "${part}" (expected positive split indexes, e.g. 1,3)`);
    }
    out.push(n);
  }
  return out;
}
