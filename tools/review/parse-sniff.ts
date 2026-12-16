/**
 * Parse sniff (maintainer first-pass) verdict + submitter-facing close note.
 * WHY a dedicated close note: closing without saying why / what to do next dumps the author.
 * WHY not FINDING blocks: the findings parser would treat DESIRED/VERDICT as an empty review.
 */

export type SniffVerdict = 'keep_open' | 'close' | 'needs_human';
export type SniffDesired = 'yes' | 'no' | 'unsure';

export interface SniffResult {
  desired: SniffDesired;
  verdict: SniffVerdict;
  why: string;
  /** Markdown for the PR comment (why + calls to action). */
  note: string;
}

export function formatSniffMarkdown(params: {
  owner: string;
  repo: string;
  number: number;
  title: string;
  sniff: SniffResult;
}): string {
  const { owner, repo, number, title, sniff } = params;
  return [
    `# Sniff: ${owner}/${repo}#${number}`,
    '',
    title,
    '',
    `- **Desired:** ${sniff.desired}`,
    `- **Verdict:** ${sniff.verdict}`,
    sniff.why ? `- **Why:** ${sniff.why}` : '',
    sniff.note ? `\n${sniff.note}\n` : '',
    '',
  ]
    .filter((l) => l !== '')
    .join('\n')
    .trim() + '\n';
}

export const SNIFF_CLOSE_MARKER = '<!-- sniff:close -->';

const VERDICT_ALIASES: Record<string, SniffVerdict> = {
  keep_open: 'keep_open',
  keep: 'keep_open',
  open: 'keep_open',
  close: 'close',
  reject_close: 'close',
  reject: 'close',
  needs_human: 'needs_human',
  human: 'needs_human',
  human_review: 'needs_human',
};

export function parseSniffDesiredToken(raw: string): SniffDesired | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (/^not[\s_-]+desired/.test(trimmed)) return 'no';
  const first = (trimmed.split(/[\s,;:]+/)[0] ?? '').replace(/-+/g, '_');
  if (first === 'yes' || first === 'desired' || first === 'y') return 'yes';
  if (first === 'no' || first === 'not_desired' || first === 'n') return 'no';
  if (first === 'unsure' || first === 'unknown' || first === 'maybe') return 'unsure';
  return undefined;
}

export function parseSniffDesired(raw: string): SniffDesired | undefined {
  const line = raw.match(/^\s*DESIRED:\s*(.+)$/im)?.[1]?.trim();
  if (!line) return undefined;
  return parseSniffDesiredToken(line);
}

export function parseSniffVerdict(raw: string): SniffVerdict | undefined {
  const line = raw.match(/^\s*VERDICT:\s*(.+)$/im)?.[1]?.trim();
  if (!line) return undefined;
  const key = line.toLowerCase().replace(/[\s-]+/g, '_');
  return VERDICT_ALIASES[key];
}

export function parseSniffWhy(raw: string): string {
  const m = raw.match(/^\s*WHY:\s*(.+)$/im);
  return (m?.[1] ?? '').trim();
}

export function parseSniffNote(raw: string): string {
  const block = raw.match(/NOTE:\s*\n([\s\S]*?)(?:\nEND_NOTE\b|$)/i);
  if (block) return block[1]!.trim();
  return '';
}

export function parseSniffResult(raw: string, mode: 'desire' | 'correct' = 'desire'): SniffResult {
  const why = parseSniffWhy(raw);
  const note = parseSniffNote(raw);
  if (mode === 'correct') {
    return {
      desired: 'yes',
      verdict: parseSniffVerdict(raw) ?? 'needs_human',
      why,
      note,
    };
  }
  const desired = parseSniffDesired(raw) ?? 'unsure';
  let verdict = parseSniffVerdict(raw) ?? 'needs_human';
  // WHY override: models sometimes say keep_open with DESIRED: no; the dial is the close gate.
  if (desired === 'no') verdict = 'close';
  if (desired === 'unsure') verdict = 'needs_human';
  return { desired, verdict, why, note };
}

function sniffFromDesired(desired: SniffDesired, why: string, note: string): SniffResult {
  let verdict: SniffVerdict = 'needs_human';
  if (desired === 'yes') verdict = 'keep_open';
  if (desired === 'no') verdict = 'close';
  if (desired === 'unsure') verdict = 'needs_human';
  return { desired, verdict, why, note };
}

