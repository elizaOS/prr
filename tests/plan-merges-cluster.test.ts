import { describe, expect, it } from 'vitest';
import {
  extractPrIssueRefs,
  formatOpenPrMetadataRow,
  mergePlanMergesBatches,
  hasKeepCloseCluster,
  prBodyDeclaresNoIssue,
} from '../tools/plan-merges/cluster.js';
import type { PlanMergesFile } from '../tools/plan-merges/parse.js';
import { planMergesSystemPrompt } from '../tools/plan-merges/parse.js';

const files = { files: 'a.ts', additions: 1, deletions: 0, fileCount: 1 };

function pr(body: string, title = 'fix') {
  return {
    number: 1,
    title,
    body,
    branch: 'b',
    baseBranch: 'develop',
    author: 'a',
    headSha: 'abcdef0',
    draft: false,
    changedFiles: 1,
  };
}

describe('extractPrIssueRefs', () => {
  it('finds Fixes/Closes past the old 160-char slice', () => {
    const pad = 'x'.repeat(200);
    const body = `${pad} Closes #30382 and elizaOS/eliza#30160`;
    expect(extractPrIssueRefs(body)).toEqual([30382, 30160]);
    const row = formatOpenPrMetadataRow(pr(body), files);
    expect(row).toContain('issues: #30382 #30160');
    expect(row).toContain('related_issues:');
    expect(row).not.toMatch(/^\s+issues: \(none/m);
  });

  it('flags no-issue declarations', () => {
    expect(prBodyDeclaresNoIssue('No issue tracks this, it is tiny.')).toBe(true);
    expect(formatOpenPrMetadataRow(pr('No issue tracks this.'), files)).toContain('no_issue: true');
  });
});

describe('planMergesSystemPrompt', () => {
  it('asks to KEEP/CLOSE clone helper families, not LEAVE them all', () => {
    const p = planMergesSystemPrompt();
    expect(p).toMatch(/KEEP\/CLOSE/i);
    expect(p).toMatch(/packages/);
    expect(p).toMatch(/LEAVE only/i);
  });
});

describe('mergePlanMergesBatches', () => {
  const prs = [
    { number: 1, headSha: 'a' },
    { number: 2, headSha: 'b' },
    { number: 3, headSha: 'c' },
  ];

  it('keeps KEEP/CLOSE from chunks and leftover-fills omitted PRs', () => {
    const batch: PlanMergesFile = {
      owner: 'o',
      repo: 'r',
      fingerprint: 'x',
      clusters: [
        {
          kind: 'keep_close',
          keep: 1,
          keepSha: 'a',
          close: [2],
          why: 'dup',
          note: '',
        },
        { kind: 'leave', leave: 3, leaveSha: 'c', why: 'not clustered' },
      ],
    };
    const plan = mergePlanMergesBatches({
      owner: 'o',
      repo: 'r',
      fingerprint: 'full',
      prs,
      batches: [batch],
    });
    expect(hasKeepCloseCluster(plan)).toBe(true);
    expect(plan.clusters.filter((c) => c.kind === 'keep_close')).toHaveLength(1);
    expect(plan.clusters.some((c) => c.kind === 'leave' && c.leave === 3)).toBe(true);
  });
});
