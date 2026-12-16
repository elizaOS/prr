import { describe, expect, it } from 'vitest';
import { createCLI, parseArgs } from '../tools/review/cli.js';
import {
  collectRelatedHashNumbers,
  formatIssueAuditConsole,
  formatIssueAuditMarkdown,
  formatRelatedLine,
  type OpenIssue,
} from '../tools/review/issue-audit.js';

describe('parseArgs --issues', () => {
  it('rejects --post with --issues', () => {
    expect(() => parseArgs(createCLI(), ['elizaos/eliza', '--issues', '--post'])).toThrow(
      /report-only/
    );
  });

  it('does not set sniff on a repo --issues sweep', () => {
    const parsed = parseArgs(createCLI(), ['elizaos/eliza', '--issues', '--dry-run']);
    expect(parsed.repoSweep).toBe(true);
    expect(parsed.options.issues).toBe(true);
    expect(parsed.options.sniff).toBe(false);
  });

  it('treats --all as --limit 0', () => {
    const parsed = parseArgs(createCLI(), ['elizaos/eliza', '--issues', '--all']);
    expect(parsed.options.limit).toBe(0);
  });

  it('rejects --all with --limit', () => {
    expect(() => parseArgs(createCLI(), ['elizaos/eliza', '--issues', '--all', '--limit', '80'])).toThrow(
      /--all or --limit/
    );
  });
});

describe('formatIssueAuditMarkdown', () => {
  it('includes a Verdict count table', () => {
    const md = formatIssueAuditMarkdown('o', 'r', 10, [
      { number: 1, title: 'Keep me', verdict: 'keep', why: 'in spec' },
      { number: 2, title: 'Done', verdict: 'already_resolved', why: 'merged' },
    ]);
    expect(md).toContain('# Issues: o/r');
    expect(md).toContain('| Verdict | Count |');
    expect(md).toContain('| keep | 1 |');
    expect(md).toContain('| already_resolved | 1 |');
    expect(md).toContain('/issues/1');
    expect(md).toContain('## Already resolved — glance, then close (1)');
    expect(md).toContain('## All audited');
  });
});

describe('formatIssueAuditConsole', () => {
  it('lists already_resolved first and leaves keep in the file pointer', () => {
    const text = formatIssueAuditConsole(
      'o',
      'r',
      10,
      [
        { number: 1, title: 'Keep me', verdict: 'keep', why: 'in spec' },
        {
          number: 29764,
          title: '[P0][Telegram] Preserve Shared runtime failure semantics and never end a DM silently',
          verdict: 'already_resolved',
          why: 'closing_prs shows #29766 MERGED',
        },
      ],
      '.issues-audit.md'
    );
    expect(text).toContain('already_resolved (1) — glance, then close on GitHub');
    expect(text).toContain('#29764');
    expect(text).toContain('https://github.com/o/r/issues/29764');
    expect(text).not.toMatch(/\n {2}#1 {2}Keep me/);
    expect(text).toContain('1 keep (still open) — full table: .issues-audit.md');
    expect(text.indexOf('already_resolved')).toBeLessThan(text.indexOf('needs_human: none'));
  });
});

describe('related hash batching', () => {
  const a: OpenIssue = {
    number: 10,
    title: 'Follow-up to #30204',
    body: 'See also #20732',
    labels: [],
    author: 'a',
    updatedAt: '',
    comments: 0,
  };
  const b: OpenIssue = {
    number: 11,
    title: 'Dup of #30204',
    body: '',
    labels: [],
    author: 'b',
    updatedAt: '',
    comments: 0,
  };

  it('collects unique related numbers once across issues', () => {
    expect(collectRelatedHashNumbers([a, b]).sort((x, y) => x - y)).toEqual([20732, 30204]);
  });

  it('formats issue vs pr from one summaries map', () => {
    const summaries = new Map([
      [30204, { kind: 'issue' as const, title: 'card', state: 'OPEN' }],
      [20732, { kind: 'pr' as const, title: 'epic pr', state: 'OPEN' }],
    ]);
    expect(formatRelatedLine(a, summaries)).toBe('#30204 (issue OPEN); #20732 (pr OPEN)');
  });
});
