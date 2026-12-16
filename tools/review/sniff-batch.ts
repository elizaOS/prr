/**
 * Repo first-pass: one metadata table, desire vs dial, then cluster desired=yes.
 * WHY not per-PR runReview: that fetched patches and ran correctness on every desired PR.
 * WHY desire LLM chunks (~25 PRs): one 80-PR prompt 524'd on Cloudflare Messages proxies.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import ora from 'ora';
import type { Config } from '../../shared/config.js';
import { githubApiForConfig } from '../prr/github/api.js';
import { githubCacheOptionsFromConfig } from '../../shared/github-cache-options.js';
import { parseRepoUrl, isDocsPlaceholderRepo } from '../prr/github/types.js';
import { LLMClient } from '../prr/llm/client.js';
import { AnthropicHttpError } from '../../shared/llm/anthropic-gateway.js';
import { debug, formatNumber } from '../../shared/logger.js';
import { EmptyLlmBodyError } from '../prr/llm/llm-client-types.js';
import type { ReviewOptions } from './cli.js';
import {
  applySniffClose,
  parseBatchDesire,
  sniffUnsureNoGuides,
  type SniffDesired,
  type SniffResult,
  type SniffVerdict,
} from './parse-sniff.js';
import {
  compileRepoGuidesWithLlm,
  loadOrCompileRepoGuides,
  repoGuidesCacheRoot,
  type CompiledRepoGuides,
} from './repo-guides.js';
import {
  clusterPrsWithLlm,
  formatOpenPrMetadataRow,
  loadOpenPrFileSummaries,
} from '../plan-merges/cluster.js';
import { loadRelatedIssueDigests } from '../plan-merges/related-issues.js';
import {
  DEFAULT_PLAN_MERGES_PATH,
  fingerprintOpenPrs,
  formatPlanMerges,
  parsePlanMerges,
  shouldRewritePlanMerges,
  type PlanMergesFile,
} from '../plan-merges/parse.js';

export interface SniffBatchRow {
  number: number;
  title: string;
  desired?: SniffDesired;
  verdict?: SniffVerdict;
  why?: string;
  closed: boolean;
  dryRun: boolean;
  error?: string;
}

/** WHY a file: 80-row sniff tables wrap in the terminal; humans need close / unsure first. */
export const DEFAULT_SNIFF_MD = '.sniff.md';
const SNIFF_CONSOLE_TITLE = 72;

const BATCH_DESIRE_PROMPT = `You are doing a maintainer first-pass DESIRE check on many open PRs at once. You see titles, file names (not diffs), related_issues / related_prs (GitHub closing links + #N in title/branch/body, classified as Issue vs PR), and ONE compiled repo dial for this base branch (AGENTS.md / CONTRIBUTORS.md / CONTRIBUTING.md). You do NOT fix code. You do NOT judge bugs. You do NOT cluster duplicates.

Desired is the dial (the spec), not taste:
- Ask only: does this PR match the dial's keep-open / close / protected rules?
- If the dial does not say to reject this class of PR, do not invent "maintainers would not want this".
- If the dial is empty or missing, answer DESIRED: unsure.

Issue linkage:
- related_issues lists GitHub Issues this PR is about (closes = sidebar linked issue; body/title/branch = inferred). If related_issues has any #N, treat "must link the issue" as satisfied — do not close for a missing Fixes line.
- related_prs are other pull requests (follow-ups, siblings), not issue cards. They show lineage; the dial may still want an Issue for non-trivial source work.
- Do NOT answer DESIRED: unsure because body: is truncated. related_issues is the complete linkage we found.
- If related_issues is (none found) and no_issue: true, the author said there is no issue. If (none found) without no_issue, apply the dial's issue-required rule.

For EVERY PR number in the table, output exactly:

#123 DESIRED: yes|no|unsure
WHY: one or two sentences citing the dial and the related issue when present
NOTE:
markdown for the submitter (required when DESIRED is no: why + what to do next)
END_NOTE
`;

/**
 * PRs per desire `complete()`. `--limit` still caps how many PRs we sniff this run.
 * WHY 25: 80 titles + file lists on one Messages POST 524'd through custom Anthropic proxies.
 */
