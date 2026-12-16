/**
 * Compact digest of PR review/agent comments for sniff/review prompts.
 * WHY: Title+diff alone misses what CodeRabbit / Copilot / humans already said.
 */
import type { ReviewComment } from '../prr/github/types.js';
import { formatNumber } from '../../shared/logger.js';

export const DEFAULT_SNIFF_MAX_COMMENTS = 60;
const MAX_BODY_CHARS = 600;
const MAX_DIGEST_CHARS = 24_000;

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  return `${t.slice(0, n)}…`;
}

export function formatReviewCommentsDigest(
  comments: ReviewComment[],
  options?: { maxComments?: number }
): { text: string; included: number; total: number } {
  const total = comments.length;
  if (total === 0) {
    return { text: '(no review or bot comments fetched)', included: 0, total: 0 };
  }
  const maxComments = options?.maxComments ?? DEFAULT_SNIFF_MAX_COMMENTS;
  const shown = comments.slice(0, maxComments);
  const lines: string[] = [];
  let used = 0;
  let included = 0;
  for (const c of shown) {
    const loc = c.path && c.path !== '(PR comment)' ? `${c.path}${c.line != null ? `:${c.line}` : ''}` : 'conversation';
    const stale = c.outdated ? ' [outdated]' : '';
    const line = `- ${c.author} on ${loc}${stale}: ${clip(c.body, MAX_BODY_CHARS)}`;
    if (used + line.length + 1 > MAX_DIGEST_CHARS) break;
    lines.push(line);
    used += line.length + 1;
    included += 1;
  }
  const omitted = total - included;
  if (omitted > 0) {
    lines.push(`… and ${formatNumber(omitted)} more comment(s) not shown`);
  }
  return { text: lines.join('\n'), included, total };
}
