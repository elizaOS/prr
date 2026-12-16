import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatSniffBatchMarkdown,
  formatSniffBatchConsole,
  formatSniffQueueCell,
  selectOpenPrsForSniff,
  splitPrsByDialPresence,
  chunkList,
  clampSniffDesireBatchSize,
  packChunksByBudget,
  isSniffDesireSplitError,
  sniffSplitWarn,
  scoreItemsAdaptiveBatches,
  halveDesireBatchCap,
} from '../tools/review/sniff-batch.js';
import { EmptyLlmBodyError } from '../tools/prr/llm/llm-client-types.js';
import type { PlanMergesFile } from '../tools/plan-merges/parse.js';

describe('isSniffDesireSplitError', () => {
  it('treats empty body like 524 — split, do not retry same N', () => {
    expect(isSniffDesireSplitError(new EmptyLlmBodyError('empty', { outputTokens: 8192 }))).toBe(
      true
    );
    expect(isSniffDesireSplitError(new Error('Cloudflare 524 timeout'))).toBe(true);
    expect(isSniffDesireSplitError(new Error('nope'))).toBe(false);
    expect(sniffSplitWarn('desire', 14, true)).toMatch(/Halving/);
    expect(sniffSplitWarn('desire', 14, false)).toMatch(/halving/);
    expect(halveDesireBatchCap(14)).toBe(7);
    expect(halveDesireBatchCap(1)).toBe(1);
  });
});

describe('scoreItemsAdaptiveBatches', () => {
  it('halves the cap and retries the failed items until they fit', async () => {
    const seen: number[][] = [];
    await scoreItemsAdaptiveBatches({
      items: [1, 2, 3, 4],
      maxCount: 4,
      maxChars: 1_000_000,
      measure: () => 1,
      kind: 'desire',
      score: async (chunk) => {
        seen.push([...chunk]);
        if (chunk.length > 2) throw new EmptyLlmBodyError('empty');
      },
    });
    expect(seen[0]).toEqual([1, 2, 3, 4]);
    expect(seen[1]).toEqual([1, 2]);
    expect(seen[2]).toEqual([3, 4]);
  });

  it('retries a single row once then omits', async () => {
    let calls = 0;
    await scoreItemsAdaptiveBatches({
      items: [9],
      maxCount: 25,
      maxChars: 1_000_000,
      measure: () => 1,
      kind: 'desire',
      score: async () => {
        calls += 1;
        throw new EmptyLlmBodyError('empty');
      },
    });
    expect(calls).toBe(2);
  });
});

describe('selectOpenPrsForSniff', () => {
  const prs = [1, 2, 3, 4, 5];
  it('takes the first N when limit > 0', () => {
    expect(selectOpenPrsForSniff(prs, 2)).toEqual([1, 2]);
  });
  it('returns all when limit is 0', () => {
    expect(selectOpenPrsForSniff(prs, 0)).toEqual(prs);
  });
});

describe('chunkList (desire LLM)', () => {
  it('splits 80 PRs into 25-sized batches', () => {
    const prs = Array.from({ length: 80 }, (_, i) => i + 1);
    const chunks = chunkList(prs, 25);
    expect(chunks).toHaveLength(4);
    expect(chunks[0]).toHaveLength(25);
    expect(chunks[3]).toHaveLength(5);
    expect(chunks.flat()).toEqual(prs);
  });
  it('clamps invalid size to default 25', () => {
    const prs = Array.from({ length: 30 }, (_, i) => i);
    expect(chunkList(prs, 0)).toHaveLength(2);
    expect(clampSniffDesireBatchSize(0)).toBe(25);
    expect(clampSniffDesireBatchSize(999)).toBe(80);
  });
});

describe('packChunksByBudget', () => {
  it('splits early when rows are huge even under maxCount 25', () => {
    const prs = [
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ];
    const chunks = packChunksByBudget(prs, {
      maxCount: 25,
      maxChars: 4_000,
      measure: (p) => (p.id === 1 ? 3_000 : 2_000),
    });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flat()).toEqual(prs);
  });
});

describe('splitPrsByDialPresence', () => {
  it('does not score PRs whose base has no guides', () => {
    const prs = [
      { number: 1, baseBranch: 'develop' },
      { number: 2, baseBranch: 'main' },
    ];
    const { withDial, withoutDial } = splitPrsByDialPresence(prs, (b) => b === 'develop');
    expect(withDial.map((p) => p.number)).toEqual([1]);
    expect(withoutDial.map((p) => p.number)).toEqual([2]);
  });
});

const dupePlan: PlanMergesFile = {
  owner: 'o',
  repo: 'r',
  fingerprint: 'abc',
  clusters: [
    {
      kind: 'keep_close',
      keep: 1,
      keepSha: 'a',
      close: [4],
      why: 'same helper',
      note: '',
    },
  ],
};

