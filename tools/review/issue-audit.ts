/**
 * Repo / single-issue first-pass: metadata + dial, no clone, no GitHub writes.
 * WHY not sniff: sniff clusters PRs into .plan-merges.md; this scores issue cards only.
 * WHY report-only: a merged slice PR must not close an epic (#20732).
 */
import ora from 'ora';
import type { Config } from '../../shared/config.js';
import { githubApiForConfig, type GitHubAPI } from '../prr/github/api.js';
import { githubCacheOptionsFromConfig } from '../../shared/github-cache-options.js';
import { parsePRUrl, parseRepoUrl, isDocsPlaceholderRepo } from '../prr/github/types.js';
import { LLMClient } from '../prr/llm/client.js';
import { formatNumber } from '../../shared/logger.js';
import type { ReviewOptions } from './cli.js';
import { OPEN_PR_BODY_PROMPT_CHARS } from '../plan-merges/cluster.js';
import { asNumberKeyedMap, extractHashNumbers } from '../plan-merges/related-issues.js';
import {
  compileRepoGuidesWithLlm,
  loadOrCompileRepoGuides,
  repoGuidesCacheRoot,
  type CompiledRepoGuides,
} from './repo-guides.js';
import {
  scoreItemsAdaptiveBatches,
  selectOpenPrsForSniff,
  sniffDesireTableCharBudget,
  SNIFF_DESIRE_MAX_OUTPUT_TOKENS,
} from './sniff-batch.js';
import {
  applyResolvedGate,
  fillOmittedIssueAudit,
  isIssueAuditOmitted,
  issueAuditOmitted,
  issueAuditUnsureNoGuides,
  parseBatchIssueAudit,
  type IssueAuditResult,
  type IssueAuditVerdict,
} from './parse-issue-audit.js';
import type { ClosingPull } from './issue-resolved.js';

export interface OpenIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  author: string;
  updatedAt: string;
  comments: number;
}

export interface IssueAuditRow {
  number: number;
  title: string;
  verdict: IssueAuditVerdict;
  why: string;
}

/** WHY a file: 80-row markdown tables wrap badly in a terminal. */
export const DEFAULT_ISSUE_AUDIT_MD = '.issues-audit.md';

const ISSUE_AUDIT_CONSOLE_TITLE = 72;

function countVerdicts(rows: IssueAuditRow[]): Record<IssueAuditVerdict, number> {
  const counts: Record<IssueAuditVerdict, number> = {
    keep: 0,
    already_resolved: 0,
    out_of_spec: 0,
    needs_human: 0,
  };
  for (const r of rows) counts[r.verdict]++;
  return counts;
}

function issueUrl(owner: string, repo: string, n: number): string {
  return `https://github.com/${owner}/${repo}/issues/${n}`;
}

function clipTitle(title: string): string {
  const t = (title || '').replace(/\s+/g, ' ').trim();
  if (t.length <= ISSUE_AUDIT_CONSOLE_TITLE) return t;
  return `${t.slice(0, ISSUE_AUDIT_CONSOLE_TITLE - 1)}…`;
}

const ISSUE_AUDIT_PROMPT = `You are doing a maintainer first-pass audit of GitHub **issue cards** (not pull requests). You see titles, labels, closing_prs (PRs GitHub linked as closing this issue), related #N classified as issue vs PR, and ONE compiled repo dial from AGENTS.md / CONTRIBUTORS.md / CONTRIBUTING.md. You do NOT fix code. You do NOT judge patches. You do NOT cluster duplicates.

Desired is the dial (the spec), not taste:
- Ask only: is this issue still a valid product/bug card, already shipped, or out of product scope?
- Ignore Keep/Close lines about branch names, rebase, CI, bun run verify, or PR evidence. Those are PR process, not issue policy.
- out_of_spec only for product-scope close rules (coverage-only, "do not open an issue for X", not-in-product).
- already_resolved only if closing_prs shows MERGED and no OPEN/DRAFT closer, and related has no OPEN PR. Unmerged CLOSED closers are abandoned, not in flight. Trackers/epics (epic/tracker/meta labels or "Parent tracker") with open linked PRs are keep (partial delivery). Contribute-template checkboxes and "Project board" links are not trackers. The code gate still wins if you get this wrong.
- related lines include kind and GitHub state (e.g. #30936 (pr OPEN)). An OPEN related PR is in-flight even when it is not listed under closing_prs.
- Output a VERDICT line for EVERY number in the table. Do not skip a row.
- If the dial is empty or missing, answer VERDICT: unsure.
- Do NOT answer unsure because body: is truncated. closing_prs and related are the complete linkage we found.

For EVERY issue number in the table, output exactly:

#123 VERDICT: keep|already_resolved|out_of_spec|unsure
WHY: one or two sentences citing the dial and closing_prs
`;

