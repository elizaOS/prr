# review — LLM pull-request review

## Why this document

This is the operator guide for the **review** CLI (findings, sniff, and **`--issues`**). It does not belong in DEVELOPMENT.md (that file is the PRR fix-loop) or in story’s README (narrative/changelog, not defect review).

## Why review exists

**prr** resolves existing review comments. **review** is the other direction: it **authors** a first-pass from GitHub metadata and diffs (no clone, no code edits). Default is print-only so a write token cannot surprise the PR.

**Sniff** (`--sniff`, implied for a repo argument) is a maintainer queue filter, not a line-by-line review:

1. **Desire** — Does this PR match the repo **dial** (compiled **AGENTS.md** / **CONTRIBUTORS.md** / **CONTRIBUTING.md** on the **PR base branch**)? File names only; no unified diffs.
2. **Repo sweep only:** desire vs **that PR’s base-branch dial** (PRs whose base has no guides stay **needs_human** — they do not inherit another branch’s dial), then cluster **DESIRED: yes** into **`.plan-merges.md`**. Rewrite is skipped when the desired-PR fingerprint still matches unless **`--force`**. **WHY desire then cluster:** do not elect a not-desired PR as KEEP.
3. **Correctness / FINDING blocks** are **`review owner/repo#n`** (no `--sniff`). **WHY no diffs on sniff:** the first pass is metadata (wanted + same work), not a bug hunt.

**`--issues`** is a **different queue** from sniff. See **Issue audit** below.

Desire is **the spec, not taste**. If the dial is silent, do not invent “maintainers would not want this.” If those files are missing, **DESIRED: unsure** → **needs_human**.

**WHY repo sweep writes `.plan-merges.md`:** the first pass *is* the should-merge check; next command is `do-merges --dry-run`. Desire=no PRs stay out of that file. Standalone **`plan-merges`** still clusters **all** listed PRs (skip the dial) for a queue you already filtered.

The dial is compiled once per content hash (not a time TTL) under `~/.prr/repo-guides/…` or `<PRR_GITHUB_CACHE_DIR>/repo-guides/…`. **WHY base branch:** Policy lives on the merge target, not a PR that may rewrite the guides.

## Usage

```bash
# Print a markdown report (no GitHub write)
review https://github.com/elizaos/eliza/pull/123
review elizaos/eliza#456

# Write to a file
review elizaos/eliza#456 -o review.md

# Submit a GitHub review (COMMENT event; inline comments when LINE is set)
review elizaos/eliza#456 --post

# Sniff: desire vs dial (file names only; no diffs)
review elizaos/eliza#456 --sniff
review elizaos/eliza#456 --sniff --post   # close: comment THEN close

# All open PRs: terminal lists not-desired / needs_human; markdown is .sniff.md
review elizaos/eliza --dry-run
review elizaos/eliza --dry-run --force
review elizaos/eliza --limit 20 --dry-run
review elizaos/eliza --base develop --limit 50
review https://github.com/elizaos/eliza --sniff --post

# Open issues (not PRs): terminal lists already_resolved; markdown is .issues-audit.md
review elizaos/eliza --issues --dry-run
review elizaos/eliza --issues --limit 80 -o issues.md
review elizaos/eliza#20732 --issues
review elizaos/eliza --issues --all --dry-run
review elizaos/eliza --dry-run --force --all
# Both steps, all open issues then all open PRs:
# tools/review/run-full-dry.sh elizaos/eliza
./tools/review/run-full-dry.sh elizaos/eliza
```

`--dry-run` does **not** mean the whole repo. Default **`--limit 80`** is newest-updated first (333 open PRs → “first 80”). **`--all`** (or **`--limit 0`**) is the full queue — use that when you do not know how many cards exist. **`run-full-dry.sh`** uses **`--all`** for both queues.

Requires `GITHUB_TOKEN` and an LLM provider. **`--post`** needs permission to create reviews / comments / close PRs.

**Anthropic / proxy 524 / empty body:** Desire packs **≤25 PRs** and **≤~24k** table chars, streams SSE, and uses **8k** `max_tokens`. Clustering packs **≤12 PRs** (`PRR_REVIEW_CLUSTER_BATCH`) the same way. A remaining **524** or **HTTP 200 with no text** **halves the pack cap and retries** until N=1. **n=1** retries once. **`--limit`** is still how many PRs to sniff. Env: **`PRR_REVIEW_DESIRE_BATCH`**, **`PRR_REVIEW_DESIRE_BATCH_CHARS`**, **`PRR_REVIEW_CLUSTER_BATCH`**, **`PRR_ANTHROPIC_STREAM`**. Details: root **README** (*Talking through Cloudflare*).

## Options

