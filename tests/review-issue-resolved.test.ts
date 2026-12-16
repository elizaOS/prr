import { describe, expect, it } from 'vitest';
import {
  canMarkAlreadyResolved,
  isCloserStillOpen,
  isIssueTracker,
  isRelatedPrInFlight,
  type ClosingPull,
} from '../tools/review/issue-resolved.js';
import { applyResolvedGate, fillOmittedIssueAudit } from '../tools/review/parse-issue-audit.js';

const merged: ClosingPull = { number: 1, title: 'fix', state: 'MERGED', merged: true };
const open: ClosingPull = { number: 2, title: 'slice', state: 'OPEN', merged: false };
const draft: ClosingPull = { number: 3, title: 'wip', state: 'OPEN', merged: false };
const closedUnmerged: ClosingPull = { number: 4, title: 'abandoned', state: 'CLOSED', merged: false };

describe('isIssueTracker', () => {
  it('is true for epic/tracker/meta labels and parent-tracker phrasing', () => {
    expect(isIssueTracker({ labels: ['epic'], body: '' })).toBe(true);
    expect(isIssueTracker({ labels: ['Tracker'], body: '' })).toBe(true);
    expect(isIssueTracker({ labels: [], body: 'Parent tracker: #1' })).toBe(true);
    expect(isIssueTracker({ labels: [], body: 'This is a coordination discussion.' })).toBe(true);
  });

  it('does not treat contribute-template Project board or leftover checkboxes as a tracker', () => {
    const elizaTemplate =
      'Project board: https://github.com/orgs/elizaos/projects/2\n\n- [ ] Confirm reproduce\n- [x] done';
    expect(isIssueTracker({ labels: ['bug'], body: elizaTemplate })).toBe(false);
    expect(isIssueTracker({ labels: [], body: '- [ ] still todo' })).toBe(false);
  });
});

describe('isCloserStillOpen', () => {
  it('treats OPEN/DRAFT as in flight and unmerged CLOSED as not', () => {
    expect(isCloserStillOpen(open)).toBe(true);
    expect(isCloserStillOpen(draft)).toBe(true);
    expect(isCloserStillOpen(merged)).toBe(false);
    expect(isCloserStillOpen(closedUnmerged)).toBe(false);
  });
});

describe('canMarkAlreadyResolved', () => {
  it('fails when an open closer remains', () => {
    expect(canMarkAlreadyResolved({ labels: [], body: 'done' }, [merged, open])).toBe(false);
  });

  it('fails for a DRAFT closer', () => {
    expect(canMarkAlreadyResolved({ labels: [], body: 'done' }, [draft])).toBe(false);
  });

  it('fails for a tracker even with only merged closers', () => {
    expect(canMarkAlreadyResolved({ labels: ['epic'], body: '' }, [merged])).toBe(false);
    expect(
      canMarkAlreadyResolved({ labels: [], body: 'Parent tracker: #20726' }, [merged])
    ).toBe(false);
  });

  it('allows leftover template checkboxes when every closer is merged', () => {
    expect(
      canMarkAlreadyResolved({ labels: ['bug'], body: '- [ ] leftover template\nCloses via PR.' }, [
        merged,
      ])
    ).toBe(true);
  });

  it('does not block on an unmerged CLOSED sibling when another closer merged', () => {
    expect(
      canMarkAlreadyResolved({ labels: ['bug'], body: 'Closes via PR.' }, [merged, closedUnmerged])
    ).toBe(true);
  });

  it('passes for one MERGED closer, no OPEN, no tracker', () => {
    expect(canMarkAlreadyResolved({ labels: ['bug'], body: 'Closes via PR.' }, [merged])).toBe(
      true
    );
  });

  it('fails when a related PR is still OPEN even if GraphQL closers all merged', () => {
    expect(
      canMarkAlreadyResolved({ labels: ['bug'], body: 'See #30936' }, [merged], [
        { kind: 'pr', state: 'OPEN' },
      ])
    ).toBe(false);
  });

  it('does not treat a related OPEN issue as in-flight PR work', () => {
    expect(
      canMarkAlreadyResolved({ labels: ['bug'], body: 'See #1' }, [merged], [
        { kind: 'issue', state: 'OPEN' },
      ])
    ).toBe(true);
    expect(isRelatedPrInFlight({ kind: 'issue', state: 'OPEN' })).toBe(false);
    expect(isRelatedPrInFlight({ kind: 'pr', state: 'OPEN' })).toBe(true);
    expect(isRelatedPrInFlight({ kind: 'pr', state: 'MERGED' })).toBe(false);
  });
});

describe('applyResolvedGate', () => {
  it('demotes already_resolved on #20732-shaped partial delivery', () => {
    const gated = applyResolvedGate(
      { verdict: 'already_resolved', why: 'merged 30820' },
      { labels: ['Agent'], body: 'Parent tracker: #20726\n- [ ] Complete restore' },
      [merged, open]
    );
    expect(gated.verdict).toBe('keep');
    expect(gated.why).toMatch(/partial delivery \/ tracker, not done/);
  });

  it('demotes already_resolved when a related PR is OPEN (#30042 / #30936)', () => {
    const gated = applyResolvedGate(
      { verdict: 'already_resolved', why: 'closer 30043 merged' },
      { labels: ['bug'], body: 'Related #30936' },
      [merged],
      [{ kind: 'pr', state: 'OPEN' }]
    );
    expect(gated.verdict).toBe('keep');
    expect(gated.why).toMatch(/related open PR, not done/);
  });
});

describe('fillOmittedIssueAudit', () => {
  it('keeps omitted rows that have an OPEN GraphQL closer (#31385)', () => {
    const filled = fillOmittedIssueAudit({ labels: [], body: '' }, [open]);
    expect(filled.verdict).toBe('keep');
    expect(filled.why).toMatch(/in flight/);
  });

  it('keeps omitted rows that have a related OPEN PR', () => {
    const filled = fillOmittedIssueAudit({ labels: [], body: '' }, [merged], [
      { kind: 'pr', state: 'OPEN' },
    ]);
    expect(filled.verdict).toBe('keep');
  });

  it('does not invent already_resolved from omit when every closer is merged', () => {
    const filled = fillOmittedIssueAudit({ labels: ['bug'], body: '' }, [merged]);
    expect(filled.verdict).toBe('needs_human');
    expect(filled.why).toMatch(/omitted this issue/);
  });
});
