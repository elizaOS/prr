/**
 * Strict already_resolved gate for issue audit.
 * WHY a code gate (not model-only): LLM will mark an epic “done” when one slice PR merged (#20732).
 * WHY one-way: we only demote illegal already_resolved → keep; we never invent resolved from metadata.
 */

export interface IssueTrackerInput {
  labels: string[];
  body: string;
}

export interface ClosingPull {
  number: number;
  title: string;
  state: string;
  merged: boolean;
}

const TRACKER_LABELS = new Set(['epic', 'tracker', 'meta']);
/** WHY not "project board" or leftover `- [ ]`: Eliza templates put both on ordinary bugs. */
const TRACKER_PHRASE = /parent tracker|coordination discussion/i;

export function isCloserMerged(p: ClosingPull): boolean {
  return p.merged === true || /^merged$/i.test(p.state.trim());
}

/**
 * OPEN and DRAFT are still in flight. Unmerged CLOSED is an abandoned closer — does not block
 * already_resolved (the merge that shipped is `merged`, not a closed-unmerged sibling).
 */
export function isCloserStillOpen(p: ClosingPull): boolean {
  if (isCloserMerged(p)) return false;
  const st = p.state.trim().toUpperCase();
  if (st === 'CLOSED') return false;
  return true;
}

/** Related #N that is a PR still in flight (not a GraphQL closer). Cycle 92 #30042 / #30936. */
export interface RelatedRefStatus {
  kind: 'issue' | 'pr' | 'unknown';
  state?: string;
}

export function isRelatedPrInFlight(ref: RelatedRefStatus): boolean {
  if (ref.kind !== 'pr') return false;
  const st = (ref.state ?? 'OPEN').trim().toUpperCase();
  if (st === 'MERGED' || st === 'CLOSED') return false;
  return true;
}

export function hasInFlightRelatedPr(related: RelatedRefStatus[] | undefined): boolean {
  return (related ?? []).some(isRelatedPrInFlight);
}

export function isIssueTracker(issue: IssueTrackerInput): boolean {
  for (const raw of issue.labels) {
    const name = raw.trim().toLowerCase();
    if (TRACKER_LABELS.has(name)) return true;
  }
  return TRACKER_PHRASE.test(issue.body ?? '');
}

/** All three must hold: not a tracker, ≥1 merged closer, no OPEN/DRAFT closer, no related OPEN PR. */
export function canMarkAlreadyResolved(
  issue: IssueTrackerInput,
  closingPrs: ClosingPull[] | undefined,
  related?: RelatedRefStatus[]
): boolean {
  if (isIssueTracker(issue)) return false;
  const list = closingPrs ?? [];
  if (list.length === 0) return false;
  if (!list.some(isCloserMerged)) return false;
  if (list.some(isCloserStillOpen)) return false;
  if (hasInFlightRelatedPr(related)) return false;
  return true;
}

export const PARTIAL_DELIVERY_WHY_PREFIX = 'partial delivery / tracker, not done. ';
