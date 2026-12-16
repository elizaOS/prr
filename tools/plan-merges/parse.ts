/**
 * Parse/format .plan-merges.md — KEEP/CLOSE/LEAVE ops for do-merges.
 * WHY a hard file: stdout suggestions are not idempotent and cannot be executed.
 */
import { createHash } from 'node:crypto';

export const DEFAULT_PLAN_MERGES_PATH = '.plan-merges.md';
export const PLAN_MERGES_CLOSE_MARKER = '<!-- plan-merges:close -->';

export interface OpenPrFingerprintRow {
  number: number;
  headSha: string;
}

export type PlanMergesCluster =
  | {
      kind: 'keep_close';
      keep: number;
      keepSha: string;
      close: number[];
      why: string;
      note: string;
    }
  | {
      kind: 'leave';
      leave: number;
      leaveSha: string;
      why: string;
    };

export interface PlanMergesFile {
  owner: string;
  repo: string;
  fingerprint: string;
  clusters: PlanMergesCluster[];
}

/** WHY SHA not titles: titles can change without the work changing; a new HEAD means KEEP may be stale. */
export function fingerprintOpenPrs(prs: OpenPrFingerprintRow[]): string {
  const lines = [...prs]
    .sort((a, b) => a.number - b.number)
    .map((p) => `${p.number}:${p.headSha.toLowerCase()}`)
    .join('\n');
  return createHash('sha256').update(lines, 'utf8').digest('hex');
}

export function parseFingerprint(md: string): string | undefined {
  return md.match(/^fingerprint:\s*(\S+)/m)?.[1]?.trim();
}

export function isPlanFresh(existingMd: string, fingerprint: string): boolean {
  return parseFingerprint(existingMd) === fingerprint;
}

/** WHY force: an edited plan should not be clobbered because SHAs still match. */
export function shouldRewritePlanMerges(
  existingMd: string | undefined,
  fingerprint: string,
  force: boolean
): boolean {
  if (force || !existingMd) return true;
  return !isPlanFresh(existingMd, fingerprint);
}

