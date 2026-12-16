/**
 * LLM clustering of open PRs into KEEP/CLOSE/LEAVE.
 * Shared by plan-merges (all listed PRs) and review repo sniff (desired=yes only).
 */
import chalk from 'chalk';
import type { LLMClient } from '../prr/llm/client.js';
import { EmptyLlmBodyError } from '../prr/llm/llm-client-types.js';
import { AnthropicHttpError } from '../../shared/llm/anthropic-gateway.js';
import { formatNumber } from '../../shared/logger.js';
import {
  dedupeAssignedPrs,
  fingerprintOpenPrs,
  formatPlanMerges,
  parsePlanMerges,
  planMergesSystemPrompt,
  validatePlanAgainstOpenSet,
  type PlanMergesCluster,
  type PlanMergesFile,
} from './parse.js';
import {
  extractKeywordIssueRefs,
  formatRelatedIssueLines,
  type RelatedIssueDigest,
} from './related-issues.js';

export interface OpenPrClusterInput {
  number: number;
  title: string;
  body: string;
  branch: string;
  baseBranch: string;
  author: string;
  headSha: string;
  draft: boolean;
  changedFiles: number;
}

export interface OpenPrFileSummary {
  files: string;
  additions: number;
  deletions: number;
  fileCount: number;
}

/**
 * Body chars in the LLM row after extracting issue refs from the *full* body.
 * WHY not 160: desire marked unsure because "body truncated" hid `Fixes #N` past 160 chars.
 */
export const OPEN_PR_BODY_PROMPT_CHARS = 1_200;

/** GitHub linking keywords + owner/repo#n. Full body, not the snippet. */
export function extractPrIssueRefs(body: string): number[] {
  return extractKeywordIssueRefs(body);
}

export function prBodyDeclaresNoIssue(body: string): boolean {
  return /no issue tracks this|without (?:an? )?issue\b|no linked issue/i.test(body ?? '');
}

/** WHY LEAVE leftovers: fail closed — do not close a PR the model omitted. */
export function leftoverLeaves(
  clusters: PlanMergesCluster[],
  prs: Array<{ number: number; headSha: string }>
): PlanMergesCluster[] {
  const used = new Set<number>();
  for (const c of clusters) {
    if (c.kind === 'leave') used.add(c.leave);
    else {
      used.add(c.keep);
      for (const n of c.close) used.add(n);
    }
  }
  const extra: PlanMergesCluster[] = [];
  for (const p of prs) {
    if (!used.has(p.number)) {
      extra.push({ kind: 'leave', leave: p.number, leaveSha: p.headSha, why: 'not clustered' });
    }
  }
  return extra;
}

/** Default cluster POST width. WHY 12: desire emptied at 15 (Cycle 90); 225-in-one POST used 162k input tokens. */
export const DEFAULT_CLUSTER_LLM_BATCH = 12;
export const DEFAULT_CLUSTER_TABLE_CHARS = 24_000;

export function clusterLlmBatchSize(): number {
  const raw = process.env.PRR_REVIEW_CLUSTER_BATCH?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const n = Number(raw);
    if (n >= 1 && n <= 80) return n;
  }
  return DEFAULT_CLUSTER_LLM_BATCH;
}

export function clusterTableCharBudget(): number {
  const raw = process.env.PRR_REVIEW_CLUSTER_BATCH_CHARS?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const n = Number(raw);
    if (n >= 4_000 && n <= 200_000) return n;
  }
  return DEFAULT_CLUSTER_TABLE_CHARS;
}