export const DEFAULT_SNIFF_DESIRE_BATCH = 25;
const SNIFF_DESIRE_BATCH_CAP = 80;
/** Cap on concatenated PR metadata in one desire POST (dial is extra). WHY: file-name lists vary; 25 huge PRs can still 524. */
export const DEFAULT_SNIFF_DESIRE_TABLE_CHARS = 24_000;
/** WHY 8k not 64k: sniff output is a few lines per PR; a 64k ceiling keeps Cloudflare waiting on decode. */
export const SNIFF_DESIRE_MAX_OUTPUT_TOKENS = 8_192;

/**
 * @param limit 0 or negative = no cap (all open PRs). GitHub list order is newest-updated first.
 */
export function selectOpenPrsForSniff<T>(prs: T[], limit: number): T[] {
  if (!Number.isFinite(limit) || limit <= 0) return prs;
  return prs.slice(0, limit);
}

/** Clamp 1–80. Invalid → default 25. */
export function clampSniffDesireBatchSize(n: number): number {
  if (!Number.isFinite(n) || n < 1) return DEFAULT_SNIFF_DESIRE_BATCH;
  return Math.min(Math.floor(n), SNIFF_DESIRE_BATCH_CAP);
}

/**
 * WHY slice not one giant table: Cloudflare 524 is origin timeout on large POSTs.
 * Chunking keeps `--limit 80` (queue width) without one 80-PR prompt.
 */
export function chunkList<T>(items: T[], size: number): T[][] {
  const n = clampSniffDesireBatchSize(size);
  if (items.length === 0) return [];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));
  return out;
}

export function sniffDesireTableCharBudget(): number {
  const raw = process.env.PRR_REVIEW_DESIRE_BATCH_CHARS?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const n = Number(raw);
    if (n >= 4_000 && n <= 200_000) return n;
  }
  return DEFAULT_SNIFF_DESIRE_TABLE_CHARS;
}

/**
 * Pack PRs until count or table-char budget. Ideal N is not a constant — 25 short titles ≠ 25 huge file lists.
 */