function parseNums(raw: string): number[] {
  const out: number[] = [];
  for (const m of raw.matchAll(/#?(\d+)/g)) {
    out.push(parseInt(m[1]!, 10));
  }
  return out;
}

function clusterBlocks(md: string): string[] {
  const parts = md.split(/^##\s+/m).slice(1);
  return parts.map((p) => p.trim()).filter(Boolean);
}

export function parsePlanMerges(md: string): PlanMergesFile {
  const ownerRepo = md.match(/^repo:\s*([^/\s]+)\/(\S+)/m);
  const owner = ownerRepo?.[1] ?? '';
  const repo = ownerRepo?.[2] ?? '';
  const fingerprint = parseFingerprint(md) ?? '';
  const clusters: PlanMergesCluster[] = [];

  for (const block of clusterBlocks(md)) {
    const keepM = block.match(/^KEEP:\s*(.+)$/im);
    const closeM = block.match(/^CLOSE:\s*(.+)$/im);
    const leaveM = block.match(/^LEAVE:\s*(.+)$/im);
    const shaM = block.match(/^head_sha:\s*(\S+)/im);
    const whyM = block.match(/^WHY:\s*(.+)$/im);
    const noteM = block.match(/NOTE:\s*\n([\s\S]*?)(?:\nEND_NOTE\b|$)/i);
    const why = (whyM?.[1] ?? '').trim();
    const note = (noteM?.[1] ?? '').trim();
    const sha = (shaM?.[1] ?? '').trim();

    if (leaveM) {
      const n = parseNums(leaveM[1]!)[0];
      if (n != null) {
        clusters.push({ kind: 'leave', leave: n, leaveSha: sha, why });
      }
      continue;
    }
    if (keepM) {
      const keep = parseNums(keepM[1]!)[0];
      const close = closeM ? parseNums(closeM[1]!) : [];
      if (keep != null) {
        clusters.push({
          kind: 'keep_close',
          keep,
          keepSha: sha,
          close: close.filter((c) => c !== keep),
          why,
          note,
        });
      }
    }
  }

  return { owner, repo, fingerprint, clusters };
}

export function formatPlanMerges(plan: PlanMergesFile): string {
  const lines: string[] = [
    '# plan-merges',
    '',
    `repo: ${plan.owner}/${plan.repo}`,
    `fingerprint: ${plan.fingerprint}`,
    '',
    'Queue ops only: KEEP one open PR, CLOSE the rest as duplicates. This is not merge-plan / merge-exec (split merge order).',
    'Stale KEEP head_sha is detected at do-merges time (skip that cluster). There is no STALE: op.',
    'Each PR number appears in at most one cluster.',
    '',
  ];
  let i = 1;
  for (const c of plan.clusters) {
    lines.push(`## Cluster ${i}`);
    i += 1;
    if (c.kind === 'leave') {
      lines.push(`LEAVE: #${c.leave}`);
      lines.push(`head_sha: ${c.leaveSha}`);
      if (c.why) lines.push(`WHY: ${c.why}`);
    } else {
      lines.push(`KEEP: #${c.keep}`);
      lines.push(`head_sha: ${c.keepSha}`);
      if (c.close.length) lines.push(`CLOSE: ${c.close.map((n) => `#${n}`).join(' ')}`);
      if (c.why) lines.push(`WHY: ${c.why}`);
      if (c.note) {
        lines.push('NOTE:');
        lines.push(c.note);
        lines.push('END_NOTE');
      }
    }
    lines.push('');
  }
  return lines.join('\n').trim() + '\n';
}

/** WHY one PR per cluster: otherwise do-merges could KEEP and CLOSE the same number. */
export function dedupeAssignedPrs(clusters: PlanMergesCluster[]): {
  clusters: PlanMergesCluster[];
  stripped: number;
} {
  const assigned = new Set<number>();
  const out: PlanMergesCluster[] = [];
  let stripped = 0;
  for (const c of clusters) {
    if (c.kind === 'leave') {
      if (assigned.has(c.leave)) {
        stripped += 1;
        continue;
      }
      assigned.add(c.leave);
      out.push(c);
      continue;
    }
    if (assigned.has(c.keep)) {
      stripped += 1;
      continue;
    }
    const close = c.close.filter((n) => n !== c.keep && !assigned.has(n));
    stripped += c.close.length - close.length;
    assigned.add(c.keep);
    for (const n of close) assigned.add(n);
    out.push({ ...c, close });
  }
  return { clusters: out, stripped };
}

/** WHY drop invented numbers: the LLM must not close PRs that were not in this run’s open set. */
export function validatePlanAgainstOpenSet(
  clusters: PlanMergesCluster[],
  known: Set<number>
): { ok: PlanMergesCluster[]; dropped: number } {
  const ok: PlanMergesCluster[] = [];
  let dropped = 0;
  for (const c of clusters) {
    const nums = c.kind === 'leave' ? [c.leave] : [c.keep, ...c.close];
    if (nums.every((n) => known.has(n))) ok.push(c);
    else dropped += 1;
  }
  return { ok, dropped };
}

const LLM_SYSTEM = `You cluster open GitHub pull requests so maintainers keep one survivor and close duplicates.

This tool exists because busy repos open many tiny fix/test PRs for the same helper (one package each). That is review tax. Prefer KEEP/CLOSE over LEAVE for those families.

Output only CLUSTER blocks (no other wrapping). Every PR number in the input table must appear exactly once. Do not invent numbers.

KEEP/CLOSE (not LEAVE) when any of:
- Overlapping files or the same intended patch
- Clone titles / the same mechanical helper across packages (e.g. truncateWellFormed, sentinel forgery, same dependabot action, same "bound the linear-time" test)
- Same-author micro-PRs that should have been one PR (same theme, sequential follow-up still open)

KEEP: usually the newest, already-reviewed, or largest file count. CLOSE the rest with a pointer — do-merges does not git-fold; the author continues on KEEP.
LEAVE only when the work is truly a different feature/bug (not the same helper copied N times).

Format:

## Cluster 1
KEEP: #123
CLOSE: #124 #125
WHY: one line
NOTE:
Continue on #123
END_NOTE

## Cluster 2
LEAVE: #90
WHY: independent feature
`;

export function planMergesSystemPrompt(): string {
  return LLM_SYSTEM;
}

export function formatCloseComment(cluster: Extract<PlanMergesCluster, { kind: 'keep_close' }>): string {
  const why = cluster.why || 'This pull request duplicates work that should continue on a single PR.';
  const note = cluster.note.trim();
  return [
    PLAN_MERGES_CLOSE_MARKER,
    '',
    `This is an automated **plan-merges** close. Continue on **#${cluster.keep}**.`,
    '',
    '## Why',
    '',
    why,
    note ? `\n${note}\n` : '',
    '',
    '## What you can do',
    '',
    `- Put remaining work on #${cluster.keep} (or a new stacked PR), then reopen if needed.`,
    '- Reply on this thread if this close looks wrong.',
    '',
  ].join('\n');
}
