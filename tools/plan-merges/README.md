# plan-merges — cluster open PRs into an executable plan

## Why this document

Operator guide for **plan-merges**. It is not **merge-plan** (that writes **`.merge-plan.md`** merge *order* for split-exec PRs). This tool writes **`.plan-merges.md`**: KEEP one open PR, CLOSE the rest as duplicates. **do-merges** is the only GitHub writer.

## Why plan-merges exists

Busy repos accumulate clone PRs (same helper, N packages, one PR each). Reviewing each one is rebase and review tax. **WHY a hard file:** A stdout “suggestion” is not idempotent (re-run → different clusters) and cannot be executed. **WHY not git-fold in v1:** Merging 20 branches into one survivor needs a clone/rewrite (split-exec class). Queue ops (keep one, close dupes with a pointer) are safe via the GitHub API.

**WHY independent of a full review:** This tool does not score the AGENTS/CONTRIBUTING dial. **`review owner/repo`** does desire then writes `.plan-merges.md` for **desired=yes** only. Use this CLI to cluster **every** listed open PR after you already filtered the queue.

## Usage

```bash
plan-merges elizaos/eliza
plan-merges elizaos/eliza --limit 80 --base develop
plan-merges elizaos/eliza --force   # rewrite even if fingerprint matches
```

Default output **`.plan-merges.md`** (gitignored).

| Option | Default | Why |
|--------|---------|-----|
| `-o` | `.plan-merges.md` | Stable path for do-merges. |
| `--limit` | 80 | File-name fetches × open PRs; 687 uncapped would stampede GitHub. `0` = all. |
| `--base` | all | Same merge target. |
| `--force` | off | Fingerprint match means the open set + SHAs did not change — rewriting would only re-roll the LLM. |

**Fingerprint:** SHA-256 of sorted `number:headSha`. **WHY SHA not titles:** Titles can be edited without changing the work; HEAD change means the plan’s KEEP survivor may be stale.

**Inputs:** Open PR list (author, title, base, draft, SHA) plus **`getPRFiles` names and +/- totals** (not `pulls.list` additions — that payload often omits them). No patches. **WHY names:** Clone titles plus overlapping paths are enough to cluster; diffs would blow the clustering prompt. Each row includes **`related_issues` / `related_prs`** (GitHub closing links + `#N` in title/branch/body, classified Issue vs PR) and a **1200-char** body snippet. **WHY not body-only Fixes:** desire closed PRs whose card was in the title (`(#30204)`) or the GitHub sidebar.

**LLM packing:** Clustering POSTs **≤12 PRs** (or **`PRR_REVIEW_CLUSTER_BATCH`**) and **~24k** table chars, then **halves** on empty body / 524 like sniff desire (**WHY:** one 225-PR POST emptied at the 8k token cap). Cross-chunk duplicates can be missed.

**Plan ops:** `KEEP` + `head_sha`, optional `CLOSE`, or `LEAVE`. Each PR number appears in at most one cluster (**WHY:** otherwise do-merges could KEEP and CLOSE the same PR). Unknown numbers from the LLM are dropped; leftover PRs become `LEAVE` (**WHY:** fail closed — do not close what the model omitted).

**KEEP/CLOSE vs LEAVE:** Same helper across N packages, clone titles, or overlapping files → **one KEEP, CLOSE the rest** (do-merges comments-then-closes; it does **not** git-fold — continue on KEEP). **LEAVE** only for a truly different bug/feature. **WHY:** Tiny fix/test farms are the reason this file exists; leaving all 65 as independent repeats review tax.

Stale KEEP SHA is **not** a `STALE:` line; **do-merges** compares `head_sha` at exec time (**WHY:** the author can push between plan and exec).

Logs: `plan-merges-output.log`, `plan-merges-prompts.log`.
