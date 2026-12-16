import { describe, expect, it } from 'vitest';
import { formatReviewCommentsDigest } from '../tools/review/comment-digest.js';
import type { ReviewComment } from '../tools/prr/github/types.js';

function c(partial: Partial<ReviewComment> & { author: string; body: string }): ReviewComment {
  return {
    id: partial.id ?? '1',
    threadId: 't',
    author: partial.author,
    body: partial.body,
    path: partial.path ?? 'src/a.ts',
    line: partial.line ?? 10,
    createdAt: '2026-01-01T00:00:00Z',
    outdated: partial.outdated,
  };
}

describe('formatReviewCommentsDigest', () => {
  it('summarizes author, path, and clipped body', () => {
    const { text, included, total } = formatReviewCommentsDigest([
      c({ author: 'coderabbitai[bot]', body: 'Null deref here' }),
      c({ author: 'cursor[bot]', path: '(PR comment)', line: null, body: 'Looks good overall' }),
    ]);
    expect(total).toBe(2);
    expect(included).toBe(2);
    expect(text).toContain('coderabbitai[bot] on src/a.ts:10');
    expect(text).toContain('Null deref');
    expect(text).toContain('conversation');
  });

  it('caps count and notes omitted', () => {
    const many = Array.from({ length: 5 }, (_, i) => c({ id: String(i), author: 'bot', body: `n${i}` }));
    const { text, included } = formatReviewCommentsDigest(many, { maxComments: 2 });
    expect(included).toBe(2);
    expect(text).toContain('3 more comment');
  });
});