| Option | Default | Why |
|--------|---------|-----|
| `--post` | off | Dry runs must never write. |
| `--event` | `COMMENT` | `REQUEST_CHANGES` blocks merge; do not default to that. |
| `--max-files` | 80 | Caps patches (and sniff file-name list) in the prompt. |
| `--max-patch-chars` | 120000 | Caps total diff so the model is not truncated mid-hunk without a budget. |
| `--max-inline` | 20 | Avoids bursting the reviews API with nits (findings review only). |
| `--github-cache-dir` | `~/.prr/github-cache` | Getter cache including comments. |
| `--github-cache-not-older-than` | **5m** (metadata/patches) | Comments/threads capped at **1m**. `0` always refetches. |
| `--issues` | off | Audit **issue cards**, not PRs. Terminal = close candidates; markdown = `.issues-audit.md`. Cannot combine with `--post`. |
| `--sniff` | off (on for a repo arg, **off** with `--issues`) | Desire vs dial (no diffs). Repo mode: terminal action list + **`.sniff.md`**; clusters desired=yes into `.plan-merges.md`. |
| `--limit <n>` | **80** (0 = all) | Caps how many open PRs **or** open issues this run lists (newest first). Not the LLM batch size. **`--dry-run` does not lift this cap.** |
| `--all` | off | Same as `--limit 0`. Do not combine with `--limit`. **WHY:** operators should not guess `800` vs `809`. |
| `--desire-batch <n>` | **25** (1–80) | PRs per desire LLM call. **WHY 25:** 80-in-one-POST 524'd on proxy gateways. |
| `--base <branch>` | all bases | Same branch world (e.g. `develop` vs `main`). |
| `--force` | off | Rewrite `.plan-merges.md` even if the desired-PR fingerprint matches. |
| `--dry-run` | default unless `--post` | Cannot combine with `--post`. |
| `--pill` | off | Same opt-in as story/prr. |

Logs: `review-output.log`, `review-prompts.log`. Sniff markdown is **desired/verdict**, not FINDING blocks (**WHY:** the findings parser would treat DESIRED/VERDICT as empty review).

Repo `--dry-run` writes **`.sniff.md`** (the full table) and **`.plan-merges.md`** when the desired-PR fingerprint changed (or **`--force`**). The **terminal** lists not-desired, needs_human, errors, and dupe CLOSE — not the markdown table. **WHY:** 80 pipe-table rows are unreadable. `--post` only applies **DESIRED: no** closes; dupe CLOSE is **`do-merges`**. If clustering is leftover LEAVE only, the console warns **do not do-merges**.

## Issue audit (`--issues`)

**WHY a separate queue:** GitHub shares one number space for issues and PRs. Sniff scores **patches people asked to merge**. Issue audit scores **cards that may still be open after a slice PR merged**. Mixing them would cluster issues into `.plan-merges.md` and let `--post` close issue cards the same way it closes not-desired PRs.

**WHY report-only:** There is no `do-issues` yet. Closing an epic because one child PR merged is the failure mode this gate exists to prevent (`#20732`: merged slice + still-open closer + parent tracker). `--post` throws `issue audit is report-only; drop --post`.

**What it does:** Lists open issues (`issues.listForRepo`, drops `pull_request` rows), loads GraphQL `closedByPullRequestsReferences`, classifies `#N` in title/body as issue vs PR, compiles the same AGENTS/CONTRIBUTORS/CONTRIBUTING **dial** as sniff (default branch, then `develop`, then `main`). LLM batches reuse sniff packing (25 / ~24k / 8k `max_tokens`, 524 split). **Terminal** is a plain list of **already_resolved** (then needs_human / out_of_spec) with title, why, and URL — not an 80-row markdown table. **WHY:** those 15 close candidates were unreadable in a pipe table. Full table + action headings go to **`.issues-audit.md`** (override with `-o`). Not `.plan-issues.md`.

**Verdicts**

| Verdict | Meaning | WHY |
|---------|---------|-----|
| `keep` | Still a valid product/bug card, or partial delivery | Default. The gate **demotes** illegal `already_resolved` here; it never invents resolved. |
| `already_resolved` | Safe to close as shipped | Code gate: ≥1 closer **merged**, **no** OPEN/DRAFT closer, **not** a tracker, **no** related OPEN PR. |
| `out_of_spec` | Dial says do not keep this kind of issue | Product-scope only (coverage-only, not-in-product). Not “rebase / CI”. |
| `needs_human` | Empty dial, omitted LLM row, or `unsure` | Fail closed. Empty Anthropic body still omits → this (same Cycle 83 trap as sniff). |

**Tracker (must stay `keep` even if a closer merged)**

- Labels `epic`, `tracker`, or `meta`.
- Body matches **Parent tracker** or **coordination discussion**.

**WHY not “Project board” or leftover `- [ ]`:** Eliza contribute templates put a project-board URL and DoD checkboxes on ordinary bugs. Treating those as trackers made `already_resolved` dead on the whole queue.

**Closers**

- OPEN / DRAFT = still in flight → cannot mark resolved.
- Unmerged **CLOSED** = abandoned sibling → does **not** block. **WHY:** the ship signal is `merged`, not “every historical closer disappeared”.
- GraphQL error → empty closer lists. **WHY:** missing linkage must not look like “no open closer, therefore done”.

**Related `#N`:** One `getIssueOrPullSummaries` for the unique numbers in the queue. Prompt lines include kind and state (`#30936 (pr OPEN)`). An OPEN related **PR** blocks `already_resolved` even when it is not a GraphQL closer (**WHY:** Cycle 92 #30042 / #30936). Related OPEN **issues** do not. LLM-omitted rows stay `needs_human` unless an OPEN closer or related OPEN PR is in flight — then `keep` (**WHY:** Cycle 92 #31385). Omit never invents `already_resolved`. **WHY batch:** per-issue GraphQL was N+1 (80 issues × 524-prone proxy).

**Single card** (`review owner/repo#n --issues`): `getIssueCard` (`issues.get`) so **closed** issues still have body/labels for the tracker gate. If `#n` is a PR: `that's a pull request — drop --issues`. **WHY not list every open issue then `find`:** that missed closed cards and stubbed empty body/labels.

**Missing dial:** every row `needs_human` (“no AGENTS.md…”). **WHY:** `out_of_spec` without a spec is taste. A **missing batch row** uses a different why (“omitted this issue”) so audits do not blame missing guides.
