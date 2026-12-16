/**
 * Infer which GitHub issues (and related PRs) an open PR is about.
 * WHY: Desire used only Fixes/Closes in the body, so follow-ups named in the title
 * (`(#30204)`, `follow-up to #30330`) and GitHub's closing-issue links looked unlinked.
 */
export type RelatedHow = 'closes' | 'body' | 'title' | 'branch';
export type RelatedKind = 'issue' | 'pr' | 'unknown';

export interface RelatedRef {
  number: number;
  kind: RelatedKind;
  how: RelatedHow;
  title?: string;
  state?: string;
}

export interface RelatedIssueDigest {
  issues: RelatedRef[];
  prs: RelatedRef[];
}

export interface RelatedIssueGithub {
  getClosingIssuesForPulls: (
    owner: string,
    repo: string,
    prNumbers: number[]
  ) => Promise<Map<number, Array<{ number: number; title: string; state: string }>>>;
  getIssueOrPullSummaries: (
    owner: string,
    repo: string,
    numbers: number[]
  ) => Promise<Map<number, { kind: 'issue' | 'pr'; title: string; state?: string }>>;
}

const KEYWORD_REF =
  /(?:clos(?:e|es|ed)|fix(?:e[sd])?|resolve[sd]?|relates?\s+to)\s*:?\s*(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#(\d+)/gi;
const OWNER_REPO_REF = /\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#(\d+)/g;
const HASH_REF = /#(\d{2,7})\b/g;

function addNum(seen: Set<number>, out: number[], raw: string): void {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1 || seen.has(n)) return;
  seen.add(n);
  out.push(n);
}

/** Skip years in branch names (fix/2024-migrate). */
export function isPlausibleIssueNumber(n: number): boolean {
  if (!Number.isFinite(n) || n < 10) return false;
  if (n >= 1990 && n <= 2040) return false;
  return n <= 9_999_999;
}

export function extractKeywordIssueRefs(body: string): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  const text = body ?? '';
  for (const m of text.matchAll(KEYWORD_REF)) addNum(seen, out, m[1]!);
  for (const m of text.matchAll(OWNER_REPO_REF)) addNum(seen, out, m[1]!);
  return out.filter(isPlausibleIssueNumber);
}

export function extractHashNumbers(text: string): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const m of (text ?? '').matchAll(HASH_REF)) addNum(seen, out, m[1]!);
  return out.filter(isPlausibleIssueNumber);
}

/**
 * Branch names: `fix/30382-auth`, `30382-foo`, `issue-30382`, `gh-30382`.
 * WHY: authors often put the card number in the branch and skip Fixes in the body.
 */
export function extractBranchNumbers(branch: string): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  const b = branch ?? '';
  for (const m of b.matchAll(/(?:^|[/\-_.])(?:(?:gh|issue|issues|fix|fixes)-?)?(\d{2,7})(?=$|[/\-_.])/gi)) {
    addNum(seen, out, m[1]!);
  }
  return out.filter(isPlausibleIssueNumber);
}

export function collectRelatedCandidates(pr: {
  number: number;
  title: string;
  body: string;
  branch: string;
}): { body: number[]; title: number[]; branch: number[] } {
  const self = pr.number;
  const notSelf = (n: number) => n !== self;
  return {
    body: extractKeywordIssueRefs(pr.body).filter(notSelf),
    title: extractHashNumbers(pr.title).filter(notSelf),
    branch: extractBranchNumbers(pr.branch).filter(notSelf),
  };
}

function howRank(how: RelatedHow): number {
  if (how === 'closes') return 0;
  if (how === 'body') return 1;
  if (how === 'title') return 2;
  return 3;
}

function mergeHow(a: RelatedHow, b: RelatedHow): RelatedHow {
  return howRank(a) <= howRank(b) ? a : b;
}

