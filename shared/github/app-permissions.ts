/**
 * Compare GitHub App install grants to what a tool invocation needs.
 *
 * WHY per-tool matrix: review --dry-run should not require Contents write;
 * prr/split-exec push must. Fail before clone.
 * WHY omit metadata from needs: GitHub often leaves it off the token payload;
 * requiring it false-fails a working install.
 */
export type PermLevel = 'read' | 'write';

export interface GithubAuthNeeds {
  metadata?: PermLevel;
  issues?: PermLevel;
  pull_requests?: PermLevel;
  contents?: PermLevel;
  [key: string]: PermLevel | undefined;
}

export const GITHUB_AUTH_NEEDS = {
  reviewRead: {
    issues: 'read',
    pull_requests: 'read',
  } satisfies GithubAuthNeeds,
  reviewPost: {
    issues: 'write',
    pull_requests: 'write',
  } satisfies GithubAuthNeeds,
  repoRead: {
    issues: 'read',
    pull_requests: 'read',
  } satisfies GithubAuthNeeds,
  prr: {
    contents: 'write',
    issues: 'write',
    pull_requests: 'write',
  } satisfies GithubAuthNeeds,
  splitExec: {
    contents: 'write',
    pull_requests: 'write',
  } satisfies GithubAuthNeeds,
  mergeExec: {
    contents: 'write',
    pull_requests: 'write',
  } satisfies GithubAuthNeeds,
  doMerges: {
    issues: 'write',
    pull_requests: 'write',
  } satisfies GithubAuthNeeds,
  execRead: {
    issues: 'read',
    pull_requests: 'read',
  } satisfies GithubAuthNeeds,
  /**
   * split-exec --dry-run still clones (ls-remote + cloneOrUpdate).
   * WHY contents:read: execRead (merge-exec/do-merges dry-run) does not clone.
   */
  splitExecDry: {
    contents: 'read',
    issues: 'read',
    pull_requests: 'read',
  } satisfies GithubAuthNeeds,
} as const;

function rank(level: string | undefined): number {
  if (level === 'write' || level === 'admin') return 2;
  if (level === 'read') return 1;
  return 0;
}

export interface PermGap {
  key: string;
  need: PermLevel;
  installHas: string | undefined;
  appRequests: string | undefined;
}

export function findPermissionGaps(
  needs: GithubAuthNeeds,
  installPerms: Record<string, string>,
  appRequested: Record<string, string>,
): PermGap[] {
  const gaps: PermGap[] = [];
  for (const [key, need] of Object.entries(needs)) {
    if (!need) continue;
    const have = installPerms[key];
    if (rank(have) >= rank(need)) continue;
    gaps.push({
      key,
      need,
      installHas: have,
      appRequests: appRequested[key],
    });
  }
  return gaps;
}

function gapAdvice(gap: PermGap): string {
  const installLabel = gap.installHas ?? 'none';
  const requested = gap.appRequests;
  if (!requested) {
    return `    App does not request ${gap.key} — add ${formatPermName(gap.key)}: ${cap(gap.need)} in the App settings, then accept the update on the installation.`;
  }
  if (rank(requested) < rank(gap.need)) {
    return `    App requests ${gap.key}:${requested} but this tool needs ${gap.need} — raise it in the App settings, then accept the update on the installation.`;
  }
  return `    App requests ${gap.key}:${requested} but this install has not granted it — open the installation and accept the new permissions.`;
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function formatPermName(key: string): string {
  if (key === 'pull_requests') return 'Pull requests';
  if (key === 'contents') return 'Contents';
  if (key === 'issues') return 'Issues';
  if (key === 'metadata') return 'Metadata';
  return key;
}

export function formatPermissionGapsError(
  toolLabel: string,
  owner: string,
  repo: string,
  gaps: PermGap[],
): string {
  const lines = [
    `GitHub App is missing permissions for ${toolLabel} on ${owner}/${repo}:`,
  ];
  for (const gap of gaps) {
    lines.push(`  ${gap.key}: need ${gap.need}, install has ${gap.installHas ?? 'none'}`);
    lines.push(gapAdvice(gap));
  }
  return lines.join('\n');
}

export function assertAppPermissions(
  toolLabel: string,
  owner: string,
  repo: string,
  needs: GithubAuthNeeds,
  installPerms: Record<string, string>,
  appRequested: Record<string, string>,
): void {
  const gaps = findPermissionGaps(needs, installPerms, appRequested);
  if (gaps.length === 0) return;
  throw new Error(formatPermissionGapsError(toolLabel, owner, repo, gaps));
}
