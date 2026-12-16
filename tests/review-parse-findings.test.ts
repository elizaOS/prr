import { describe, expect, it } from 'vitest';
import {
  extractReviewSummary,
  filterFindingsToPrFiles,
  formatFindingsMarkdown,
  parseReviewFindings,
  sortFindings,
} from '../tools/review/parse-findings.js';

describe('parseReviewFindings', () => {
  it('parses FINDING blocks and summary', () => {
    const text = `## Summary
Looks mostly fine except one leak.

FINDING
SEVERITY: high
FILE: src/cache.ts
LINE: 40
TITLE: Map never cleared
BODY: Entries are inserted but never deleted on logout.
END

FINDING
SEVERITY: nit
FILE: src/ui.ts
LINE: none
TITLE: Extra log
BODY: Debug log in production path.
END
`;
    const findings = parseReviewFindings(text);
    expect(findings).toHaveLength(2);
    expect(findings[0]?.severity).toBe('high');
    expect(findings[0]?.file).toBe('src/cache.ts');
    expect(findings[0]?.line).toBe(40);
    expect(findings[1]?.severity).toBe('low');
    expect(findings[1]?.line).toBeNull();
    expect(extractReviewSummary(text)).toContain('Looks mostly fine');
  });

  it('treats NONE as no findings', () => {
    expect(parseReviewFindings('NONE')).toEqual([]);
    expect(extractReviewSummary('NONE')).toBe('');
  });

  it('drops unknown paths and sorts by severity', () => {
    const { kept, droppedUnknownPath } = filterFindingsToPrFiles(
      [
        { severity: 'low', file: 'a.ts', line: 1, title: 'a', body: 'a' },
        { severity: 'critical', file: 'missing.ts', line: 2, title: 'x', body: 'x' },
        { severity: 'medium', file: 'b.ts', line: 3, title: 'b', body: 'b' },
      ],
      new Set(['a.ts', 'b.ts'])
    );
    expect(droppedUnknownPath).toBe(1);
    const sorted = sortFindings(kept);
    expect(sorted.map((f) => f.file)).toEqual(['b.ts', 'a.ts']);
  });

  it('formats markdown with counts', () => {
    const md = formatFindingsMarkdown(
      'ok',
      [{ severity: 'high', file: 'f.ts', line: 9, title: 'Bug', body: 'Why' }],
      { owner: 'o', repo: 'r', number: 1, title: 'T' }
    );
    expect(md).toContain('# Review: o/r#1');
    expect(md).toContain('`f.ts:9`');
    expect(md).toContain('[high] Bug');
  });
});