describe('formatSniffQueueCell', () => {
  it('separates not-desired close from dupe CLOSE', () => {
    expect(
      formatSniffQueueCell(
        { number: 2, title: 'Drop', desired: 'no', verdict: 'close', why: 'x', closed: false, dryRun: true },
        dupePlan
      )
    ).toBe('not desired (would close)');
    expect(
      formatSniffQueueCell(
        { number: 1, title: 'Keep', desired: 'yes', verdict: 'keep_open', why: 'ok', closed: false, dryRun: true },
        dupePlan
      )
    ).toBe('desired — KEEP survivor');
    expect(
      formatSniffQueueCell(
        { number: 4, title: 'Dupe', desired: 'yes', verdict: 'keep_open', why: 'ok', closed: false, dryRun: true },
        dupePlan
      )
    ).toBe('desired — CLOSE as dupe of #1');
  });
});

describe('formatSniffBatchMarkdown', () => {
  it('marks dry-run closes, queue column, and KEEP/CLOSE', () => {
    const md = formatSniffBatchMarkdown(
      'o',
      'r',
      [
        { number: 1, title: 'Keep', desired: 'yes', verdict: 'keep_open', why: 'ok', closed: false, dryRun: true },
        { number: 2, title: 'Drop', desired: 'no', verdict: 'close', why: 'coverage', closed: false, dryRun: true },
        { number: 4, title: 'Dupe', desired: 'yes', verdict: 'keep_open', why: 'same', closed: false, dryRun: true },
        { number: 3, title: 'Boom', closed: false, dryRun: true, error: 'timeout' },
      ],
      { listed: 10, limited: 4, dryRun: true, planNote: 'Wrote .plan-merges.md' },
      dupePlan
    );
    expect(md).toContain('_Dry run');
    expect(md).toContain('not desired (would close)');
    expect(md).toContain('| keep_open (desired) | 2 |');
    expect(md).toContain('| close (not desired) | 1 |');
    expect(md).toContain('| error | 1 |');
    expect(md).toContain('CLOSE as dupe of #1');
    expect(md).toContain('KEEP survivor');
    expect(md).toContain('KEEP #1');
    expect(md).toContain('CLOSE #4');
    expect(md).toContain('Merge clusters');
    expect(md).toContain('## Not desired — glance, then close (1)');
    expect(md).toContain('## All sniffed');
  });
});

describe('formatSniffBatchConsole', () => {
  it('lists not-desired first and leaves desired in the file pointer', () => {
    const text = formatSniffBatchConsole(
      'o',
      'r',
      [
        { number: 1, title: 'Keep', desired: 'yes', verdict: 'keep_open', why: 'ok', closed: false, dryRun: true },
        {
          number: 2,
          title: 'Drop coverage only',
          desired: 'no',
          verdict: 'close',
          why: 'coverage-only',
          closed: false,
          dryRun: true,
        },
        { number: 3, title: 'Unsure', desired: 'unsure', verdict: 'needs_human', why: 'omitted', closed: false, dryRun: true },
      ],
      { listed: 10, mdPath: '.sniff.md', dryRun: true, posted: false }
    );
    expect(text).toContain('not desired (1) — glance, then close with --post');
    expect(text).toContain('#2');
    expect(text).toContain('https://github.com/o/r/pull/2');
    expect(text).not.toMatch(/\n {2}#1 {2}Keep/);
    expect(text).toContain('needs_human (1)');
    expect(text).toContain('1 desired — full table: .sniff.md');
  });

  it('warns when clustering is leftover LEAVE only', () => {
    const text = formatSniffBatchConsole(
      'o',
      'r',
      [{ number: 1, title: 'Keep', desired: 'yes', verdict: 'keep_open', why: 'ok', closed: false, dryRun: true }],
      {
        listed: 1,
        mdPath: '.sniff.md',
        dryRun: true,
        posted: false,
        planPath: '.plan-merges.md',
        plan: {
          owner: 'o',
          repo: 'r',
          fingerprint: 'x',
          clusters: [{ kind: 'leave', leave: 1, leaveSha: 'a', why: 'not clustered' }],
        },
      }
    );
    expect(text).toMatch(/leftover LEAVE/);
    expect(text).toContain('do not do-merges');
  });
});

describe('run.ts sniff path', () => {
  it('does not call getPRFilesWithPatches inside the sniff branch', () => {
    const src = readFileSync(join(process.cwd(), 'tools/review/run.ts'), 'utf8');
    const sniffFetch = src.indexOf('if (options.sniff)');
    expect(sniffFetch).toBeGreaterThan(-1);
    const elseIdx = src.indexOf('} else {', sniffFetch);
    expect(elseIdx).toBeGreaterThan(sniffFetch);
    const sniffChunk = src.slice(sniffFetch, elseIdx);
    expect(sniffChunk).not.toContain('getPRFilesWithPatches');
    expect(src.slice(elseIdx)).toContain('getPRFilesWithPatches');
    expect(sniffChunk).not.toContain('SNIFF_CORRECT');
    expect(src).toContain('loadRelatedIssueDigests');
    expect(src).toContain('related_issues lists a GitHub Issue');
  });
});

describe('sniff-batch desire prompt', () => {
  it('tells the model related_issues satisfies issue linkage', () => {
    const src = readFileSync(join(process.cwd(), 'tools/review/sniff-batch.ts'), 'utf8');
    expect(src).toContain('loadRelatedIssueDigests');
    expect(src).toContain('If related_issues has any #N, treat "must link the issue" as satisfied');
  });
});
