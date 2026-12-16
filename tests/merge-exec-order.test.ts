import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parsePlanFile } from '../tools/split-exec/parse-plan.js';
import {
  candidateHeadBranches,
  filterSplitsByOnly,
  parseOnlyIndexes,
  resolveMergeSequence,
} from '../tools/merge-exec/order.js';
import type { ParsedSplit } from '../tools/split-exec/parse-plan.js';

function split(partial: Partial<ParsedSplit> & { index: number; title: string }): ParsedSplit {
  return {
    prTitle: null,
    routeToPrNumber: null,
    newBranch: null,
    files: [],
    commits: [],
    rawCommitLines: [],
    ...partial,
  };
}

describe('merge-exec order', () => {
  it('parseOnlyIndexes rejects junk', () => {
    expect(parseOnlyIndexes(undefined)).toEqual([]);
    expect(parseOnlyIndexes('1,3')).toEqual([1, 3]);
    expect(() => parseOnlyIndexes('0')).toThrow(/Invalid --only/);
  });

  it('candidateHeadBranches prefers rebuild suffix', () => {
    expect(candidateHeadBranches(split({ index: 1, title: 'A', newBranch: 'feat/a' }), '-rebuild')).toEqual([
      'feat/a-rebuild',
      'feat/a',
    ]);
    expect(candidateHeadBranches(split({ index: 1, title: 'A', newBranch: 'feat/a' }), '')).toEqual(['feat/a']);
  });

  it('resolveMergeSequence uses ## Merge order then leftover splits', () => {
    const s1 = split({ index: 1, title: 'Infra', newBranch: 'chore/infra' });
    const s2 = split({ index: 2, title: 'UI', newBranch: 'feat/ui' });
    const s3 = split({ index: 3, title: 'Docs', newBranch: 'docs/readme' });
    const ordered = resolveMergeSequence({
      sourcePrUrl: 'https://github.com/o/r/pull/1',
      owner: 'o',
      repo: 'r',
      sourceBranch: 'feat',
      targetBranch: 'main',
      splits: [s1, s2, s3],
      mergeOrder: ['Split 2 — UI first', '`docs/readme` after', 'unknown leftover line'],
    });
    expect(ordered.map(s => s.index)).toEqual([2, 3, 1]);
  });

  it('filterSplitsByOnly keeps listed indexes', () => {
    const splits = [
      split({ index: 1, title: 'A', newBranch: 'a' }),
      split({ index: 2, title: 'B', newBranch: 'b' }),
    ];
    expect(filterSplitsByOnly(splits, [2]).map(s => s.index)).toEqual([2]);
  });

  it('parsePlanFile captures Merge order lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'merge-plan-'));
    const planPath = join(dir, '.split-plan.md');
    writeFileSync(
      planPath,
      [
        '---',
        'source_pr: https://github.com/o/r/pull/9',
        'source_branch: feat',
        'target_branch: main',
        '---',
        '## Split',
        '### 1. One',
        '- **New PR:** `split-one`',
        '### 2. Two',
        '- **New PR:** `split-two`',
        '## Merge order',
        '1. Split 2 — two first',
        '2. Split 1 — then one',
        '',
      ].join('\n'),
      'utf-8'
    );
    const p = parsePlanFile(planPath);
    rmSync(dir, { recursive: true, force: true });
    expect(p.mergeOrder).toEqual(['Split 2 — two first', 'Split 1 — then one']);
    expect(resolveMergeSequence(p).map(s => s.newBranch)).toEqual(['split-two', 'split-one']);
  });
});