function sliceBody(body: string): string {
  const compact = (body || '').replace(/\s+/g, ' ').trim();
  if (compact.length > OPEN_PR_BODY_PROMPT_CHARS) {
    return `${compact.slice(0, OPEN_PR_BODY_PROMPT_CHARS)}…`;
  }
  return compact || '(none)';
}

function formatCloserLine(closers: ClosingPull[]): string {
  if (closers.length === 0) return '(none)';
  return closers
    .map((p) => {
      const tag = p.merged || /^merged$/i.test(p.state) ? 'MERGED' : p.state.toUpperCase();
      return `#${p.number} ${tag}`;
    })
    .join('; ');
}

export function formatIssueMetadataRow(
  issue: OpenIssue,
  closers: ClosingPull[],
  related: string
): string {
  const updated = (issue.updatedAt || '').slice(0, 10);
  const labels = issue.labels.length > 0 ? issue.labels.join(',') : '(none)';
  return (
    `#${issue.number} @${issue.author} labels=${labels} comments=${formatNumber(issue.comments)} updated=${updated}\n` +
    `  title: ${issue.title}\n` +
    `  closing_prs: ${formatCloserLine(closers)}\n` +
    `  related: ${related}\n` +
    `  body: ${sliceBody(issue.body)}`
  );
}

function formatIssueActionMdSection(
  heading: string,
  owner: string,
  repo: string,
  rows: IssueAuditRow[]
): string[] {
  if (rows.length === 0) return [];
  const lines = [`## ${heading} (${formatNumber(rows.length)})`, ''];
  for (const r of rows) {
    lines.push(`### [#${r.number}](${issueUrl(owner, repo, r.number)}) ${r.title}`);
    lines.push('');
    lines.push((r.why || '').trim() || '_no why_');
    lines.push('');
  }
  return lines;
}

