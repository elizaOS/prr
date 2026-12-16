import { describe, expect, it } from 'vitest';
import {
  assertAppPermissions,
  findPermissionGaps,
  formatPermissionGapsError,
  GITHUB_AUTH_NEEDS,
} from '../shared/github/app-permissions.js';

describe('GitHub App permission matrix', () => {
  it('write satisfies read', () => {
    const gaps = findPermissionGaps(
      GITHUB_AUTH_NEEDS.reviewRead,
      { issues: 'write', pull_requests: 'write' },
      { issues: 'write', pull_requests: 'write' },
    );
    expect(gaps).toEqual([]);
  });

  it('review dry-run passes without contents', () => {
    const gaps = findPermissionGaps(
      GITHUB_AUTH_NEEDS.reviewRead,
      { issues: 'read', pull_requests: 'read' },
      { issues: 'read', pull_requests: 'read' },
    );
    expect(gaps).toEqual([]);
  });

  it('prr fails without contents and says App does not request it', () => {
    expect(() =>
      assertAppPermissions(
        'prr',
        'elizaos',
        'eliza',
        GITHUB_AUTH_NEEDS.prr,
        { issues: 'write', pull_requests: 'write' },
        { issues: 'write', pull_requests: 'write' },
      ),
    ).toThrow(/does not request contents/i);
  });

  it('distinguishes install-not-granted when App already requests the perm', () => {
    const msg = formatPermissionGapsError(
      'prr',
      'elizaos',
      'eliza',
      findPermissionGaps(
        { contents: 'write' },
        {},
        { contents: 'write' },
      ),
    );
    expect(msg).toMatch(/accept the new permissions/i);
    expect(msg).not.toMatch(/does not request contents/i);
  });

  it('split-exec dry-run requires contents:read', () => {
    expect(() =>
      assertAppPermissions(
        'split-exec',
        'o',
        'r',
        GITHUB_AUTH_NEEDS.splitExecDry,
        { issues: 'read', pull_requests: 'read' },
        { issues: 'read', pull_requests: 'read' },
      ),
    ).toThrow(/does not request contents/i);
  });
});
