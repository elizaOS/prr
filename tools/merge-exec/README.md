# merge-exec — Merge split PRs in plan order

## Why this document

This is the operator guide for **merge-exec**, the counterpart to **split-exec**. It did not fit in DEVELOPMENT.md (that file covers PRR’s fix loop) or split-exec’s README (that tool *creates* PRs; this one *merges* them).

Reads a plan file (`.merge-plan.md` from **merge-plan**, or `.split-plan.md`), finds each split’s GitHub PR by **New PR:** branch (and optional `-rebuild` suffix), then merges them **one at a time** in **## Merge order**. Uses the GitHub merge API only — **no clone**.

## Why merge-exec exists

- **Split is not done until merge:** split-exec opens reviewable PRs; landing them still has to respect **Depends on** / merge order so callees land before callers.
- **GitHub is the source of truth:** Branch protection, required checks, and “Update branch” live on GitHub. Merging locally onto `main` and force-pushing would skip those gates.
- **Iterative:** One PR at a time. If merge is blocked (conflicts, failing CI), the tool stops so you can fix and re-run. Later splits that are already merged are skipped.

## Pipeline

1. **split-plan** → `.split-plan.md`
2. **merge-plan** (optional) → `.merge-plan.md`
3. **split-rewrite-plan** (optional) → ordered git ops
4. **split-exec** → push branches, open PRs
5. **merge-exec** → prefers `.merge-plan.md`, else `.split-plan.md`

## Prerequisites

- **GITHUB_TOKEN** with permission to merge PRs (same as split-exec; often `repo` + merge rights on the target).
- Split PRs already exist (run **split-exec** first). merge-exec looks up PRs by head branch; it does not create them.

## Usage

```bash
# Prefers .merge-plan.md if present, else .split-plan.md
merge-exec

# Merge all splits in ## Merge order (squash)
merge-exec .split-plan.md

# See what would merge; no GitHub write
merge-exec .split-plan.md --dry-run

# Prefer rebuild-branch PRs (split-exec rewrite plan, before --promote)
merge-exec .split-plan.md --rebuild-suffix -rebuild

# Wait for CI, update branch if dirty vs base
merge-exec .split-plan.md --wait-checks --update-branch

# Only splits 1 and 2; merge commits (not squash)
merge-exec .split-plan.md --only 1,2 --method merge

# After all splits merge, close the original source_pr
merge-exec .split-plan.md --close-source
```

## Options

| Option | Default | Description |
|--------|---------|-------------|
| `-n, --dry-run` | off | Resolve PRs and print order; do not merge. |
| `--method` | `squash` | `squash`, `merge`, or `rebase`. **WHY squash default:** split PRs are review units; squash keeps target history one commit per concern. |
| `--rebuild-suffix` | `-rebuild` | Look up `New PR` + suffix first, then the original branch. **WHY:** split-exec rewrite mode pushes `branch-rebuild` until `--promote`. |
| `--only` | all | Comma-separated split indexes. |
| `--no-wait-mergeable` | wait on | Fail immediately if GitHub has not computed mergeability or the PR is dirty. |
| `--wait-checks` | off | Poll until combined CI status is success. **WHY off by default:** some repos have no checks; waiting would hang until timeout. |
| `--update-branch` | off | If dirty, call GitHub “Update branch” once, then wait again. |
| `--close-source` | off | Close `source_pr` when it is still open after splits merge. **WHY opt-in:** you may still want the original PR for history. |
| `--poll-ms` | `10000` | Wait interval. |
| `--timeout-ms` | `900000` | Max wait per PR (15 minutes). |
| `--pill` | off | Run pill on `merge-exec-output.log` at exit. |
| `-v` | off | Verbose / debug. |

## Exit codes

| Code | Meaning |
|------|---------|
| `0` | Success (at least one merge, or dry-run). |
| `2` | Every split was already merged (nothing new). |
| non-zero | Lookup or merge failed (stops at the first failure). |

## Flow (per split)

1. Resolve head: `newBranch + rebuildSuffix`, then `newBranch`, or **Route to:** PR number.
2. Skip if already merged; warn-skip if closed without merge.
3. Optionally wait until `mergeable` and/or CI success; optionally update branch if dirty.
4. `PUT /pulls/{n}/merge` with the chosen method.
5. Stop on first GitHub rejection (protected branch, reviews required, conflict).

**Route-to PRs:** If the plan still says **Route to: PR #N**, merge-exec merges that number. split-exec itself rejects route-to at runtime; this path is for hand-edited plans.

## Configuration

Same **GITHUB_TOKEN** as prr / split-exec. No LLM. Logs: **merge-exec-output.log** / **merge-exec-prompts.log** (prompts stay empty — no in-process LLM).

## Troubleshooting

### "No GitHub PR for split N"

split-exec has not opened that PR, the **New PR:** branch was renamed, or you need `--rebuild-suffix` to match `feature/foo-rebuild`. Check `gh pr list --head <branch>`.

### Merge fails with "Pull Request is not mergeable"

Conflicts vs the target (often after a previous split merged). Rebase/update the split branch (`--update-branch` or GitHub UI), or merge the previous split first if you skipped `--only` order.

### "CI failure — not merging"

`--wait-checks` saw a failed combined status. Fix CI or omit `--wait-checks` if you intend to merge with failing optional checks (GitHub may still block required checks).
