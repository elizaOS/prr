/**
 * Parse issue-audit VERDICT lines.
 * WHY omit → needs_human: empty Anthropic bodies (Cycle 83) look like success; missing numbers must not become keep/resolved.
 */
import {
  canMarkAlreadyResolved,
  hasInFlightRelatedPr,
  isCloserStillOpen,
  PARTIAL_DELIVERY_WHY_PREFIX,
  type ClosingPull,
  type IssueTrackerInput,
  type RelatedRefStatus,
} from './issue-resolved.js';

export type IssueAuditVerdict = 'keep' | 'already_resolved' | 'out_of_spec' | 'needs_human';

export interface IssueAuditResult {
  verdict: IssueAuditVerdict;
  why: string;
}

const VERDICT_ALIASES: Record<string, IssueAuditVerdict> = {
  keep: 'keep',
  keep_open: 'keep',
  open: 'keep',
  already_resolved: 'already_resolved',
  alreadyresolved: 'already_resolved',
  resolved: 'already_resolved',
  done: 'already_resolved',
  out_of_spec: 'out_of_spec',
  outofspec: 'out_of_spec',
  wontfix: 'out_of_spec',
  unsure: 'needs_human',
  human: 'needs_human',
  needs_human: 'needs_human',
};

export function parseIssueAuditVerdictToken(raw: string): IssueAuditVerdict | undefined {
  const trimmed = raw.trim().toLowerCase().replace(/-/g, '_').split(/[\s,;:]+/)[0] ?? '';
  const key = trimmed.replace(/-+/g, '_');
  if (key === 'already-resolved' || key === 'already_resolved') return 'already_resolved';
  if (key === 'out-of-spec' || key === 'out_of_spec') return 'out_of_spec';
  return VERDICT_ALIASES[key];
}

function parseWhy(block: string): string {
  const m = block.match(/WHY:\s*([^\n]+)/i);
  return (m?.[1] ?? '').trim();
}

/** WHY demote only: never promote keep → already_resolved; metadata can look “done” on an epic. */
export function applyResolvedGate(
  result: IssueAuditResult,
  issue: IssueTrackerInput,
  closingPrs: ClosingPull[] | undefined,
  related?: RelatedRefStatus[]
): IssueAuditResult {
  if (result.verdict !== 'already_resolved') return result;
  if (canMarkAlreadyResolved(issue, closingPrs, related)) return result;
  const why = result.why.trim();
  const prefix = hasInFlightRelatedPr(related)
    ? 'related open PR, not done. '
    : PARTIAL_DELIVERY_WHY_PREFIX;
  const prefixed = why.startsWith(prefix) ? why : `${prefix}${why}`.trim();
  return { verdict: 'keep', why: prefixed };
}

/**
 * LLM skipped a row. If linkage shows in-flight work, keep — not needs_human (Cycle 92 #31385).
 * WHY not invent already_resolved: omit must not close a card the model never scored.
 */
export function fillOmittedIssueAudit(
  issue: IssueTrackerInput,
  closingPrs: ClosingPull[] | undefined,
  related?: RelatedRefStatus[]
): IssueAuditResult {
  const closers = closingPrs ?? [];
  if (closers.some(isCloserStillOpen) || hasInFlightRelatedPr(related)) {
    return {
      verdict: 'keep',
      why: 'Omitted by LLM; open closer or related open PR — still in flight.',
    };
  }
  return issueAuditOmitted();
}

export function parseBatchIssueAudit(
  raw: string,
  expectedNumbers: number[]
): Map<number, IssueAuditResult> {
  const blocks = new Map<number, string>();
  const re = /#(\d+)\s+VERDICT:\s*([^\n]+)/gi;
  const hits: Array<{ number: number; index: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    hits.push({ number: parseInt(m[1]!, 10), index: m.index });
  }
  for (let i = 0; i < hits.length; i++) {
    const start = hits[i]!.index;
    const end = i + 1 < hits.length ? hits[i + 1]!.index : raw.length;
    blocks.set(hits[i]!.number, raw.slice(start, end));
  }

  const out = new Map<number, IssueAuditResult>();
  for (const n of expectedNumbers) {
    const block = blocks.get(n);
    if (!block) {
      out.set(n, issueAuditOmitted());
      continue;
    }
    const token = block.match(/VERDICT:\s*(.+)/i)?.[1]?.trim() ?? '';
    const verdict = parseIssueAuditVerdictToken(token) ?? 'needs_human';
    out.set(n, { verdict, why: parseWhy(block) });
  }
  return out;
}

export const ISSUE_AUDIT_OMITTED_WHY = 'Batch issue audit omitted this issue';

export function issueAuditOmitted(): IssueAuditResult {
  return {
    verdict: 'needs_human',
    why: ISSUE_AUDIT_OMITTED_WHY,
  };
}

export function isIssueAuditOmitted(result: IssueAuditResult): boolean {
  return result.verdict === 'needs_human' && result.why === ISSUE_AUDIT_OMITTED_WHY;
}

/** WHY distinct from omitted: empty dial is a spec problem; missing a row is an LLM/timeout problem. */
export function issueAuditUnsureNoGuides(): IssueAuditResult {
  return {
    verdict: 'needs_human',
    why: 'No AGENTS.md / CONTRIBUTORS.md / CONTRIBUTING.md on the default branch — cannot score this issue against a spec.',
  };
}
