import { describe, expect, it } from 'vitest';
import {
  fingerprintOpenPrs,
  formatPlanMerges,
  isPlanFresh,
  parsePlanMerges,
  shouldRewritePlanMerges,
  validatePlanAgainstOpenSet,
  dedupeAssignedPrs,
} from '../tools/plan-merges/parse.js';

const sample = `# plan-merges

repo: elizaos/eliza
fingerprint: abc123

## Cluster 1
KEEP: #30217
head_sha: deadbeef01
CLOSE: #30216 #30215
WHY: Same unicode helper
NOTE:
Continue on #30217
END_NOTE

## Cluster 2
LEAVE: #30100
head_sha: cafe0001
WHY: independent
`;

describe('plan-merges parse', () => {
  it('parses KEEP/CLOSE/LEAVE', () => {
    const p = parsePlanMerges(sample);
    expect(p.owner).toBe('elizaos');
    expect(p.repo).toBe('eliza');
    expect(p.clusters).toHaveLength(2);
    const a = p.clusters[0]!;
    expect(a.kind).toBe('keep_close');
    if (a.kind === 'keep_close') {
      expect(a.keep).toBe(30217);
      expect(a.close).toEqual([30216, 30215]);
      expect(a.keepSha).toBe('deadbeef01');
    }
  });

  it('round-trips format', () => {
    const p = parsePlanMerges(sample);
    const again = parsePlanMerges(formatPlanMerges(p));
    expect(again.clusters).toHaveLength(2);
    expect(again.fingerprint).toBe('abc123');
  });

  it('fingerprint skip when unchanged', () => {
    const fp = fingerprintOpenPrs([
      { number: 2, headSha: 'aaa' },
      { number: 1, headSha: 'BBB' },
    ]);
    const md = formatPlanMerges({
      owner: 'o',
      repo: 'r',
      fingerprint: fp,
      clusters: [{ kind: 'leave', leave: 1, leaveSha: 'bbb', why: '' }],
    });
    expect(isPlanFresh(md, fp)).toBe(true);
    expect(isPlanFresh(md, fingerprintOpenPrs([{ number: 1, headSha: 'ccc' }]))).toBe(false);
  });

  it('shouldRewritePlanMerges skips when fingerprint matches unless force', () => {
    const fp = fingerprintOpenPrs([{ number: 1, headSha: 'aaa' }]);
    const md = formatPlanMerges({
      owner: 'o',
      repo: 'r',
      fingerprint: fp,
      clusters: [{ kind: 'leave', leave: 1, leaveSha: 'aaa', why: '' }],
    });
    expect(shouldRewritePlanMerges(md, fp, false)).toBe(false);
    expect(shouldRewritePlanMerges(md, fp, true)).toBe(true);
    expect(shouldRewritePlanMerges(undefined, fp, false)).toBe(true);
    expect(shouldRewritePlanMerges(md, fingerprintOpenPrs([{ number: 1, headSha: 'bbb' }]), false)).toBe(
      true
    );
  });

  it('drops clusters with unknown PR numbers', () => {
    const { ok, dropped } = validatePlanAgainstOpenSet(
      [{ kind: 'leave', leave: 9, leaveSha: 'x', why: '' }],
      new Set([1, 2])
    );
    expect(ok).toHaveLength(0);
    expect(dropped).toBe(1);
  });

  it('keeps first assignment when a PR is KEEP and later CLOSE', () => {
    const { clusters, stripped } = dedupeAssignedPrs([
      {
        kind: 'keep_close',
        keep: 10,
        keepSha: 'a',
        close: [11],
        why: '',
        note: '',
      },
      {
        kind: 'keep_close',
        keep: 12,
        keepSha: 'b',
        close: [10],
        why: '',
        note: '',
      },
      { kind: 'leave', leave: 11, leaveSha: 'c', why: '' },
    ]);
    expect(stripped).toBeGreaterThan(0);
    const nums = clusters.flatMap((c) =>
      c.kind === 'leave' ? [c.leave] : [c.keep, ...c.close]
    );
    expect(nums.filter((n) => n === 10)).toHaveLength(1);
    expect(nums.filter((n) => n === 11)).toHaveLength(1);
  });
});

describe('finalizeClustersFromLlm', () => {
  it('LEAVE omitted PRs', async () => {
    const { finalizeClustersFromLlm } = await import('../tools/plan-merges/cluster.js');
    const { plan } = finalizeClustersFromLlm({
      owner: 'o',
      repo: 'r',
      fingerprint: 'fp',
      llmContent: `## Cluster 1
KEEP: #1
CLOSE: #2
WHY: dupes
`,
      prs: [
        { number: 1, headSha: 'aa' },
        { number: 2, headSha: 'bb' },
        { number: 3, headSha: 'cc' },
      ],
    });
    const leave = plan.clusters.find((c) => c.kind === 'leave');
    expect(leave && leave.kind === 'leave' && leave.leave).toBe(3);
  });
});