export function packChunksByBudget<T>(
  items: T[],
  opts: { maxCount: number; maxChars: number; measure: (item: T) => number }
): T[][] {
  const maxCount = clampSniffDesireBatchSize(opts.maxCount);
  const maxChars = Math.max(4_000, opts.maxChars);
  const out: T[][] = [];
  let cur: T[] = [];
  let chars = 0;
  for (const item of items) {
    const n = Math.max(1, opts.measure(item));
    if (cur.length > 0 && (cur.length >= maxCount || chars + n > maxChars)) {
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

export function isSniffDesireTimeoutError(e: unknown): boolean {
  if (e instanceof AnthropicHttpError) {
    return e.status === 408 || e.status === 504 || e.status === 522 || e.status === 524;
  }
  const msg = e instanceof Error ? e.message : String(e);
  return /\b524\b|\b522\b/.test(msg);
}

/**
 * Split the chunk; do not retry the same N.
 * WHY empty body: thinking often burns max_tokens with no text_delta (Cycles 83–86). Same size empties again.
 */
export function isSniffDesireSplitError(e: unknown): boolean {
  return isSniffDesireTimeoutError(e) || e instanceof EmptyLlmBodyError;
}

export function sniffSplitWarn(kind: 'desire' | 'issue-audit', n: number, empty: boolean): string {
  if (empty) {
    return (
      `${kind} empty LLM body with ${formatNumber(n)} row(s) — batch too large ` +
      `(thinking can burn max_tokens with no text). Halving and retrying; not the same size.`
    );
  }
  return `${kind} 524/timeout with ${formatNumber(n)} row(s) — halving and retrying.`;
}

/** Failed N → next pack cap (at least 1). WHY floor(N/2): same N empties/524s again. */
export function halveDesireBatchCap(failedCount: number): number {
  return Math.max(1, Math.floor(failedCount / 2));
}

export interface AdaptiveBatchScoreOptions<T> {
  items: T[];
  maxCount: number;
  maxChars: number;
  measure: (item: T) => number;
  /** Throws EmptyLlmBodyError / 524; success records results. */
  score: (chunk: T[], label: string) => Promise<void>;
  kind: 'desire' | 'issue-audit';
}

/**
 * Pack, score, on empty/524 half the cap and retry the failed items until N=1.
 * WHY not only split the failed chunk: later packed batches would still be too big.
 */
export async function scoreItemsAdaptiveBatches<T>(
  opts: AdaptiveBatchScoreOptions<T>
): Promise<void> {
  let cap = clampSniffDesireBatchSize(opts.maxCount);
  let pending = opts.items;
  let serial = 0;
  while (pending.length > 0) {
    serial += 1;
    const packed = packChunksByBudget(pending, {
      maxCount: cap,
      maxChars: opts.maxChars,
      measure: opts.measure,
    });
    const chunk = packed[0]!;
    const rest = pending.slice(chunk.length);
    const label = `batch ${formatNumber(serial)}/${formatNumber(packed.length)} n=${formatNumber(chunk.length)}`;
    try {
      await opts.score(chunk, label);
      pending = rest;
    } catch (err) {
      if (chunk.length > 1 && isSniffDesireSplitError(err)) {
        const next = halveDesireBatchCap(chunk.length);
        cap = Math.min(cap, next);
        if (cap >= chunk.length) cap = chunk.length - 1;
        console.warn(sniffSplitWarn(opts.kind, chunk.length, err instanceof EmptyLlmBodyError));
        console.warn(
          `Retrying from this chunk at cap ${formatNumber(cap)} until N=1.`
        );
        continue;
      }
      if (chunk.length === 1 && err instanceof EmptyLlmBodyError) {
        console.warn(
          `${opts.kind} empty LLM body on 1 row — retrying once (cannot half further).`
        );
        try {
          await opts.score(chunk, `${label} retry`);
          pending = rest;
        } catch (retryErr) {
          if (retryErr instanceof EmptyLlmBodyError) {
            console.warn(
              `${opts.kind} empty LLM body after retry on 1 row — omitting (needs_human).`
            );
            pending = rest;
            continue;
          }
          throw retryErr;
        }
        continue;
      }
      throw err;
    }
  }
}

/**
 * WHY split: a PR targeting a base with no guides must not inherit another branch's dial.
 */
export function splitPrsByDialPresence<T extends { baseBranch: string }>(
  prs: T[],
  hasGuides: (base: string) => boolean
): { withDial: T[]; withoutDial: T[] } {
  const withDial: T[] = [];
  const withoutDial: T[] = [];
  for (const p of prs) {
    if (hasGuides(p.baseBranch)) withDial.push(p);
    else withoutDial.push(p);
  }
  return { withDial, withoutDial };
}

export function groupPrsByBase<T extends { baseBranch: string }>(prs: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const p of prs) {
    const list = map.get(p.baseBranch) ?? [];
    list.push(p);
    map.set(p.baseBranch, list);
  }
  return map;
}

export function mergeRoleForPr(
  number: number,
  plan: PlanMergesFile | undefined
): { role: 'keep' | 'close' | 'leave'; keep?: number } | undefined {
  if (!plan) return undefined;
  for (const c of plan.clusters) {
    if (c.kind === 'leave' && c.leave === number) return { role: 'leave' };
    if (c.kind === 'keep_close') {
      if (c.keep === number) return { role: 'keep' };
      if (c.close.includes(number)) return { role: 'close', keep: c.keep };
    }
  }
  return undefined;
}

/** Queue column: desired ≠ "will not close" — dupes still CLOSE via do-merges. */
export function formatSniffQueueCell(
  row: SniffBatchRow,
  plan?: PlanMergesFile
): string {
  if (row.error) return 'error';
  if (row.desired === 'no' || row.verdict === 'close') {
    if (row.closed) return 'not desired (closed)';
    if (row.dryRun) return 'not desired (would close)';
    return 'not desired';
  }
  if (row.desired === 'unsure' || row.verdict === 'needs_human') return 'needs human';
  const merge = mergeRoleForPr(row.number, plan);
  if (merge?.role === 'keep') return 'desired — KEEP survivor';
  if (merge?.role === 'close') return `desired — CLOSE as dupe of #${merge.keep}`;
  if (merge?.role === 'leave') return 'desired — LEAVE (independent)';
  if (row.desired === 'yes') return 'desired';
  return row.verdict ?? '?';
}

function formatClusterSection(plan: PlanMergesFile | undefined, planNote: string): string {
  if (!plan || plan.clusters.length === 0) {
    return ['## Merge clusters (desired PRs only)', '', '_No desired PRs to cluster._', ''].join('\n');
  }
  const lines: string[] = [
    '## Merge clusters (desired PRs only)',
    '',
    '_KEEP/CLOSE here is duplicate folding, not the desire verdict. Desire=no PRs are not in this file._',
    '',
    `_${planNote}_`,
    '',
  ];
  for (const c of plan.clusters) {
    if (c.kind === 'leave') {
      lines.push(`- LEAVE #${c.leave}${c.why ? ` — ${c.why}` : ''}`);
    } else {
      const close = c.close.length ? `; CLOSE ${c.close.map((n) => `#${n}`).join(' ')}` : '';
      lines.push(`- KEEP #${c.keep}${close}${c.why ? ` — ${c.why}` : ''}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function clipSniffTitle(title: string): string {
  const t = (title || '').replace(/\s+/g, ' ').trim();
  if (t.length <= SNIFF_CONSOLE_TITLE) return t;
  return `${t.slice(0, SNIFF_CONSOLE_TITLE - 1)}…`;
}

function prUrl(owner: string, repo: string, n: number): string {
  return `https://github.com/${owner}/${repo}/pull/${n}`;
}

function sniffCounts(rows: SniffBatchRow[]): {
  keep_open: number;
  close: number;
  needs_human: number;
  error: number;
} {
  const counts = { keep_open: 0, close: 0, needs_human: 0, error: 0 };
  for (const r of rows) {
    if (r.error) counts.error += 1;
    else if (r.verdict) counts[r.verdict] += 1;
  }
  return counts;
}

function leftoverLeaveOnly(plan: PlanMergesFile | undefined): boolean {
  if (!plan || plan.clusters.length === 0) return false;
  return plan.clusters.every((c) => c.kind === 'leave');
}

function keepCloseClusters(plan: PlanMergesFile | undefined): number {
  if (!plan) return 0;
  return plan.clusters.filter((c) => c.kind === 'keep_close').length;
}

function formatSniffActionMdSection(
  heading: string,
  owner: string,
  repo: string,
  rows: SniffBatchRow[]
): string[] {
  if (rows.length === 0) return [];
  const lines = [`## ${heading} (${formatNumber(rows.length)})`, ''];
  for (const r of rows) {
    lines.push(`### [#${r.number}](${prUrl(owner, repo, r.number)}) ${r.title}`);
    lines.push('');
    lines.push((r.error || r.why || '').trim() || '_no why_');
    lines.push('');
  }
  return lines;
}

export function formatSniffBatchMarkdown(
  owner: string,
  repo: string,
  rows: SniffBatchRow[],
  meta: { listed: number; limited: number; dryRun: boolean; planNote?: string },
  plan?: PlanMergesFile
): string {
  const counts = sniffCounts(rows);
  const wouldClose = rows.filter((r) => !r.error && r.verdict === 'close');
  const human = rows.filter((r) => !r.error && r.verdict === 'needs_human');
  const errors = rows.filter((r) => Boolean(r.error));
  const dupeClose = rows.filter((r) => {
    if (r.error || r.desired === 'no' || r.verdict === 'close') return false;
    return mergeRoleForPr(r.number, plan)?.role === 'close';
  });
  const lines: string[] = [
    `# Sniff: ${owner}/${repo} open PRs`,
    '',
    meta.dryRun
      ? '_Dry run — no GitHub comments or closes. Local .plan-merges.md is written only if the desired-PR fingerprint changed (or --force)._'
      : '_Live — DESIRED: no posts a note then closes. Dupes are do-merges, not this command._',
    '',
    `Listed ${formatNumber(meta.listed)} open PR(s), sniffed ${formatNumber(meta.limited)} (metadata only: no diffs).`,
    '',
    `_keep_open in the count table means **desired** (the dial kept the class of change). A desired PR may still be CLOSE in merge clusters (duplicate of a KEEP survivor)._`,
    '',
    `| Verdict | Count |`,
    `| --- | ---: |`,
    `| keep_open (desired) | ${formatNumber(counts.keep_open)} |`,
    `| close (not desired) | ${formatNumber(counts.close)} |`,
    `| needs_human | ${formatNumber(counts.needs_human)} |`,
    `| error | ${formatNumber(counts.error)} |`,
    '',
    ...formatSniffActionMdSection('Not desired — glance, then close', owner, repo, wouldClose),
    ...formatSniffActionMdSection('Needs human', owner, repo, human),
    ...formatSniffActionMdSection('Error', owner, repo, errors),
    ...formatSniffActionMdSection('Desired — CLOSE as duplicate (do-merges)', owner, repo, dupeClose),
    '## All sniffed',
    '',
    '| PR | Desired | Queue | Why |',
    '| --- | --- | --- | --- |',
  ];
  for (const r of rows) {
    const why = (r.error || r.why || '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
    const desired = r.desired ?? '';
    const queue = formatSniffQueueCell(r, plan).replace(/\|/g, '\\|');
    lines.push(
      `| [#${r.number}](https://github.com/${owner}/${repo}/pull/${r.number}) ${r.title.replace(/\|/g, '\\|')} | ${desired} | ${queue} | ${why} |`
    );
  }
  lines.push('');
  return lines.join('\n') + '\n' + formatClusterSection(plan, meta.planNote ?? '');
}

export interface FormatSniffBatchConsoleOptions {
  listed: number;
  mdPath: string;
  plan?: PlanMergesFile;
  planPath?: string;
  planSkippedFresh?: boolean;
  dryRun: boolean;
  posted: boolean;
}

/**
 * Terminal list: not-desired / needs_human / error / dupe CLOSE.
 * WHY not the markdown table: pipes wrap; leftover LEAVE buries the close candidates.
 */
export function formatSniffBatchConsole(
  owner: string,
  repo: string,
  rows: SniffBatchRow[],
  opts: FormatSniffBatchConsoleOptions
): string {
  const counts = sniffCounts(rows);
  const wouldClose = rows.filter((r) => !r.error && r.verdict === 'close');
  const human = rows.filter((r) => !r.error && r.verdict === 'needs_human');
  const errors = rows.filter((r) => Boolean(r.error));
  const dupeClose = rows.filter((r) => {
    if (r.error || r.desired === 'no' || r.verdict === 'close') return false;
    return mergeRoleForPr(r.number, opts.plan)?.role === 'close';
  });
  const closed = rows.filter((r) => r.closed).length;
  const mode = opts.posted
    ? `closed ${formatNumber(closed)}`
    : opts.dryRun
      ? 'dry run — pass --post to close not-desired'
      : 'not posted';
  const lines: string[] = [
    `${owner}/${repo} — sniffed ${formatNumber(rows.length)} of ${formatNumber(opts.listed)} open PR(s) (${mode})`,
    '',
    `  desired ${formatNumber(counts.keep_open)}   not desired ${formatNumber(counts.close)}   needs_human ${formatNumber(counts.needs_human)}   error ${formatNumber(counts.error)}`,
  ];

  const pushSection = (title: string, empty: string, list: SniffBatchRow[]): void => {
    lines.push('');
    if (list.length === 0) {
      lines.push(empty);
      return;
    }
    lines.push(title);
    for (const r of list) {
      lines.push(`  #${r.number}  ${clipSniffTitle(r.title)}`);
      const why = (r.error || r.why || '').replace(/\s+/g, ' ').trim();
      if (why) lines.push(`          ${why}`);
      lines.push(`          ${prUrl(owner, repo, r.number)}`);
    }
  };

  pushSection(
    opts.dryRun
      ? `not desired (${formatNumber(wouldClose.length)}) — glance, then close with --post`
      : `not desired (${formatNumber(wouldClose.length)}) — close on GitHub`,
    'not desired: none',
    wouldClose
  );
  pushSection(
    `needs_human (${formatNumber(human.length)}) — could not score (empty LLM / lever / no dial)`,
    'needs_human: none',
    human
  );
  pushSection(`error (${formatNumber(errors.length)})`, 'error: none', errors);
  pushSection(
    `desired CLOSE as dupe (${formatNumber(dupeClose.length)}) — do-merges, not --post`,
    'dupe CLOSE: none',
    dupeClose
  );

  lines.push('');
  if (leftoverLeaveOnly(opts.plan)) {
    lines.push(
      `WARNING: clustering wrote ${formatNumber(opts.plan!.clusters.length)} leftover LEAVE — do not do-merges (empty cluster LLM?).`
    );
  } else if (opts.planPath) {
    const n = keepCloseClusters(opts.plan);
    lines.push(
      opts.planSkippedFresh
        ? `plan fresh (${opts.planPath}); KEEP/CLOSE clusters: ${formatNumber(n)}`
        : `wrote ${opts.planPath}; KEEP/CLOSE clusters: ${formatNumber(n)}`
    );
  }

  lines.push(`${formatNumber(counts.keep_open)} desired — full table: ${opts.mdPath}`);
  return lines.join('\n');
}

export async function runSniffRepo(
  input: string,
  config: Config,
  options: ReviewOptions
): Promise<{
  markdown: string;
  rows: SniffBatchRow[];
  listed: number;
  plan?: PlanMergesFile;
  planPath?: string;
  planSkippedFresh?: boolean;
}> {
  const spec = parseRepoUrl(input);
  if (!spec) {
    throw new Error(`Expected a repo (owner/repo or GitHub URL), got: ${input}`);
  }
  const { owner, repo } = spec;
  if (isDocsPlaceholderRepo(owner, repo)) {
    throw new Error(
      '"owner/repo" is a docs placeholder. Use a real GitHub repo, e.g. elizaos/eliza --limit 20 --dry-run.'
    );
  }
  const github = githubApiForConfig(config);
  const llm = new LLMClient(config);
  const spinner = ora();
  spinner.start(`Listing open PRs in ${owner}/${repo}…`);
  const listed = await github.getOpenPRs(owner, repo, options.baseBranch);
  const selected = selectOpenPrsForSniff(listed, options.limit);
  spinner.succeed(
    `${formatNumber(listed.length)} open PR(s)` +
      (options.limit > 0 ? `, first ${formatNumber(selected.length)}` : '')
  );

  const dryRun = !options.post;

  spinner.start('Fetching file names…');
  const fileSummaries = await loadOpenPrFileSummaries(github, owner, repo, selected);
  spinner.succeed('File names loaded');

  spinner.start('Resolving related issues…');
  const relatedByNumber = await loadRelatedIssueDigests(github, owner, repo, selected);
  const withIssue = [...relatedByNumber.values()].filter((d) => d.issues.length > 0).length;
  spinner.succeed(
    `Related issues: ${formatNumber(withIssue)}/${formatNumber(selected.length)} PR(s) linked to an issue`
  );

  const ghCache = githubCacheOptionsFromConfig(config);
  const cacheRoot = repoGuidesCacheRoot(ghCache?.dir);
  const dialByBase = new Map<string, CompiledRepoGuides>();
  const bases = [...new Set(selected.map((p) => p.baseBranch))];
  for (const branch of bases) {
    spinner.start(`Loading dial on ${branch}…`);
    const guides = await loadOrCompileRepoGuides({
      github,
      owner,
      repo,
      branch,
      cacheRoot,
      compile: compileRepoGuidesWithLlm(llm, config.llmModel),
    });
    dialByBase.set(branch, guides);
    if (guides.presentPaths.length === 0) {
      spinner.warn(`No AGENTS.md / CONTRIBUTING.md on ${branch}`);
    } else {
      spinner.succeed(`Dial ${guides.cacheHit ? 'cached' : 'compiled'} (${branch})`);
    }
  }

  const hasGuides = (base: string) => (dialByBase.get(base)?.presentPaths.length ?? 0) > 0;
  const { withDial, withoutDial } = splitPrsByDialPresence(selected, hasGuides);

  const desireByNumber: Map<number, SniffResult> = new Map();
  const noGuide = sniffUnsureNoGuides();
  for (const p of withoutDial) {
    desireByNumber.set(p.number, noGuide);
  }

  const desireBatch = clampSniffDesireBatchSize(options.desireBatch);
  const tableCharBudget = sniffDesireTableCharBudget();
  const byBase = groupPrsByBase(withDial);
  for (const [branch, prs] of byBase) {
    const guides = dialByBase.get(branch)!;
    const formatRow = (pr: (typeof prs)[number]) =>
      formatOpenPrMetadataRow(
        pr,
        fileSummaries.get(pr.number) ?? {
          files: '(files unavailable)',
          additions: 0,
          deletions: 0,
          fileCount: pr.changedFiles,
        },
        relatedByNumber.get(pr.number)
      );
    await scoreItemsAdaptiveBatches({
      items: prs,
      maxCount: desireBatch,
      maxChars: tableCharBudget,
      measure: (pr) => formatRow(pr).length,
      kind: 'desire',
      score: async (chunk, label) => {
        const table = chunk.map(formatRow).join('\n\n');
        spinner.start(`Desire check (${branch}, ${formatNumber(chunk.length)} PR(s), ${label})…`);
        const desireRes = await llm.complete(
          `Score DESIRED for each open PR targeting ${branch}. Use only this dial. Do not judge diffs. Do not cluster.

Dial on ${branch} (from ${guides.presentPaths.join(', ')}):
${guides.compiled || '(no compiled dial)'}

Open PRs targeting ${branch} (${label}; only these numbers):
${table}
`,
          BATCH_DESIRE_PROMPT,
          {
            model: config.llmModel,
            phase: 'sniff-desire-batch',
            maxOutputTokens: SNIFF_DESIRE_MAX_OUTPUT_TOKENS,
            max504Retries: chunk.length > 1 ? 0 : undefined,
          }
        );
        const parsed = parseBatchDesire(
          desireRes.content.trim(),
          chunk.map((p) => p.number)
        );
        for (const [n, r] of parsed) desireByNumber.set(n, r);
      },
    });
    spinner.succeed(`Desire scored (${branch}, ${formatNumber(prs.length)} PR(s))`);
  }

  const rows: SniffBatchRow[] = [];
  for (const pr of selected) {
    const sniff = desireByNumber.get(pr.number) ?? sniffUnsureNoGuides('Batch desire omitted this PR.');
    let closed = false;
    if (sniff.verdict === 'close' && options.post) {
      try {
        const applied = await applySniffClose({
          github,
          owner,
          repo,
          prNumber: pr.number,
          sniff,
          post: true,
        });
        closed = applied.closed;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        debug('Sniff batch close failed', { number: pr.number, msg });
        rows.push({
          number: pr.number,
          title: pr.title,
          desired: sniff.desired,
          verdict: sniff.verdict,
          why: sniff.why,
          closed: false,
          dryRun,
          error: msg,
        });
        continue;
      }
    }
    rows.push({
      number: pr.number,
      title: pr.title,
      desired: sniff.desired,
      verdict: sniff.verdict,
      why: sniff.why,
      closed,
      dryRun,
    });
  }

  const desiredPrs = selected.filter((p) => desireByNumber.get(p.number)?.desired === 'yes');
  let plan: PlanMergesFile | undefined;
  let planPath: string | undefined;
  let planSkippedFresh = false;
  let planNote = '';

  if (desiredPrs.length > 0) {
    const fingerprint = fingerprintOpenPrs(desiredPrs);
    const existing = existsSync(DEFAULT_PLAN_MERGES_PATH)
      ? readFileSync(DEFAULT_PLAN_MERGES_PATH, 'utf8')
      : undefined;
    if (!shouldRewritePlanMerges(existing, fingerprint, options.forcePlan) && existing) {
      plan = parsePlanMerges(existing);
      planPath = DEFAULT_PLAN_MERGES_PATH;
      planSkippedFresh = true;
      planNote = `${DEFAULT_PLAN_MERGES_PATH} unchanged (fingerprint match). Pass --force to rewrite.`;
      spinner.succeed(planNote);
    } else {
      spinner.start(`Clustering ${formatNumber(desiredPrs.length)} desired PR(s)…`);
      try {
        const { plan: clustered } = await clusterPrsWithLlm({
          owner,
          repo,
          prs: desiredPrs,
          fileSummaries,
          llm,
          model: config.llmModel,
          relatedByNumber,
        });
        plan = clustered;
        writeFileSync(DEFAULT_PLAN_MERGES_PATH, formatPlanMerges(plan), 'utf8');
        planPath = DEFAULT_PLAN_MERGES_PATH;
        planNote = `Wrote ${DEFAULT_PLAN_MERGES_PATH} for do-merges.`;
        spinner.succeed(planNote);
      } catch (err) {
        if (err instanceof EmptyLlmBodyError) {
          planNote =
            'Clustering returned empty LLM body — not writing leftover LEAVE. Do not do-merges.';
          spinner.fail(planNote);
        } else {
          throw err;
        }
      }
    }
  } else {
    spinner.warn('No desired PRs — skip clustering');
    planNote = 'No desired PRs — skip clustering.';
  }

  const markdown = formatSniffBatchMarkdown(
    owner,
    repo,
    rows,
    { listed: listed.length, limited: selected.length, dryRun, planNote },
    plan
  );
  return { markdown, rows, listed: listed.length, plan, planPath, planSkippedFresh };
}
