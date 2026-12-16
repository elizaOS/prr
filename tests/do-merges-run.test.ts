import { describe, expect, it } from 'vitest';
import { formatPlanMerges, PLAN_MERGES_CLOSE_MARKER } from '../tools/plan-merges/parse.js';
import { executePlanMerges } from '../tools/do-merges/run.js';

describe('do-merges execute', () => {
  const plan = formatPlanMerges({
    owner: 'o',
    repo: 'r',
    fingerprint: 'fp',
    clusters: [
      {
        kind: 'keep_close',
        keep: 10,
        keepSha: 'aaa111',
        close: [11, 12],
        why: 'dupes',
        note: '',
      },
      { kind: 'leave', leave: 3, leaveSha: 'ccc', why: 'solo' },
    ],
  });

  it('comments then closes open CLOSE targets', async () => {
    const order: string[] = [];
    const github = {
      getPullState: async (_o: string, _r: string, n: number) => {
        if (n === 12) return { state: 'closed', headSha: 'zzz' };
        return { state: 'open', headSha: n === 10 ? 'aaa111' : 'bbb' };
      },
      postComment: async (_o: string, _r: string, n: number, body: string) => {
        order.push(`comment:${n}`);
        expect(body).toContain(PLAN_MERGES_CLOSE_MARKER);
      },
      closePullRequest: async (_o: string, _r: string, n: number) => {
        order.push(`close:${n}`);
      },
    };
    const r = await executePlanMerges({ planMd: plan, github, dryRun: false });
    expect(order).toEqual(['comment:11', 'close:11']);
    expect(r.closed).toBe(1);
  });

  it('skips cluster when KEEP SHA is stale', async () => {
    const github = {
      getPullState: async () => ({ state: 'open', headSha: 'different' }),
      postComment: async () => {
        throw new Error('no');
      },
      closePullRequest: async () => {
        throw new Error('no');
      },
    };
    const r = await executePlanMerges({ planMd: plan, github, dryRun: false });
    expect(r.closed).toBe(0);
    expect(r.warned.some((w) => /HEAD changed/i.test(w))).toBe(true);
  });

  it('does not write on dry-run', async () => {
    const github = {
      getPullState: async (_o: string, _r: string, n: number) => {
        if (n === 12) return { state: 'closed', headSha: 'zzz' };
        return { state: 'open', headSha: n === 10 ? 'aaa111' : 'bbb' };
      },
      postComment: async () => {
        throw new Error('no');
      },
      closePullRequest: async () => {
        throw new Error('no');
      },
    };
    const r = await executePlanMerges({ planMd: plan, github, dryRun: true });
    expect(r.closed).toBe(1);
    expect(r.actions.some((a) => /would comment then close/.test(a) && a.includes('#11'))).toBe(true);
    expect(r.actions.some((a) => /already closed/.test(a) && a.includes('#12'))).toBe(true);
    expect(r.actions.some((a) => /KEEP #10/.test(a))).toBe(true);
  });
});