export function formatIssueAuditMarkdown(
  owner: string,
  repo: string,
  listed: number,
  rows: IssueAuditRow[]
): string {
  const counts = countVerdicts(rows);
  const resolved = rows.filter((r) => r.verdict === 'already_resolved');
  const human = rows.filter((r) => r.verdict === 'needs_human');
  const out = rows.filter((r) => r.verdict === 'out_of_spec');
  const lines = [
    `# Issues: ${owner}/${repo}`,
    '',
    '_Dry run — no GitHub comments or closes._', // WHY: --post is rejected; this file is not a close plan.
    '',
    `Listed ${formatNumber(listed)} open issue(s), audited ${formatNumber(rows.length)}.`,
    '',
    '| Verdict | Count |',
    '| --- | ---: |',
    `| keep | ${formatNumber(counts.keep)} |`,
    `| already_resolved | ${formatNumber(counts.already_resolved)} |`,
    `| out_of_spec | ${formatNumber(counts.out_of_spec)} |`,
    `| needs_human | ${formatNumber(counts.needs_human)} |`,
    '',
    ...formatIssueActionMdSection('Already resolved — glance, then close', owner, repo, resolved),
    ...formatIssueActionMdSection('Needs human', owner, repo, human),
    ...formatIssueActionMdSection('Out of spec', owner, repo, out),
    '## All audited',
    '',
    '| Issue | Verdict | Why |',
    '| --- | --- | --- |',
  ];
  for (const r of rows) {
    const title = r.title.replace(/\|/g, '\\|');
    const why = (r.why || '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
    lines.push(
      `| [#${r.number}](https://github.com/${owner}/${repo}/issues/${r.number}) ${title} | ${r.verdict} | ${why} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Terminal list: action rows only (already_resolved first).
 * WHY not the markdown table: pipes wrap; keep rows bury the 15 close candidates.
 */
export function formatIssueAuditConsole(
  owner: string,
  repo: string,
  listed: number,
  rows: IssueAuditRow[],
  mdPath: string
): string {
  const counts = countVerdicts(rows);
  const lines: string[] = [
    `${owner}/${repo} — audited ${formatNumber(rows.length)} of ${formatNumber(listed)} open issue(s) (report-only)`,
    '',
    `  keep ${formatNumber(counts.keep)}   already_resolved ${formatNumber(counts.already_resolved)}   out_of_spec ${formatNumber(counts.out_of_spec)}   needs_human ${formatNumber(counts.needs_human)}`,
  ];

  const sections: Array<{
    verdict: IssueAuditVerdict;
    title: string;
    empty: string;
  }> = [
    {
      verdict: 'already_resolved',
      title: `already_resolved (${formatNumber(counts.already_resolved)}) — glance, then close on GitHub`,
      empty: 'already_resolved: none',
    },
    {
      verdict: 'needs_human',
      title: `needs_human (${formatNumber(counts.needs_human)}) — could not score`,
      empty: 'needs_human: none',
    },
    {
      verdict: 'out_of_spec',
      title: `out_of_spec (${formatNumber(counts.out_of_spec)}) — product-scope close`,
      empty: 'out_of_spec: none',
    },
  ];

  for (const sec of sections) {
    const list = rows.filter((r) => r.verdict === sec.verdict);
    lines.push('');
    if (list.length === 0) {
      lines.push(sec.empty);
      continue;
    }
    lines.push(sec.title);
    for (const r of list) {
      lines.push(`  #${r.number}  ${clipTitle(r.title)}`);
      const why = (r.why || '').replace(/\s+/g, ' ').trim();
      if (why) lines.push(`          ${why}`);
      lines.push(`          ${issueUrl(owner, repo, r.number)}`);
    }
  }

  if (counts.keep > 0) {
    lines.push('');
    lines.push(
      `${formatNumber(counts.keep)} keep (still open) — full table: ${mdPath}`
    );
  } else {
    lines.push('');
    lines.push(`Full table: ${mdPath}`);
  }
  return lines.join('\n');
}

type IssueOrPrSummary = { kind: 'issue' | 'pr'; title: string; state?: string };

/** WHY exclude self: #N in an issue body is often the card itself pasted from a template. */
export function relatedHashNumbersForIssue(issue: OpenIssue): number[] {
  return extractHashNumbers(`${issue.title}\n${issue.body}`).filter((n) => n !== issue.number);
}

export function collectRelatedHashNumbers(issues: OpenIssue[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const issue of issues) {
    for (const n of relatedHashNumbersForIssue(issue)) {
      if (seen.has(n)) continue;
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

export function formatRelatedLine(
  issue: OpenIssue,
  summaries: Map<number, IssueOrPrSummary>
): string {
  const nums = relatedHashNumbersForIssue(issue);
  if (nums.length === 0) return '(none)';
  const parts: string[] = [];
  for (const n of nums) {
    const s = summaries.get(n);
    if (!s) {
      parts.push(`#${n}`);
      continue;
    }
    const st = (s.state ?? '').trim();
    parts.push(st ? `#${n} (${s.kind} ${st})` : `#${n} (${s.kind})`);
  }
  return parts.join('; ');
}

export function relatedStatusesForIssue(
  issue: OpenIssue,
  summaries: Map<number, IssueOrPrSummary>
): IssueOrPrSummary[] {
  const out: IssueOrPrSummary[] = [];
  for (const n of relatedHashNumbersForIssue(issue)) {
    const s = summaries.get(n);
    if (s) out.push(s);
  }
  return out;
}

async function loadRelatedContext(
  github: GitHubAPI,
  owner: string,
  repo: string,
  issues: OpenIssue[]
): Promise<{
  lines: Map<number, string>;
  statuses: Map<number, IssueOrPrSummary[]>;
}> {
  const lines = new Map<number, string>();
  const statuses = new Map<number, IssueOrPrSummary[]>();
  const nums = collectRelatedHashNumbers(issues);
  const summaries =
    nums.length === 0
      ? new Map<number, IssueOrPrSummary>()
      : asNumberKeyedMap<IssueOrPrSummary>(await github.getIssueOrPullSummaries(owner, repo, nums));
  for (const issue of issues) {
    lines.set(issue.number, formatRelatedLine(issue, summaries));
    statuses.set(issue.number, relatedStatusesForIssue(issue, summaries));
  }
  return { lines, statuses };
}

async function loadIssueDial(
  github: GitHubAPI,
  llm: LLMClient,
  config: Config,
  owner: string,
  repo: string
): Promise<{ guides: CompiledRepoGuides; branch: string }> {
  const ghCache = githubCacheOptionsFromConfig(config);
  const cacheRoot = repoGuidesCacheRoot(ghCache?.dir);
  const compile = compileRepoGuidesWithLlm(llm, config.llmModel);
  let defaultBranch = 'main';
  try {
    defaultBranch = await github.getDefaultBranch(owner, repo);
  } catch {
    defaultBranch = 'main';
  }
  const candidates = [...new Set([defaultBranch, 'develop', 'main'])];
  for (const branch of candidates) {
    const guides = await loadOrCompileRepoGuides({
      github,
      owner,
      repo,
      branch,
      cacheRoot,
      compile,
    });
    if (guides.presentPaths.length > 0) {
      return { guides, branch };
    }
  }
  return {
    guides: {
      compiled: '',
      sourceHashes: {},
      cacheHit: false,
      presentPaths: [],
    },
    branch: defaultBranch,
  };
}

async function scoreIssues(
  llm: LLMClient,
  config: Config,
  options: ReviewOptions,
  guides: CompiledRepoGuides,
  branch: string,
  issues: OpenIssue[],
  formatRow: (issue: OpenIssue) => string,
  closersByNumber: Map<number, ClosingPull[]>,
  relatedStatuses: Map<number, IssueOrPrSummary[]>
): Promise<IssueAuditRow[]> {
  if (guides.presentPaths.length === 0) {
    // WHY all unsure: out_of_spec without a dial is taste.
    const unsure = issueAuditUnsureNoGuides();
    return issues.map((i) => ({ number: i.number, title: i.title, ...unsure }));
  }

  const byNumber = new Map<number, IssueAuditResult>();
  const spinner = ora();

  await scoreItemsAdaptiveBatches({
    items: issues,
    maxCount: options.desireBatch,
    maxChars: sniffDesireTableCharBudget(),
    measure: (issue) => formatRow(issue).length,
    kind: 'issue-audit',
    score: async (chunk, label) => {
      const table = chunk.map(formatRow).join('\n\n');
      spinner.start(`Issue audit (${formatNumber(chunk.length)} issue(s), ${label})…`);
      const res = await llm.complete(
        `Score each open issue. Use only this dial (product-scope rules only). Do not judge diffs.

Dial on ${branch} (from ${guides.presentPaths.join(', ')}):
${guides.compiled || '(no compiled dial)'}

Open issues (${label}; only these numbers):
${table}
`,
        ISSUE_AUDIT_PROMPT,
        {
          model: config.llmModel,
          phase: 'issue-audit-batch',
          maxOutputTokens: SNIFF_DESIRE_MAX_OUTPUT_TOKENS,
          max504Retries: chunk.length > 1 ? 0 : undefined,
        }
      );
      const parsed = parseBatchIssueAudit(
        res.content.trim(),
        chunk.map((i) => i.number)
      );
      for (const issue of chunk) {
        const related = relatedStatuses.get(issue.number) ?? [];
        const closers = closersByNumber.get(issue.number);
        let raw = parsed.get(issue.number) ?? issueAuditOmitted();
        if (isIssueAuditOmitted(raw)) {
          raw = fillOmittedIssueAudit(issue, closers, related);
        }
        const gated = applyResolvedGate(raw, issue, closers, related);
        byNumber.set(issue.number, gated);
      }
    },
  });
  spinner.succeed(`Issue audit scored (${formatNumber(issues.length)} issue(s))`);

  return issues.map((i) => {
    const r = byNumber.get(i.number) ?? issueAuditOmitted();
    return { number: i.number, title: i.title, verdict: r.verdict, why: r.why };
  });
}

export async function runIssueAuditRepo(
  input: string,
  config: Config,
  options: ReviewOptions
): Promise<{ markdown: string; rows: IssueAuditRow[]; listed: number }> {
  const spec = parseRepoUrl(input);
  if (!spec) {
    throw new Error(`Expected a repo (owner/repo or GitHub URL), got: ${input}`);
  }
  const { owner, repo } = spec;
  if (isDocsPlaceholderRepo(owner, repo)) {
    throw new Error(
      '"owner/repo" is a docs placeholder. Use a real GitHub repo, e.g. elizaos/eliza --issues --dry-run.'
    );
  }
  const github = githubApiForConfig(config);
  const llm = new LLMClient(config);
  const spinner = ora();
  spinner.start(`Listing open issues in ${owner}/${repo}…`);
  const listedAll = await github.getOpenIssues(owner, repo);
  const selected = selectOpenPrsForSniff(listedAll, options.limit);
  spinner.succeed(
    `${formatNumber(listedAll.length)} open issue(s)` +
      (options.limit > 0 ? `, first ${formatNumber(selected.length)}` : '')
  );

  spinner.start('Resolving closing PRs…');
  const closersByNumber = asNumberKeyedMap<ClosingPull[]>(
    await github.getClosingPullsForIssues(
      owner,
      repo,
      selected.map((i) => i.number)
    )
  );
  spinner.succeed('Closing PRs');

  spinner.start('Resolving related numbers…');
  const relatedCtx = await loadRelatedContext(github, owner, repo, selected);
  spinner.succeed('Related numbers');

  spinner.start('Loading repo dial…');
  const { guides, branch } = await loadIssueDial(github, llm, config, owner, repo);
  if (guides.presentPaths.length === 0) {
    spinner.warn(`No AGENTS.md / CONTRIBUTORS.md / CONTRIBUTING.md on ${branch}`);
  } else {
    spinner.succeed(`Dial compiled (${guides.presentPaths.join(', ')} on ${branch})`);
  }

  const formatRow = (issue: OpenIssue) =>
    formatIssueMetadataRow(
      issue,
      closersByNumber.get(issue.number) ?? [],
      relatedCtx.lines.get(issue.number) ?? '(none)'
    );

  const rows = await scoreIssues(
    llm,
    config,
    options,
    guides,
    branch,
    selected,
    formatRow,
    closersByNumber,
    relatedCtx.statuses
  );
  const markdown = formatIssueAuditMarkdown(owner, repo, listedAll.length, rows);
  return { markdown, rows, listed: listedAll.length };
}

export async function runIssueAuditOne(
  input: string,
  config: Config,
  options: ReviewOptions
): Promise<{ markdown: string; rows: IssueAuditRow[]; listed: number }> {
  const { owner, repo, number } = parsePRUrl(input);
  const github = githubApiForConfig(config);
  const llm = new LLMClient(config);
  const spinner = ora();
  spinner.start(`Fetching #${number}…`);
  // WHY issues.get: listing all open issues missed closed cards and stubbed empty body/labels.
  const card = await github.getIssueCard(owner, repo, number);
  if (!card) {
    throw new Error(`issue #${number} not found in ${owner}/${repo}`);
  }
  if (card.kind === 'pr') {
    throw new Error(`that's a pull request — drop --issues`);
  }
  const issue: OpenIssue = {
    number: card.number,
    title: card.title,
    body: card.body,
    labels: card.labels,
    author: card.author,
    updatedAt: card.updatedAt,
    comments: card.comments,
  };
  spinner.succeed(`Issue: ${issue.title}`);

  const closersByNumber = asNumberKeyedMap<ClosingPull[]>(
    await github.getClosingPullsForIssues(owner, repo, [number])
  );
  const relatedCtx = await loadRelatedContext(github, owner, repo, [issue]);
  const related = relatedCtx.lines.get(number) ?? '(none)';
  const { guides, branch } = await loadIssueDial(github, llm, config, owner, repo);
  const formatRow = (i: OpenIssue) =>
    formatIssueMetadataRow(i, closersByNumber.get(i.number) ?? [], related);
  const rows = await scoreIssues(
    llm,
    config,
    options,
    guides,
    branch,
    [issue],
    formatRow,
    closersByNumber,
    relatedCtx.statuses
  );
  const markdown = formatIssueAuditMarkdown(owner, repo, 1, rows);
  return { markdown, rows, listed: 1 };
}