export function formatRelatedIssueLines(d: RelatedIssueDigest | undefined): string {
  const fmt = (r: RelatedRef) => {
    const st = r.state ? `, ${r.state}` : '';
    const title = r.title ? ` ${r.title.replace(/\s+/g, ' ').trim().slice(0, 80)}` : '';
    return `#${r.number} (${r.how}${st})${title}`;
  };
  const issues =
    d && d.issues.length > 0 ? d.issues.map(fmt).join('; ') : '(none found)';
  const prs = d && d.prs.length > 0 ? d.prs.map(fmt).join('; ') : '(none)';
  return `  related_issues: ${issues}\n  related_prs: ${prs}`;
}

/** WHY: disk cache / JSON may hand back a plain object; callers still use `.get`. */
export function asNumberKeyedMap<V>(raw: unknown): Map<number, V> {
  const out = new Map<number, V>();
  if (raw instanceof Map) {
    for (const [k, v] of raw) {
      const n = typeof k === 'number' ? k : Number(k);
      if (Number.isInteger(n) && n > 0) out.set(n, v as V);
    }
    return out;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, V>)) {
      const n = Number(k);
      if (Number.isInteger(n) && n > 0) out.set(n, v);
    }
  }
  return out;
}

export async function loadRelatedIssueDigests(
  github: RelatedIssueGithub,
  owner: string,
  repo: string,
  prs: Array<{ number: number; title: string; body: string; branch: string }>
): Promise<Map<number, RelatedIssueDigest>> {
  const out = new Map<number, RelatedIssueDigest>();
  if (prs.length === 0) return out;

  let closing = new Map<number, Array<{ number: number; title: string; state: string }>>();
  try {
    closing = asNumberKeyedMap(
      await github.getClosingIssuesForPulls(
        owner,
        repo,
        prs.map((p) => p.number)
      )
    );
  } catch {
    closing = new Map();
  }

  const howByPr = new Map<number, Map<number, RelatedHow>>();
  const toClassify = new Set<number>();

  for (const pr of prs) {
    const how = new Map<number, RelatedHow>();
    const cands = collectRelatedCandidates(pr);
    for (const n of cands.branch) how.set(n, 'branch');
    for (const n of cands.title) how.set(n, mergeHow(how.get(n) ?? 'title', 'title'));
    for (const n of cands.body) how.set(n, mergeHow(how.get(n) ?? 'body', 'body'));
    for (const node of closing.get(pr.number) ?? []) {
      how.set(node.number, 'closes');
      toClassify.add(node.number);
    }
    for (const n of how.keys()) toClassify.add(n);
    howByPr.set(pr.number, how);
  }

  let summaries = new Map<number, { kind: 'issue' | 'pr'; title: string; state?: string }>();
  try {
    summaries = asNumberKeyedMap(
      await github.getIssueOrPullSummaries(owner, repo, [...toClassify])
    );
  } catch {
    summaries = new Map();
  }

  for (const pr of prs) {
    const how = howByPr.get(pr.number) ?? new Map();
    const issues: RelatedRef[] = [];
    const relatedPrs: RelatedRef[] = [];
    const seen = new Set<number>();
    const closingNodes = closing.get(pr.number) ?? [];
    for (const node of closingNodes) {
      if (seen.has(node.number)) continue;
      seen.add(node.number);
      issues.push({
        number: node.number,
        kind: 'issue',
        how: 'closes',
        title: node.title,
        state: node.state,
      });
    }
    for (const [n, h] of how) {
      if (seen.has(n)) continue;
      seen.add(n);
      const sum = summaries.get(n);
      const ref: RelatedRef = {
        number: n,
        kind: sum?.kind ?? 'unknown',
        how: h,
        title: sum?.title,
        state: sum?.state,
      };
      if (ref.kind === 'pr') relatedPrs.push(ref);
      else issues.push(ref);
    }
    out.set(pr.number, { issues, prs: relatedPrs });
  }
  return out;
}