/**
 * Parse a table of `#N DESIRED:` lines.
 * WHY missing → unsure: fail closed — do not close a PR the batch model omitted.
 */
export function parseBatchDesire(
  raw: string,
  expectedNumbers: number[]
): Map<number, SniffResult> {
  const blocks = new Map<number, string>();
  const re = /#(\d+)\s+DESIRED:\s*([^\n]+)/gi;
  let m: RegExpExecArray | null;
  const hits: Array<{ number: number; index: number }> = [];
  while ((m = re.exec(raw)) !== null) {
    hits.push({ number: parseInt(m[1]!, 10), index: m.index });
  }
  for (let i = 0; i < hits.length; i++) {
    const start = hits[i]!.index;
    const end = i + 1 < hits.length ? hits[i + 1]!.index : raw.length;
    blocks.set(hits[i]!.number, raw.slice(start, end));
  }

  const out = new Map<number, SniffResult>();
  for (const n of expectedNumbers) {
    const block = blocks.get(n);
    if (!block) {
      out.set(
        n,
        sniffFromDesired('unsure', 'Batch desire omitted this PR — needs human.', '')
      );
      continue;
    }
    const desiredLine = block.match(/DESIRED:\s*(.+)/i)?.[1]?.trim() ?? '';
    const desired = parseSniffDesiredToken(desiredLine) ?? 'unsure';
    const why = parseSniffWhy(block);
    const note = parseSniffNote(block);
    out.set(n, sniffFromDesired(desired, why, note));
  }
  return out;
}

/**
 * Missing contributing guides: cannot score desire against a spec.
 * WHY needs_human not close: inventing “maintainers would not want this” is taste, not the dial.
 */
export function sniffUnsureNoGuides(why?: string): SniffResult {
  return {
    desired: 'unsure',
    verdict: 'needs_human',
    why: why?.trim() || 'No AGENTS.md / CONTRIBUTORS.md / CONTRIBUTING.md on the base branch — cannot score desire against a spec.',
    note: '',
  };
}

/**
 * Always produce a comment body the submitter can act on.
 * WHY: Models sometimes omit NOTE or leave it empty; we still must not close silently.
 */
export function formatSniffCloseComment(result: SniffResult): string {
  const why = result.why.trim() || 'This pull request does not meet the repository’s maintainer first-pass bar.';
  const note = result.note.trim();
  const hasCta = /what (you can|to) do|call to action|next steps|please\b/i.test(note);
  const parts: string[] = [
    SNIFF_CLOSE_MARKER,
    '',
    'This is an automated **maintainer first-pass (sniff)**. We are closing this pull request.',
    '',
    '## Why',
    '',
    why,
  ];
  if (note) {
    parts.push('', note);
  }
  if (!hasCta) {
    parts.push(
      '',
      '## What you can do',
      '',
      '- Open a **new PR** (or reopen this one) that addresses the points above.',
      '- If the repo asks for evidence (screenshots, logs, a named regression), include it in the description.',
      '- If this close looks wrong, **reply on this thread** and ask a maintainer to reopen.',
    );
  }
  parts.push(
    '',
    'Closing is not a ban — it is a queue filter so maintainers can spend time on PRs that match the project’s AGENTS.md / contributing guide.',
  );
  return parts.join('\n').trim() + '\n';
}

export async function applySniffClose(params: {
  github: {
    postComment: (owner: string, repo: string, prNumber: number, body: string) => Promise<void>;
    closePullRequest: (owner: string, repo: string, pullNumber: number) => Promise<void>;
  };
  owner: string;
  repo: string;
  prNumber: number;
  sniff: SniffResult;
  post: boolean;
}): Promise<{ commentBody: string; noted: boolean; closed: boolean }> {
  const commentBody = formatSniffCloseComment(params.sniff);
  if (!params.post) {
    return { commentBody, noted: false, closed: false };
  }
  // WHY comment before close: a closed PR with no explanation is worse than leaving it open.
  await params.github.postComment(params.owner, params.repo, params.prNumber, commentBody);
  await params.github.closePullRequest(params.owner, params.repo, params.prNumber);
  return { commentBody, noted: true, closed: true };
}