function packClusterChunks<T>(
  items: T[],
  maxCount: number,
  maxChars: number,
  measure: (item: T) => number
): T[][] {
  const cap = Math.max(1, Math.min(80, Math.floor(maxCount)));
  const budget = Math.max(4_000, maxChars);
  const out: T[][] = [];
  let cur: T[] = [];
  let chars = 0;
  for (const item of items) {
    const n = Math.max(1, measure(item));
    if (cur.length > 0 && (cur.length >= cap || chars + n > budget)) {
      out.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(item);
    chars += n;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

function isClusterSplitError(e: unknown): boolean {
  if (e instanceof EmptyLlmBodyError) return true;
  if (e instanceof AnthropicHttpError) {
    return e.status === 408 || e.status === 504 || e.status === 522 || e.status === 524;
  }
  const msg = e instanceof Error ? e.message : String(e);
  return /\b524\b|\b522\b/.test(msg);
}

export function hasKeepCloseCluster(plan: PlanMergesFile): boolean {
  return plan.clusters.some((c) => c.kind === 'keep_close');
}

/** Drop per-chunk leftover-LEAVE then leftover-fill the full set. */
export function mergePlanMergesBatches(params: {
  owner: string;
  repo: string;
  fingerprint: string;
  prs: Array<{ number: number; headSha: string }>;
  batches: PlanMergesFile[];
}): PlanMergesFile {
  const merged: PlanMergesCluster[] = [];
  for (const b of params.batches) {
    for (const c of b.clusters) {
      if (c.kind === 'leave' && c.why === 'not clustered') continue;
      merged.push(c);
    }
  }
  const deduped = dedupeAssignedPrs(merged);
  const clusters = [...deduped.clusters, ...leftoverLeaves(deduped.clusters, params.prs)];
  return {
    owner: params.owner,
    repo: params.repo,
    fingerprint: params.fingerprint,
    clusters,
  };
}

function attachShas(
  clusters: PlanMergesCluster[],
  shaByNumber: Map<number, string>
): PlanMergesCluster[] {
  return clusters.map((c) => {
    if (c.kind === 'leave') {
      return { ...c, leaveSha: shaByNumber.get(c.leave) ?? c.leaveSha };
    }
    return { ...c, keepSha: shaByNumber.get(c.keep) ?? c.keepSha };
  });
}

export function formatOpenPrMetadataRow(
  pr: OpenPrClusterInput,
  files: OpenPrFileSummary,
  related?: RelatedIssueDigest
): string {
  const refs = related?.issues.map((r) => r.number) ?? extractPrIssueRefs(pr.body);
  const compact = (pr.body || '').replace(/\s+/g, ' ').trim();
  const snippet =
    compact.length > OPEN_PR_BODY_PROMPT_CHARS
      ? `${compact.slice(0, OPEN_PR_BODY_PROMPT_CHARS)}…`
      : compact;
  const issues =
    refs.length > 0 ? [...new Set(refs)].map((n) => `#${n}`).join(' ') : '(none found)';
  const noIssue = prBodyDeclaresNoIssue(pr.body);
  return (
    `#${pr.number} @${pr.author} ${pr.draft ? '[draft] ' : ''}${pr.branch} → ${pr.baseBranch} sha=${pr.headSha.slice(0, 7)}` +
    ` +${formatNumber(files.additions)}/-${formatNumber(files.deletions)} files=${formatNumber(files.fileCount)}\n` +
    `  title: ${pr.title}\n` +
    `  files: ${files.files}\n` +
    `${formatRelatedIssueLines(related)}\n` +
    `  issues: ${issues}${noIssue ? ' no_issue: true' : ''}\n` +
    `  body: ${snippet || '(none)'}`
  );
}

export async function loadOpenPrFileSummaries(
  github: {
    getPRFiles: (
      owner: string,
      repo: string,
      prNumber: number
    ) => Promise<Array<{ filename: string; additions: number; deletions: number }>>;
  },
  owner: string,
  repo: string,
  prs: OpenPrClusterInput[]
): Promise<Map<number, OpenPrFileSummary>> {
  const out = new Map<number, OpenPrFileSummary>();
  for (const pr of prs) {
    try {
      // WHY getPRFiles sums: pulls.list often omits additions/deletions; names+counts cluster without patches.
      const names = await github.getPRFiles(owner, repo, pr.number);
      const additions = names.reduce((s, f) => s + f.additions, 0);
      const deletions = names.reduce((s, f) => s + f.deletions, 0);
      out.set(pr.number, {
        additions,
        deletions,
        fileCount: names.length,
        files: names
          .slice(0, 24)
          .map((f) => f.filename)
          .join(', '),
      });
    } catch {
      out.set(pr.number, {
        additions: 0,
        deletions: 0,
        fileCount: pr.changedFiles,
        files: '(files unavailable)',
      });
    }
  }
  return out;
}

export function finalizeClustersFromLlm(params: {
  owner: string;
  repo: string;
  fingerprint: string;
  llmContent: string;
  prs: Array<{ number: number; headSha: string }>;
}): { plan: PlanMergesFile; dropped: number; stripped: number } {
  const shaByNumber = new Map(params.prs.map((p) => [p.number, p.headSha]));
  const known = new Set(params.prs.map((p) => p.number));
  const wrapped = `repo: ${params.owner}/${params.repo}\nfingerprint: ${params.fingerprint}\n\n${params.llmContent}`;
  let clusters = attachShas(parsePlanMerges(wrapped).clusters, shaByNumber);
  const { ok, dropped } = validatePlanAgainstOpenSet(clusters, known);
  clusters = [...ok, ...leftoverLeaves(ok, params.prs)];
  const deduped = dedupeAssignedPrs(clusters);
  clusters = [...deduped.clusters, ...leftoverLeaves(deduped.clusters, params.prs)];
  return {
    plan: {
      owner: params.owner,
      repo: params.repo,
      fingerprint: params.fingerprint,
      clusters,
    },
    dropped,
    stripped: deduped.stripped,
  };
}

export async function clusterPrsWithLlm(params: {
  owner: string;
  repo: string;
  prs: OpenPrClusterInput[];
  fileSummaries: Map<number, OpenPrFileSummary>;
  llm: LLMClient;
  model: string;
  relatedByNumber?: Map<number, RelatedIssueDigest>;
}): Promise<{ plan: PlanMergesFile; dropped: number; stripped: number }> {
  const fingerprint = fingerprintOpenPrs(params.prs);
  const rowOf = (pr: OpenPrClusterInput) =>
    formatOpenPrMetadataRow(
      pr,
      params.fileSummaries.get(pr.number) ?? {
        files: '(files unavailable)',
        additions: 0,
        deletions: 0,
        fileCount: pr.changedFiles,
      },
      params.relatedByNumber?.get(pr.number)
    );

  const completeChunk = async (chunk: OpenPrClusterInput[]): Promise<string> => {
    const user = `Cluster these open PRs in ${params.owner}/${params.repo}. Every number below must appear in KEEP, CLOSE, or LEAVE.

${chunk.map(rowOf).join('\n\n')}
`;
    const res = await params.llm.complete(user, planMergesSystemPrompt(), {
      model: params.model,
      phase: 'plan-merges',
      maxOutputTokens: 8_192,
      max504Retries: chunk.length > 1 ? 0 : undefined,
    });
    if (!res.content.trim()) {
      throw new EmptyLlmBodyError(
        'plan-merges: empty LLM body — not leftover-LEAVE (batch too large / thinking burned max_tokens)'
      );
    }
    return res.content;
  };

  const batches: PlanMergesFile[] = [];
  let dropped = 0;
  let stripped = 0;
  let cap = clusterLlmBatchSize();
  const maxChars = clusterTableCharBudget();
  let pending = params.prs;
  let serial = 0;

  while (pending.length > 0) {
    serial += 1;
    const packed = packClusterChunks(pending, cap, maxChars, (pr) => rowOf(pr).length);
    const chunk = packed[0]!;
    const rest = pending.slice(chunk.length);
    const label = `cluster ${formatNumber(serial)} n=${formatNumber(chunk.length)}`;
    try {
      const llmContent = await completeChunk(chunk);
      const result = finalizeClustersFromLlm({
        owner: params.owner,
        repo: params.repo,
        fingerprint,
        llmContent,
        prs: chunk,
      });
      dropped += result.dropped;
      stripped += result.stripped;
      batches.push(result.plan);
      pending = rest;
    } catch (err) {
      if (chunk.length > 1 && isClusterSplitError(err)) {
        const next = Math.max(1, Math.floor(chunk.length / 2));
        cap = Math.min(cap, next);
        if (cap >= chunk.length) cap = chunk.length - 1;
        console.warn(
          `cluster empty LLM / 524 with ${formatNumber(chunk.length)} PR(s) — batch too large. ` +
            `Halving cap to ${formatNumber(cap)}; not leftover-LEAVE.`
        );
        continue;
      }
      if (chunk.length === 1 && err instanceof EmptyLlmBodyError) {
        console.warn(`cluster empty LLM body on 1 PR — retrying once (${label}).`);
        try {
          const llmContent = await completeChunk(chunk);
          const result = finalizeClustersFromLlm({
            owner: params.owner,
            repo: params.repo,
            fingerprint,
            llmContent,
            prs: chunk,
          });
          dropped += result.dropped;
          stripped += result.stripped;
          batches.push(result.plan);
        } catch (retryErr) {
          if (retryErr instanceof EmptyLlmBodyError) {
            console.warn(
              `cluster empty LLM body after retry on PR #${chunk[0]!.number} — LEAVE (not clustered).`
            );
            pending = rest;
            continue;
          }
          throw retryErr;
        }
        pending = rest;
        continue;
      }
      throw err;
    }
  }

  const plan = mergePlanMergesBatches({
    owner: params.owner,
    repo: params.repo,
    fingerprint,
    prs: params.prs,
    batches,
  });
  if (!hasKeepCloseCluster(plan) && params.prs.length > 1) {
    throw new EmptyLlmBodyError(
      'plan-merges: no KEEP/CLOSE after split clustering — not leftover-LEAVE'
    );
  }
  if (dropped > 0) {
    console.log(chalk.yellow(`Dropped ${formatNumber(dropped)} cluster(s) with unknown PR numbers.`));
  }
  if (stripped > 0) {
    console.log(chalk.yellow(`Removed ${formatNumber(stripped)} overlapping PR assignment(s).`));
  }
  return { plan, dropped, stripped };
}

export { formatPlanMerges, fingerprintOpenPrs };
