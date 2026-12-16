import { describe, expect, it } from 'vitest';
import {
  parseBatchIssueAudit,
  parseIssueAuditVerdictToken,
} from '../tools/review/parse-issue-audit.js';

describe('parseIssueAuditVerdictToken', () => {
  it('maps aliases', () => {
    expect(parseIssueAuditVerdictToken('keep_open')).toBe('keep');
    expect(parseIssueAuditVerdictToken('resolved')).toBe('already_resolved');
    expect(parseIssueAuditVerdictToken('already-resolved')).toBe('already_resolved');
    expect(parseIssueAuditVerdictToken('out-of-spec')).toBe('out_of_spec');
    expect(parseIssueAuditVerdictToken('wontfix')).toBe('out_of_spec');
    expect(parseIssueAuditVerdictToken('human')).toBe('needs_human');
  });
});

describe('parseBatchIssueAudit', () => {
  it('parses VERDICT lines and omits missing numbers as needs_human', () => {
    const raw = `#10 VERDICT: keep
WHY: still in spec
#11 VERDICT: already_resolved
WHY: closer merged
`;
    const map = parseBatchIssueAudit(raw, [10, 11, 12]);
    expect(map.get(10)?.verdict).toBe('keep');
    expect(map.get(11)?.verdict).toBe('already_resolved');
    expect(map.get(12)?.verdict).toBe('needs_human');
    expect(map.get(12)?.why).toMatch(/omitted this issue/);
  });
});
