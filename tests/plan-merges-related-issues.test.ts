import { describe, expect, it } from 'vitest';
import {
  collectRelatedCandidates,
  extractBranchNumbers,
  formatRelatedIssueLines,
  isPlausibleIssueNumber,
  loadRelatedIssueDigests,
} from '../tools/plan-merges/related-issues.js';

describe('related issue inference', () => {
  it('reads issue numbers from branches, not years', () => {
    expect(extractBranchNumbers('fix/30382-auth')).toEqual([30382]);
    expect(extractBranchNumbers('issue-29065')).toEqual([29065]);
    expect(extractBranchNumbers('gh-30204-shred')).toEqual([30204]);
    expect(extractBranchNumbers('chore/2024-deps')).toEqual([]);
    expect(isPlausibleIssueNumber(2024)).toBe(false);
  });

  it('collects title (#N) and body Closes separately from the PR number', () => {
    const c = collectRelatedCandidates({
      number: 30384,
      title: 'fix(cloud): shred -f (#30204)',
      body: 'Closes #30204',
      branch: 'fix/30204-shred',
    });
    expect(c.title).toEqual([30204]);
    expect(c.body).toEqual([30204]);
    expect(c.branch).toEqual([30204]);
  });

  it('accepts a JSON-deserialized plain object instead of Map', async () => {
    const map = await loadRelatedIssueDigests(
      {
        getClosingIssuesForPulls: async () =>
          ({
            10: [{ number: 30382, title: 'Missing auth before limiter', state: 'OPEN' }],
          }) as unknown as Map<number, Array<{ number: number; title: string; state: string }>>,
        getIssueOrPullSummaries: async () =>
          ({
            30382: { kind: 'issue', title: 'Missing auth before limiter', state: 'OPEN' },
          }) as unknown as Map<number, { kind: 'issue' | 'pr'; title: string; state?: string }>,
      },
      'o',
      'r',
      [
        {
          number: 10,
          title: 'fix',
          body: '',
          branch: 'b',
        },
      ]
    );
    expect(map.get(10)?.issues.map((x) => x.number)).toEqual([30382]);
  });

  it('classifies GitHub closing issues vs mentioned PRs', async () => {
    const map = await loadRelatedIssueDigests(
      {
        getClosingIssuesForPulls: async () =>
          new Map([
            [10, [{ number: 30382, title: 'Missing auth before limiter', state: 'OPEN' }]],
          ]),
        getIssueOrPullSummaries: async () =>
          new Map([
            [30382, { kind: 'issue', title: 'Missing auth before limiter', state: 'OPEN' }],
            [30330, { kind: 'pr', title: 'Parent guard PR', state: 'MERGED' }],
          ]),
      },
      'o',
      'r',
      [
        {
          number: 10,
          title: 'follow-up to #30330',
          body: '',
          branch: 'fix/30382-auth',
        },
      ]
    );
    const d = map.get(10)!;
    expect(d.issues.map((x) => x.number)).toEqual([30382]);
    expect(d.issues[0]?.how).toBe('closes');
    expect(d.prs.map((x) => x.number)).toEqual([30330]);
    const lines = formatRelatedIssueLines(d);
    expect(lines).toMatch(/related_issues: #30382 \(closes/);
    expect(lines).toMatch(/related_prs: #30330 \(title/);
  });
});
