import { describe, expect, it } from 'vitest';
import {
  applySniffClose,
  formatSniffCloseComment,
  formatSniffMarkdown,
  parseBatchDesire,
  parseSniffResult,
  SNIFF_CLOSE_MARKER,
} from '../tools/review/parse-sniff.js';

describe('parseSniffResult', () => {
  it('parses close + note', () => {
    const raw = `DESIRED: no
VERDICT: close
WHY: Coverage-only PR with no named regression.
NOTE:
Please add a real bug and a consumer.
- Name the failing user path
END_NOTE
`;
    const r = parseSniffResult(raw);
    expect(r.desired).toBe('no');
    expect(r.verdict).toBe('close');
    expect(r.why).toContain('Coverage-only');
    expect(r.note).toContain('consumer');
  });

  it('forces close when DESIRED is no even if VERDICT says keep_open', () => {
    const r = parseSniffResult('DESIRED: no\nVERDICT: keep_open\nWHY: n\n');
    expect(r.verdict).toBe('close');
  });

  it('forces needs_human when DESIRED is unsure', () => {
    const r = parseSniffResult('DESIRED: unsure\nVERDICT: close\nWHY: n\n');
    expect(r.verdict).toBe('needs_human');
  });

  it('correctness mode does not require DESIRED', () => {
    const r = parseSniffResult('VERDICT: keep_open\nWHY: looks fine\n', 'correct');
    expect(r.desired).toBe('yes');
    expect(r.verdict).toBe('keep_open');
  });

  it('parses DESIRED: yes with trailing words', () => {
    expect(parseSniffResult('DESIRED: yes — plugin work\nWHY: n\n').desired).toBe('yes');
  });

  it('defaults missing verdict to needs_human', () => {
    expect(parseSniffResult('hello').verdict).toBe('needs_human');
  });
});

describe('parseBatchDesire', () => {
  it('parses #N DESIRED lines and aliases', () => {
    const map = parseBatchDesire(
      `#1 DESIRED: yes
WHY: keep-open plugin work
#2 DESIRED: no
WHY: coverage inventory
#3 DESIRED: maybe
WHY: protected
`,
      [1, 2, 3]
    );
    expect(map.get(1)?.desired).toBe('yes');
    expect(map.get(1)?.verdict).toBe('keep_open');
    expect(map.get(2)?.desired).toBe('no');
    expect(map.get(2)?.verdict).toBe('close');
    expect(map.get(3)?.desired).toBe('unsure');
    expect(map.get(3)?.verdict).toBe('needs_human');
  });

  it('missing numbers are unsure (fail closed)', () => {
    const map = parseBatchDesire('#1 DESIRED: yes\nWHY: ok\n', [1, 9]);
    expect(map.get(9)?.desired).toBe('unsure');
    expect(map.get(9)?.verdict).toBe('needs_human');
  });

  it('accepts not desired as no', () => {
    const map = parseBatchDesire('#4 DESIRED: not desired\nWHY: inventory\n', [4]);
    expect(map.get(4)?.desired).toBe('no');
    expect(map.get(4)?.verdict).toBe('close');
  });

  it('parses NOTE on a batch block', () => {
    const map = parseBatchDesire(
      `#5 DESIRED: no
WHY: coverage
NOTE:
Add a named bug.
END_NOTE
`,
      [5]
    );
    expect(map.get(5)?.note).toContain('named bug');
  });
});

describe('formatSniffMarkdown', () => {
  it('prints desired and verdict, not FINDING blocks', () => {
    const md = formatSniffMarkdown({
      owner: 'o',
      repo: 'r',
      number: 1,
      title: 't',
      sniff: { desired: 'no', verdict: 'close', why: 'dial', note: '' },
    });
    expect(md).toContain('Desired:** no');
    expect(md).toContain('Verdict:** close');
    expect(md).not.toMatch(/FINDING/);
  });
});

describe('formatSniffCloseComment', () => {
  it('always includes the marker, why, and a call to action', () => {
    const body = formatSniffCloseComment({
      desired: 'no',
      verdict: 'close',
      why: 'Wrong base branch.',
      note: '',
    });
    expect(body).toContain(SNIFF_CLOSE_MARKER);
    expect(body).toContain('Wrong base branch.');
    expect(body).toMatch(/What you can do/i);
    expect(body).toMatch(/reopen/i);
  });

  it('still adds CTAs when the model note has no next steps', () => {
    const body = formatSniffCloseComment({
      desired: 'no',
      verdict: 'close',
      why: 'No evidence.',
      note: 'Screenshots were blank.',
    });
    expect(body).toContain('Screenshots were blank.');
    expect(body).toMatch(/What you can do/i);
  });
});

describe('applySniffClose', () => {
  it('posts the note before closing', async () => {
    const order: string[] = [];
    const github = {
      postComment: async () => {
        order.push('comment');
      },
      closePullRequest: async () => {
        order.push('close');
      },
    };
    const r = await applySniffClose({
      github,
      owner: 'o',
      repo: 'r',
      prNumber: 1,
      sniff: { desired: 'no', verdict: 'close', why: 'Wrong base.', note: '' },
      post: true,
    });
    expect(order).toEqual(['comment', 'close']);
    expect(r.noted).toBe(true);
    expect(r.closed).toBe(true);
    expect(r.commentBody).toContain(SNIFF_CLOSE_MARKER);
  });

  it('does not close if the comment fails', async () => {
    const github = {
      postComment: async () => {
        throw new Error('403');
      },
      closePullRequest: async () => {
        throw new Error('should not close');
      },
    };
    await expect(
      applySniffClose({
        github,
        owner: 'o',
        repo: 'r',
        prNumber: 1,
        sniff: { desired: 'no', verdict: 'close', why: 'x', note: '' },
        post: true,
      })
    ).rejects.toThrow('403');
  });

  it('does not write to GitHub without --post', async () => {
    const github = {
      postComment: async () => {
        throw new Error('no');
      },
      closePullRequest: async () => {
        throw new Error('no');
      },
    };
    const r = await applySniffClose({
      github,
      owner: 'o',
      repo: 'r',
      prNumber: 1,
      sniff: { desired: 'no', verdict: 'close', why: 'x', note: '' },
      post: false,
    });
    expect(r.noted).toBe(false);
    expect(r.closed).toBe(false);
    expect(r.commentBody.length).toBeGreaterThan(0);
  });
});
