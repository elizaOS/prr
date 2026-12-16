// Note: prr is a whimsical name reflecting the fun, yet serious nature of this resolver tool.
# prr (PR Resolver)

```text
    /\_____/\
   /  o   o  \
  ( ==  ^  == )
   )         (
  (           )
 ( (  )   (  ) )
(__(__)___(__)__)

sits on your PR and won't get up until it's ready
```

CLI tool to automatically resolve PR review comments using LLM-powered fixing and verification. Works with comments from humans, bots, or any reviewer.

## Philosophy

There are plenty of AI tools that autonomously create PRs, write code, and push changes without human involvement. **prr takes a different approach.**

**Human-driven, AI-assisted**: You stay in control. You decide which PR to work on, when to run prr, and when it's done. The AI handles the tedious back-and-forth with reviewers (human or bot), but you're the driver.

**The right tool for the job**: Sometimes you want to manually address feedback. Sometimes you want AI to grind through 50 nitpicks from CodeRabbit. prr gives you the option without taking over your workflow.

**AI talking to AI, supervised by humans**: Modern PRs often involve bot reviewers (CodeRabbit, Copilot, etc.) that leave dozens of comments. Instead of manually addressing each one, let prr's AI negotiate with the reviewer AI while you focus on what matters. You can always interrupt, inspect, and override.

**Safe over sorry verification**: When PRR is unsure whether a fix really covers a lifecycle, cache, cleanup, or multi-path issue, it should keep the issue open instead of optimistically marking it fixed.

**What real logs actually showed (and how PRR responds now)**: Audits found genuine problems — not hypotheticals — including **verified ∩ dismissed** overlap (misleading “done”), **tracked file not found** on paths that existed under a different extension or diff prefix, **bare `.d.ts` / fragment** paths misclassified, **0%-success models** burning rotation, and summaries that could look greener than the threads. Today: **all per-comment verified/dismissed/unverified transitions** go through **`transitionIssue`** (`tools/prr/state/state-transitions.ts`) so **`verifiedThisSession`**, **`commentStatuses`**, and legacy **`verifiedFixed` / `verifiedComments`** stay aligned — **`markVerified` / `dismissIssue`** are thin wrappers; **state load** still repairs legacy overlap and logs repair; **`tryResolvePathWithExtensionVariants`** + **`stripGitDiffPathPrefix`** (**`shared/path-utils.ts`**) address common `tsconfig.js` / `.tsx` / etc. cases; **open allowed-path policy** (**`isPathAllowedForFix`**) avoids silently dropping valid repo files under non-standard top-level dirs and lets reviews target adjacent paths; set **`PRR_STRICT_ALLOWED_PATHS=1`** to restore the legacy first-segment filter; fragments use **`path-unresolved`** via **`isReviewPathFragment`** / **`pathDismissCategoryForNotFound`**; ElizaCloud uses **`ELIZACLOUD_SKIP_MODEL_IDS`**, **`PRR_SESSION_MODEL_SKIP_FAILURES`**, optional **`PRR_SESSION_MODEL_SKIP_RESET_AFTER_FIX_ITERATIONS`**, and startup warnings when the post-skip rotation is very thin; **RESULTS SUMMARY** excludes dismissed IDs from the verified “fixed” count and **warns** if overlap still appears at exit. **Residual risk**: LLMs and heuristics can still be wrong on edge paths or weak verifiers — use **RESULTS SUMMARY**, **After Action Report**, **`PRR_STRICT_FINAL_AUDIT`** / **`PRR_STRICT_FINAL_AUDIT_UNCERTAIN`**, and **GitHub’s threads** together; after rebases, delete **`.pr-resolver-state.json`** in the clone workdir if numbers disagree with the PR (see Troubleshooting).

**WHY**: False negatives cost another pass. False positives hide real bugs, create misleading "all fixed" states, and make PR threads look cleaner than the code really is.

**Visible decisions over hidden confidence**: In verbose runs, PRR should show the actual per-comment decisions it is using internally, not just aggregate counts or a final "done" message.

**WHY**: When the PR still shows open comments, operators need to compare PRR's internal state with the GitHub conversation directly. A readable issue table makes classification mistakes obvious and auditable.

**Philosophy in practice**:
- Run prr on a specific PR (you choose)
- Watch it work, interrupt with Ctrl+C anytime
- Inspect the **PR clone** (workdir), modify files, continue — this is **not** necessarily the directory where you ran `prr` (`process.cwd()`); see [AGENTS.md](AGENTS.md) (“Clone workdir”).
- Push when *you* decide it's ready

## Features

### Core Loop
- Fetches review comments from PRs (humans, bots, or any reviewer)
- **Parses all bot comments**: Reads every comment from known review bots (not just the latest), with noise filtering and path-less issue recovery. *Why*: Bots may post multiple comments across re-reviews; parsing only the latest missed issues from earlier reviews.
- Uses LLM to detect which issues still exist in the code
- **Conservative issue detection for distributed bugs**: Lifecycle/cache/leak comments and ordering/history comments now get broader analysis context before PRR decides they are already fixed. *Why*: Some bugs live across declaration, usage, cleanup, and trimming sites; a narrow anchor snippet can make a real issue look resolved.
- **Path-resolution categories instead of blanket stale dismissals**: PRR now distinguishes `missing-file` from `path-unresolved`, and carries canonical resolved paths forward when a review cites a basename or truncated path. *Why*: "File no longer exists" was previously hiding very different root causes such as ambiguous basenames, summary-table leakage, and path fragments that only needed repo-path expansion.
- **PR-scoped basename disambiguation**: When a bare filename matches **multiple** tracked files, PRR can resolve it to the **single** path that also appears in the PR’s **changed-file list** (diff vs base). *Why*: Issue comments on `foo.ts` should target the copy the PR actually edits, not another package’s same-named file; without this, the fix loop could skip the real path as “not in clone” (see **DEVELOPMENT.md** — path accounting).
- **Canonical path for disk and git**: Where PRR reads files, checks **`git ls-tree`**, or records dismissals for a thread, it prefers **`resolvedPath`** / **`getIssuePrimaryPath`** over raw GitHub **`comment.path`** when the clone resolved a basename or extension variant. Logs and fragment gates may still show the API path so operators match GitHub. *Why*: Same rationale as basename disambiguation — wrong string → wrong file or “unreadable” snippets.
- **Dedup cluster + no-change `ALREADY_FIXED`**: If the fixer returns **`RESULT: ALREADY_FIXED`** with no disk edits, PRR dismisses the **whole LLM dedup group** (canonical + merged duplicates), not only the one row left in the queue. *Why*: Otherwise sibling thread IDs stay “open” in GitHub terms while the queue is empty → confusing **BUG DETECTED** repopulate and a false “remaining” handoff.
- **After Action Report (fixed this session)**: Boilerplate bodies (e.g. leading **`### What this adds`**) and threads verified only as **duplicates** of a canonical fix are collapsed into a short count line instead of full previews. *Why*: Keeps the AAR readable without hiding how many threads were satisfied this run.
- **Catalog-backed dismissal + auto-heal for bogus model-id advice**: Bots with stale training sometimes flag a **valid** OpenAI/Anthropic API id as a “typo” and suggest another valid id. When **both** ids appear in the committed **`generated/model-provider-catalog.json`**, PRR dismisses the comment in solvability and (by default) restores the catalog id inside quoted literals near the review line, then can commit when the run would otherwise skip the fix loop. *Why*: Avoids burning the fixer on bad vendor advice and prevents silent adoption of the wrong model string in code. See [DEVELOPMENT.md](DEVELOPMENT.md) (“Commit gate and catalog model auto-heal”) and [docs/MODELS.md](docs/MODELS.md).
- **Shared test-path inference**: Prompt building, create-file solvability, and retries now reuse the same test-target inference helper instead of maintaining slightly different regex copies. *Why*: When those phases drift, PRR can decide one test file should be created while another phase allows or explains a different one.
- Generates fix prompts and runs Cursor CLI, Claude Code, or opencode to fix issues
- **Config-driven concurrency**: Optional `PRR_MAX_CONCURRENT_LLM` (default 1) caps in-flight LLM requests; analysis batches, verification, and (with llm-api) parallel fix groups share this cap. On 429, concurrency is halved for 60s. *Why*: Default keeps behavior unchanged; raising (e.g. to 3) can cut wall-clock when the backend supports it. See Configuration.
- Verifies fixes with LLM to prevent false positives
- **Debug issue table**: Verbose mode prints a human-readable per-comment table after analysis and again at exit. *Why*: This exposes the exact `open` / `dismissed/<category>` / `verified` decision PRR is using so you can compare it with the PR thread list.
- **Final audit**: Adversarial re-verification of all issues before declaring success — asks what is still wrong (not “is it fixed?”) so weak verifiers do not rubber-stamp. Rare audit overrides (UNFIXED vs previously verified) are opt-in strict exit via `PRR_STRICT_FINAL_AUDIT`; passes via **UNCERTAIN** / truncation guard can fail CI with `PRR_STRICT_FINAL_AUDIT_UNCERTAIN`. See [DEVELOPMENT.md](DEVELOPMENT.md) and `PRR_FINAL_AUDIT_MODEL` in Configuration.

### Smart Retry Strategies
- **Lessons learned**: Tracks what didn't work to prevent flip-flopping between solutions
- **LLM-powered failure analysis**: Learns from rejected fixes to generate actionable guidance
- **Smart model rotation**: Interleaves model families (Claude → GPT → Gemini) for better coverage
- **Rotation order & skip list (llm-api/elizacloud)**: Default lists ordered by observed fix success (Claude first); models that 500/timeout or have 0% fix rate are in a skip list and never selected. *Why*: Audit showed 0%-success and error-prone models wasting rotation slots; leading with best performers improves throughput.
- **Duplicate prompt skip**: When the same set of issue IDs and lesson count is sent to the same model again, we skip the fixer and rotate to the next model. *Why*: Full-prompt hashes rarely matched; hashing issue IDs + lesson count detects same-issues-same-context and avoids redundant LLM calls.
- **Proportional batch reduce**: When the fix prompt exceeds the context cap, batch size is reduced proportionally (cap/promptLength) instead of halving. *Why*: Halving wasted iterations when only slightly over cap; proportional reduction converges in 1–2 steps.
- **Rotation reset per push iteration**: At the start of each push cycle (after the first), the model index resets to the first model so each cycle gets a "best model first" attempt instead of continuing from where the previous cycle left off. *Why*: Later push iterations were reusing the last model from the previous cycle (often one that had just 500'd or timed out), wasting time.
- **ALREADY_FIXED multi-model dismissal**: When 3+ consecutive models return ALREADY_FIXED for the same issue (any explanation), dismiss as already-fixed. Counter resets when the fixer makes changes or the issue is verified. *Why*: The existing same-explanation counter only fired when explanation text matched; a separate any-explanation counter catches the broader pattern where multiple models independently agree the issue is resolved.
- **couldNotInject in-loop dismissal**: At the start of each fix iteration, issues that have hit the could-not-inject threshold (file not in repo + no-change cycles) are dismissed and removed from the queue; if the queue is empty afterward, the run exits as all fixed. Create-file issues use a lower threshold (1) so we dismiss after one couldNotInject when the path was clearly "create this file". *Why*: The threshold was only checked at push-iteration start; inside the fix loop the same issues were retried 10+ times (output.log audit). Applying the check every iteration stops the loop; lower create-file threshold avoids retrying when the file is never created.
- **Apply-failure and no-changes handling**: When the fixer's search/replace fails to match (no files written), we treat it as no meaningful changes, skip verification, and persist a short "Previous attempt: …" for the next fix prompt. Per-file S/R failure count and consecutive no-changes use tuned thresholds (3 and 2) so we dismiss as remaining earlier instead of burning iterations. *Why*: output.log audit — the model wasn't getting explicit apply-failure feedback; passing it into the next attempt and bailing sooner reduces wasted runs. See [DEVELOPMENT.md](DEVELOPMENT.md) "Fix loop audits (output.log)".
- **Solvability for new comments**: When new bot comments arrive mid-fix-loop, they are run through the same solvability check (e.g. (PR comment), lockfiles) before being added to the queue; unsolvable ones are dismissed and not sent to the fixer. *Why*: New comments were previously added without solvability, so (PR comment) and other unfixable paths entered the queue and burned iterations (prompts.log audit).
- **Missing test files stay actionable**: If a review asks for a test/spec file that does not exist yet, PRR keeps that issue open as a create-file target instead of dismissing it as stale. *Why*: For missing-test comments, non-existence is often the thing the fixer is supposed to change.
- **Coverage-only wording on explicit test files stays in create-file flow**: If the review path already points at a missing `*.test.ts` file, PRR preserves that path even when the body says "coverage is missing here" instead of repeating "add tests". *Why*: The path itself is already strong evidence that the requested fix is to create or fill in that test file.
- **ALREADY_FIXED batch filter**: Issues the fixer has already said ALREADY_FIXED 2+ times are excluded from the next batch fix prompt (they are still dismissed at 3× by the existing counter). *Why*: Batch prompts were re-including those issues and the fixer would again return ALREADY_FIXED, wasting large prompts (prompts.log audit).
- **STALE→YES override (snippet not visible)**: When the batch verifier returns STALE but the explanation says "can't evaluate", "doesn't show", "only shows the beginning", or "incomplete", we override to YES so the issue is not falsely dismissed. *Why*: Judge instructions say use YES when code is not visible; the verifier often used different phrasings, causing 48 false STALE verdicts in one audit.
- **Hedged visibility (truncated snippet/excerpt suggests)**: Explanations that hedge on truncated context (e.g. "the truncated snippet suggests…", "the truncated excerpt suggests…") are treated as missing-code visibility, so we keep the issue open instead of accepting low-confidence STALE/NO. *Why*: "Suggests" or "appears to" with truncated context is uncertainty, not evidence the issue is fixed or obsolete.
- **Weak-identifier stale retargeting**: When a comment's line is out of range and the only backtick-extracted tokens are built-in/type names (e.g. `BigInt`, `symbol`, `Map`), PRR keeps the issue solvable with a context hint instead of dismissing as stale. *Why*: Those tokens are poor anchors; using "identifier not found" for them produced incorrect stale dismissals.
- **Single-issue focus mode**: When batch fixes fail, tries one issue at a time with randomization
- **Dynamic model discovery**: Auto-detects available models for each fixer tool
- **Stalemate detection & bail-out**: Detects when agents disagree, bails out after N cycles with zero progress
- **Large-prompt batch reduce**: When a fix prompt exceeds ~200k chars and fails (error or no-changes), the next fix iteration immediately uses a smaller batch size. *Why*: Oversized prompts cause gateway 500s and timeouts; reducing batch size on the next attempt keeps prompts within limits without burning rotation slots.

### Git Integration
- **Auto-stashing**: Handles interrupted runs gracefully by stashing/restoring local changes
- **Auto-rebase on push rejection**: If remote has new commits, automatically rebases and retries
- **Rebase vs merge detection**: When finishing after conflict resolution, we detect rebase (`.git/rebase-merge`) using the repo’s absolute path so the right command runs (`rebase --continue` vs `commit`). *Why*: PRR runs in a workdir that’s often not the process cwd; a relative `.git` path would miss `rebase-merge` and wrongly run `commit` during a rebase, leaving a stuck state.
- **Push retry cleanup**: If the post-rejection rebase fails (e.g. conflicts or "rebase-merge directory already exists"), we try `rebase --abort` first, then fall back to full git cleanup only if abort fails. *Why*: Abort restores commits; full cleanup is for stuck/corrupt state so the next run isn’t blocked.
- **Non-interactive rebase continue**: All `rebase --continue` paths use `continueRebase(git)`, which sets `GIT_EDITOR=true` so git never opens an editor. *Why*: In headless/workdir runs there’s no TTY; the configured editor would fail with "Standard input is not a terminal" or "problem with the editor 'editor'". One helper keeps behavior consistent.
- **Base branch merge (explicit refspec):** When merging the PR's base branch (e.g. `v2.0.0`) into the PR branch, PRR fetches the base with an explicit refspec (`+refs/heads/<branch>:refs/remotes/origin/<branch>`) so the tracking ref is always updated. *Why*: On `--single-branch` clones the default fetch config only includes the PR branch; a plain `git fetch origin v2.0.0` would not update `origin/v2.0.0`, leaving a stale ref and the merge-base check incorrectly reporting "already up-to-date", so the PR would stay "dirty" on GitHub. Explicit refspec forces the ref to match the remote tip every run.
- **Auto-conflict resolution**: Uses LLM tools to resolve merge conflicts automatically. Resolution is **3-way** (base + ours + theirs), with **sub-chunking** at AST boundaries when a conflict region exceeds the model’s **segment char cap** **or** exceeds **`CONFLICT_OVERSIZED_LINE_THRESHOLD`** lines (`TOP_TAILS_FALLBACK_MAX_CHUNK_LINES + 20` — **WHY:** dense short-line regions can stay under the char cap but still blow one-shot merges; eliza-style route files). If AST boundaries collapse to a **single** giant segment, **fallback** splits (blank lines / line cap) before one-shotting. **Validation** (parse TS/JS, size-regression) before write/stage. **Attempt 2** (direct API) sorts by **largest conflict first**, prints **`(i of n)`** per file, and a **heartbeat** with active path; a **yellow preflight** warns when any region is too large for **top+tails** if the main merge fails. When the main path fails, **top+tails** runs where safe (cap **280** lines per region). Parse validation failures trigger up to two retries with the error (and location) in the prompt. *Why*: Two-way merge forces the model to guess; proper merge needs the common ancestor. See [tools/prr/CONFLICT-RESOLUTION.md](tools/prr/CONFLICT-RESOLUTION.md).
- **Conflict prompt injection skip**: File-content injection is skipped for conflict-resolution prompts. *Why*: The conflict prompt already embeds each file; re-injecting would duplicate content (e.g. CHANGELOG twice), blow prompt size, and cause 504s.
- **Large conflicted files (chunked embed)**: For files over ~30k chars with conflicts, only the conflict sections (with context) are embedded in the prompt, not the full file. *Why*: Full-file embed doubles prompt size and causes 504s; sections are enough for correct `<search>`/`<replace>` output.
- **Token auto-injection**: Ensures GitHub token is in remote URL for push authentication; fetch and pull also use the token when the remote has no credentials (one-shot auth URL), so "Checking for conflicts" and pull never hang on a password prompt. **Why:** Repos cloned without token in the URL would otherwise block during fetch with no visible output; timeout + token fix it (see CHANGELOG).
- **CodeRabbit auto-trigger**: Detects manual mode and triggers review on startup if needed
- Batched commits with LLM-generated messages (not "fix review comments")
- **Thread replies (GitHub feedback)**: With `--reply-to-threads`, PRR posts a short reply on each review thread when it fixes or dismisses an issue (e.g. "Fixed in \`abc1234\`." or "No changes needed — already addressed before this run."). **Resolving threads** (collapse with checkmark) is **on by default** with replies; use **`--no-resolve-threads`** or **`PRR_RESOLVE_THREADS=0`** to leave conversations open. **WHY:** Reviewers see visible feedback in the PR conversation instead of only in PRR's exit summary; one reply per thread keeps noise low and leaves room for human follow-up. See [docs/THREAD-REPLIES.md](docs/THREAD-REPLIES.md).
- **Thread working reactions (👀)**: While working each inline review comment, PRR can post an **`eyes`** reaction on that comment (**REST**), **on by default**, independent of **`--reply-to-threads`**. **WHY:** Gives the same lightweight “someone is looking at this” signal many review bots use, during long fix runs, without opting into full thread replies. Throttled + deduped + disables on sustained rate-limit or first hard API error so REST issues never stall the fix loop. Opt out: **`--no-thread-working-reactions`** or **`PRR_THREAD_WORKING_REACTIONS=0`**. See **[docs/THREAD-REPLIES.md](docs/THREAD-REPLIES.md)** (section *Thread working reactions*).

### Token & cost optimizations
- **Fix iterations default**: `--max-fix-iterations` defaults to `0` meaning *unlimited* — the fix loop runs until all issues are resolved or another exit (e.g. stalemate). *Why*: Previously 0 was used literally so the loop ran zero times; we now map 0 to "no cap" so the default behaves as documented.
- **Think-tag stripping**: Models like Qwen emit `<think>` reasoning blocks; we strip them from responses and ask Qwen not to emit them. *Why*: Saves ~30% output tokens and avoids breaking parsers that expect responses to start with "YES"/"NO".
- **Verifier rejection cap**: After the verifier rejects an issue twice (fix or ALREADY_FIXED claim), we dismiss it as "exhausted" and stop retrying. *Why*: Fixer/verifier stalemates otherwise loop indefinitely.
- **No-verified-progress exit**: After two consecutive push iterations with zero new verified fixes, we exit cleanly. *Why*: Same issues keep failing; re-run after manual edits or new bot comments.
- **Dismissal-comment pre-check**: Before calling the LLM to generate a "Note:" comment, we check a ±7 line window for an existing Note:/Review: comment, and also skip when the reason already describes a code change (already-fixed). *Why*: Avoids redundant LLM calls when a comment was already added or the fix is self-documenting.
- **Skip dismissal LLM for already-fixed**: We no longer call the LLM to generate a Note for issues dismissed as already-fixed; code/diff is self-documenting. *Why*: Audit showed 62% of dismissal LLM responses were EXISTING; skipping saves tokens.
- **Relax file constraint on retry**: When the fixer returns CANNOT_FIX/WRONG_LOCATION and mentions another file, we persist that path and allow it on the next attempt so the fixer can edit the correct file. *Why*: Prompts.log audit showed 7 identical 33k-char prompts for one cross-file issue; persisting the other file avoids burning all models and can resolve on retry.
- **Persisted dedup cache**: LLM dedup results (including cross-file grouping) are stored in state keyed by comment ID set with **`schema: 'dedup-v2'`**; repeat runs with the same comments skip the dedup LLM steps. *Why*: In-memory cache reset each run; persisting saves tokens and latency. Older state without **`schema`** recomputes so grouping matches the current pipeline.
- **Heuristic dedup same-caller**: Comments on the same file that share the same primary symbol (e.g. method name) and the same caller file (e.g. "runner.py:146") are merged even when authors differ. *Why*: Prompts.log audit showed duplicate issues from cursor vs claude describing the same async/caller mismatch; merging them avoids duplicate fix attempts.
- **Dedup GROUP validation + prompt guard**: Dedup now rejects malformed `GROUP:` lines when any index is out of range or the canonical index is not in the group, and the prompt explicitly says valid indices are only `1..N`. *Why*: A prompts.log audit showed the model returning `GROUP: 2,5,7` for only 3 comments; rejecting invalid groups avoids wrong merges and the prompt reduces those hallucinations up front.
- **Verifier strength for API/signature fixes**: Fixes whose comment mentions async/await, caller, signature, or TypeError are verified with a stronger model when available. *Why*: Weak default verifier approved a fix that missed the call-site update (e.g. print_results still calling generate_report() without await/args); stronger model catches call-site bugs.
- **Verifier expanded context for type/signature issues**: When a review comment mentions async/await, signatures, TypeErrors, or callers, the verifier sees up to 500 lines of the file (vs default 200). *Why*: Type/signature fixes often involve function bodies and their call sites; the default window was too narrow, causing false "never assigned" rejections.
- **Lifecycle-aware verification context**: Comments about leaks, stale cache entries, missing cleanup, or unbounded maps/sets now get lifecycle-aware snippets that include declaration, usage, and cleanup sites across the file, and they bypass the risky "pattern absent" auto-verify shortcut. *Why*: These issues are about control flow over time, not a single line. A narrow local snippet can make a broken cleanup path look fixed.
- **Ordering-aware analysis context**: Comments about newest-vs-oldest retention, `fromEnd`, or history trimming now use either full-file context or multi-range ordering excerpts during analysis. *Why*: These bugs usually depend on the interaction between data ordering and a later selection call; a single local excerpt often misses half the bug.
- **Dismissal-comment skips**: We skip the dismissal-comment LLM when the reason says "file no longer exists" or "file not found", and we post-filter generated comments that only restate the surrounding code. *Why*: Avoids sending a prompt for a missing file and avoids inserting generic "extracts metrics"-style noise.
- **Multi-file nudge**: When TARGET FILE(S) lists multiple files and the review mentions callers (await, file:line), the fix prompt adds a line urging updates to implementation and every call site. *Why*: Reduces fixer updating only one file and leaving call sites broken.
- **Wider batch snippets**: When context headroom ≥100k chars, batch verification uses 2500/3000 char limits per comment/code snippet (vs 2000/2000). *Why*: Reduces false positives from truncation.
- **Rotation by success rate**: Legacy model rotation orders models by persisted success rate (best first). *Why*: Low-success models no longer get tried before proven performers.
- **CodeRabbit analysis chain stripping**: Comment bodies are sanitized to remove CodeRabbit "Analysis chain" and "Script executed" blocks before analysis/fix prompts. *Why*: CodeRabbit embeds 5–15 shell runs per comment (~200–1500 chars each); the analyzer only needs the actual finding, not script output—saves ~30% on affected prompts.
- **No-op change skip**: Identical search/replace blocks from the fixer are skipped. *Why*: Prevents wasted verification and keeps file-change counts accurate.
- **All-no-op skip verification**: When every fixer change block was a no-op (search === replace), we treat the iteration as "no changes" and skip the verification LLM call, going straight to rotation. *Why*: Avoids running the verifier on unchanged code; saves latency and keeps behavior consistent with git state.
- **Skip model recommendation for 1–2 issues**: The separate model-recommendation LLM call runs only when there are 3+ unresolved issues; otherwise we use default rotation. *Why*: Saves ~29s and tokens on simple runs.
- **Skip predict-bots when --no-wait-bot**: When `--no-wait-bot` is set, we skip the LLM "likely new bot feedback" prediction after commit. *Why*: Prediction is display-only; skipping saves ~26s when the user isn't waiting for bot reviews.
- **Predict-bots changed-files guard**: The display-only predictor skips tiny meta-only diffs (e.g. small `.gitignore` changes), tells the model to output only files present in the commit diff, and filters predictions to `changedFiles`. *Why*: A prompts.log audit showed the predictor hallucinating `scripts/build-skills-docs.js` from a `.gitignore`-only diff; filtering to actual changed files saves tokens and removes noisy UX output.
- **Lesson caps for large batches**: When fixing 10+ issues at once, we cap global and per-file lessons so the prompt stays under ~100k chars. *Why*: Prevents gateway timeouts and prompt poisoning from oversized prompts.
- **LLM dedup (per file)**: Runs when a file has **3+** survivors after heuristic dedup, **or** exactly **2** when **authors differ** and **`primarySymbolFromBody`** matches (after severity/framing strip). *Why*: Heuristics cover same-author pairs; cross-bot pairs on the same bug (e.g. Claude + Cursor on **`_multiplier`**) need one cheap-model merge. *Why not always 2*: Same-author pairs of two are usually already merged heuristically; extra LLM calls only when the signal is strong.
- **Issue-comment ingestion**: Non-review bodies (README/setup dumps, very short non-actionable text) are filtered before markdown parsing; parsed **`ic-*`** rows from the same author/path are collapsed by similarity **before** snippet fetch. *Why*: Re-posted bot reviews and pasted docs inflated the queue and file reads (elizaOS/cloud#417 class PRs).
- **Cross-file dedup (Phase 3)**: When **≥5** issues remain after per-file dedup, one batched cheap-model pass may merge items on **different files** that share the same root-cause fix; canonical gets a **`contextHints`** line listing sibling paths. *Why*: One mistake repeated across services (e.g. CoT + temperature) should not require four separate fix cycles.
- **maxFixIterations 0 = unlimited**: `--max-fix-iterations 0` is treated as unlimited (not zero). *Why*: Without this, 0 meant zero iterations and the run did analysis-only with no fix attempts.
- **File injection by issue count & dynamic budget**: Injected file contents are chosen by how many issues reference each file (most first); total injection budget is tied to the model’s context cap. *Why*: Puts the injection cap toward files most likely to need search/replace; avoids overshooting small-context or underusing large-context models.
- **Shared prompt budget for injected code text**: Snippet windows, full-file audit excerpts (when too large for one prompt), and per-fix “current code” in batch verification share **`shared/prompt-budget.ts`** — **`computeBudget`** (model ceiling minus reserved wrapper chars, optional per-slot divisor) and **`fitToBudget`** (line-centered excerpts). *Why*: Previously each path used its own char/line caps; they drifted and caused either too little context (weak verifier / false STALE) or prompts that blew small model windows. One module tracks **WHY** each knob exists; see **DEVELOPMENT.md**.
- **Batch injection filter (rounds 2+)**: In later fix rounds, file injection is limited to files that still have at least one unfixed issue via `allowedPathsForInjection`. *Why*: Already-fixed files waste context budget; filtering keeps the prompt focused and leaves room for files that need changes.
- **Single-issue full file context**: Single-issue fix prompts send the full file (up to 600 lines) instead of a short snippet. *Why*: Models responded INCOMPLETE_FILE/UNCLEAR when given only 15-30 lines; full file gives enough context for correct fixes.
- **Rewrite escalation for non-injected files**: Files mentioned in the prompt but not injected (or with repeated S/R failures) are escalated to full-file rewrite. *Why*: When the model never saw file content, search/replace usually fails; asking for the full file avoids matching failures.
- **Delay full-file escalation for simple issues**: For files where all targeting issues have importance ≤ 3 and ease ≤ 2, we only escalate to full-file rewrite when the file was not injected (not when over S/R failure threshold). *Why*: Full-file rewrites are expensive and time out more; for simple issues we rely on S/R first.

### Robustness
- Hash-based work directories for efficient re-runs
- **State persistence**: Resumes from where it left off, including tool/model rotation position and dedup cache (comment set → duplicate grouping). *Why*: Dedup is deterministic for the same comment set; persisting avoids re-running the dedup LLM on every run.
- **Model performance tracking**: Records which models fix issues vs fail, displayed at end of run; used to sort rotation order (best first). *Why*: Tries proven models before chronic low performers.
- **5-layer empty issue guards**: Prevents wasted fixer runs when nothing to fix
- **Graceful shutdown**: Ctrl+C saves state immediately; double Ctrl+C force exits
- **Session vs overall stats**: Distinguishes "this run" from "total across all runs"
- **Prompt size and injection caps**: Base prompt + injected file content are capped (e.g. 200k total) with a minimum injection allowance so the model still sees key files when the base prompt is large. *Why*: Prevents gateway 500s from oversized requests while avoiding "zero injection" when the base is already big.
- **No-changes parsing**: When the fixer reports "no changes", the explanation is parsed from prose only; content inside `<change>`, `<newfile>`, and `<file>` blocks is ignored. *Why*: Prevents false positives from code or test fixtures that happen to contain phrases like "already fixed" or "no changes".
- **Empty snippet handling**: When the judge or fix-verifier has no code snippet for an issue, we show an explicit placeholder instead of an empty block (e.g. "snippet unavailable — do NOT respond STALE"). *Why*: Empty blocks forced the model to guess; the placeholder steers toward YES-with-explanation when code isn't visible and avoids false STALE.
- **Grouping rule (same method, different fix)**: Comment dedup does not group comments that target the same method but require different fixes (e.g. "add method" vs "change call site"). *Why*: Wrong merges cause one fix to address both or drop nuance; the rule reduces false groupings observed in audits.
- **Recap/meta bare-file filtering**: Summary/status recap blocks are filtered before path inference, and bare filenames are only treated as actionable when the comment wording clearly points to a file-specific fix. *Why*: Review recaps like "| Location | Suggestion |" were leaking `banner.ts`, `logger.ts`, and `reply.ts` into the queue as fake file issues.
- **Incomplete-snippet verdict recovery**: Explanations that admit the model could not actually see enough code now keep the issue open even if the model answered `NO`, not just `STALE`. *Why*: "Fixed" is not trustworthy when the verifier explicitly says the relevant code was truncated or not visible.
- **504/gateway timeout: two retries with backoff**: On 504 or request timeout, we retry up to twice with 10s then 20s delay. *Why*: Single retry was often insufficient for transient gateways; two retries give the gateway time to recover.
- **AAR exhausted list**: The After-Action Report lists every exhausted issue (path:line) so operators know which need human follow-up. *Why*: Exhausted issues were only summarized by count; listing them makes follow-up actionable.
- **Judge rule (NO when code already implements)**: Batch verification prompt instructs the judge to respond NO and cite code when the current code already addresses the review. *Why*: Reduces unnecessary ALREADY_FIXED fix attempts when the judge would otherwise say YES.
- **Model recommendation wording**: We ask "explain why these models in this order" instead of "brief reasoning". *Why*: Models echoed "brief reasoning" literally; the new wording yields actionable explanation.
- **Credential redaction in push logs**: All push and rebase error/debug output is sanitized so `https://token@host` is never logged. *Why*: Git errors can contain remote URLs with tokens; redacting prevents credential leakage.
- **Worktree-safe rebase detection**: Rebase-vs-merge and "rebase still in progress?" use a shared helper that resolves the real git dir when `.git` is a file (worktrees). *Why*: In worktrees the check would otherwise fail; one implementation keeps completeMerge and pull conflict loop correct.

## Installation

This repo contains **prr** (PR Resolver), **pill** (Program Improvement Log Looker), **split-plan** (PR decomposition planner), **split-exec** (execute split plan), **merge-exec** (merge split PRs in plan order), **story** (PR narrative & changelog), and **review** (LLM first-pass PR review). All use a shared library under `shared/`; tool code lives under `tools/prr/`, `tools/pill/`, `tools/split-plan/`, `tools/split-exec/`, `tools/merge-exec/`, `tools/story/`, and `tools/review/`.

### Repository layout (contributors & agents)

**WHY document this:** PRR clones the **target PR’s repo** into a **workdir**; this monorepo is the **tool source**. Confusing the two causes wrong paths in patches and audits.

| Layer | Path | Role |
|-------|------|------|
| **Shared** | `shared/` | Logger (plus timing/token modules), config, git helpers, **`shared/constants/`** (barrel via **`shared/constants.ts`** shim), runners, path-utils — **no imports of** `tools/pill/` **from here** (**WHY:** lower layer stays tool-agnostic). |
| **PRR** | `tools/prr/` | CLI, **`resolver.ts`**, **`resolver-proc.ts`** (re-export facade only), **`workflow/`**, **`llm/`**, **`github/`**, **`state/`**. |
| **Other tools** | `tools/pill/`, `tools/split-plan/`, … | Each tool has its own entry point; **pill after logs** runs from those CLIs via **`after-close-logs.ts`**, not from **`shared/logger.ts`** (**WHY:** layering). |

For architecture diagrams, key file tables, and fix-loop internals, see **[DEVELOPMENT.md](DEVELOPMENT.md)**. For clone workdir rules, constants file names, and conventions (e.g. option bags **`XOptions`**), see **[AGENTS.md](AGENTS.md)**. For **optional future** structural ideas (e.g. moving **`GitHubAPI`** / **`LLMClient`** into `shared/`), see **[docs/ROADMAP.md](docs/ROADMAP.md)**. Completed refactors are recorded in **[CHANGELOG.md](CHANGELOG.md)**.

```bash
npm install
npm run typecheck

# Run prr directly
node dist/tools/prr/index.js <pr-url>
```

### Split-plan: PR decomposition planner

The **split-plan** tool analyzes a large PR (diffs, commits, dependencies), discovers open PRs on the same base branch as “buckets,” and writes a human-editable `.split-plan.md` with a dependency analysis and a proposed split into smaller, reviewable PRs. *Why*: LLM agents often produce PRs that mix refactors, features, and fixes; splitting by concern keeps reviews human-sized. **split-exec** reads that plan and iteratively cherry-picks commits into existing or new PR branches and opens new PRs. **merge-plan** uses the **same flags** as split-plan (`-o`, `-v`, `--max-patch-chars`, `--pill`) but writes **`.merge-plan.md`**, not `.split-plan.md`. **merge-exec** then merges (prefers `.merge-plan.md` if present). See **[tools/split-plan/README.md](tools/split-plan/README.md)**, **[tools/merge-plan/README.md](tools/merge-plan/README.md)**, **[tools/split-exec/README.md](tools/split-exec/README.md)**, and **[tools/merge-exec/README.md](tools/merge-exec/README.md)**.

### Pill: Program Improvement Log Looker

**pill** audits a project using its output.log and prompts.log (from prr, story, split-exec, or a previous pill run) and appends an improvement plan to **pill-output.md** and **pill-summary.md**. Those files are **generated artifacts** — do not commit them (see **`.gitignore`**). In this repo, triaged follow-ups live in **[pill-inventory/INDEX.md](pill-inventory/INDEX.md)** (**DEVELOPMENT.md** — Pill output triage). Pill is analysis-only: no fixers, verification, or commits. *Why*: Logs are evidence of behavior (failures, retries, model rotations); turning that into an actionable plan helps improve the project without duplicating prr’s fix loop. Pill runs on close only when you pass **`--pill`** (prr, story, split-exec, split-plan). While **assembling context** (especially story-read on huge logs), the spinner shows **stages and chapter progress** (`i/n`); **`--verbose`** prints the same as gray **`[pill] …`** lines. See **[tools/pill/README.md](tools/pill/README.md)** for full documentation and WHYs.

```bash
# Or link globally (prr, pill, split-plan, split-exec, and story available)
npm link
prr --version     # See the cat!
pill --help       # Pill CLI
split-plan --help  # PR decomposition planner
merge-plan --help  # Same flags; writes .merge-plan.md (not .split-plan.md)
split-exec --help  # Execute split plan (cherry-pick, push, create PRs)
merge-exec --help  # Merge those PRs in ## Merge order
story --help      # PR narrative & changelog
review --help     # LLM first-pass PR review (print; --post to GitHub)
```

### Story: PR or branch narrative & changelog

The **story** tool builds a narrative, feature catalog, and changelog (Added/Changed/Fixed/Removed) from a PR or branch. Three modes: **PR** (title/body + commits + files), **single branch** (commit history only, no comparison), **two branches** (`--compare <branch>`; order auto-detected, story is about the branch you passed first). See **[tools/story/README.md](tools/story/README.md)** for full documentation and WHYs.

```bash
# PR
story https://github.com/owner/repo/pull/123
story owner/repo#456

# Single branch (commit history only)
story owner/repo@feature/siwe
story https://github.com/owner/repo/tree/feature/siwe

# Two branches (story from older → newer; primary branch = first arg)
story https://github.com/owner/repo/tree/v2-develop --compare v1-develop

# Write to file; verbose; tune context size
story owner/repo#456 --output CHANGELOG.md
story owner/repo@branch -v --max-commits 200 --max-files 500
story --help   # PR narrative & changelog
```

Requires the same config as prr: `GITHUB_TOKEN` and an LLM provider (e.g. `ELIZACLOUD_API_KEY` or `ANTHROPIC_API_KEY`). Logs: `story-output.log`, `story-prompts.log`.

### Review: LLM first-pass on a PR

The **review** tool reads title, body, and (for a full review) GitHub file patches. It does **not** edit the clone (that is **prr**). **`review owner/repo --dry-run`** is a **metadata first-pass**: desire vs each PR’s **base-branch** AGENTS/CONTRIBUTING dial (file names, **no diffs**), then cluster **DESIRED: yes** into **`.plan-merges.md`**. Terminal lists **not desired / needs_human**; the markdown table is **`.sniff.md`**. **`review owner/repo --issues`** is a **separate** first-pass over **issue cards** (`keep` / `already_resolved` / `out_of_spec` / `needs_human`): no clone, no `.plan-merges.md`, **`--post` rejected**. Terminal lists **already_resolved** (close candidates); the markdown table is **`.issues-audit.md`**. **WHY not sniff:** sniff is “should this PR merge?”; `--issues` is “is this card still a live bug/epic after slice PRs merged?” **WHY the resolved gate:** a merged child PR must not close an epic that still has OPEN closers, a related OPEN PR, or a Parent tracker (`#20732`). Ordinary bugs are still markable resolved — template “Project board” / leftover `- [ ]` are **not** trackers. Desire rows include **related GitHub issues vs PRs**. Desire / issue-audit LLM calls use **25** rows each (`--desire-batch`; **`--limit`** is still the queue cap, default 80; **`--all`** = every open card). **WHY no correctness here:** that is `review owner/repo#n` without `--sniff`. **`--post`** comments-then-closes **DESIRED: no** PRs only. See **[tools/review/README.md](tools/review/README.md)** (*Issue audit*).

```bash
review https://github.com/elizaos/eliza/pull/123
review elizaos/eliza#456 --sniff --dry-run
review elizaos/eliza --limit 20 --dry-run
review elizaos/eliza --issues --dry-run
review elizaos/eliza --issues --all --dry-run
review elizaos/eliza#20732 --issues
```

Logs: `review-output.log`, `review-prompts.log`.

### plan-merges / do-merges (duplicate open PRs)

**WHY a file, not a suggestion:** Re-running an LLM cluster is not idempotent. **plan-merges** writes **`.plan-merges.md`** (KEEP / CLOSE / LEAVE). **do-merges** comments then closes dupes. This is **not** **merge-plan** / **merge-exec** (those merge *split* PRs in order). v1 does not git-fold branches. See **[tools/plan-merges/README.md](tools/plan-merges/README.md)** and **[tools/do-merges/README.md](tools/do-merges/README.md)**.

```bash
plan-merges elizaos/eliza --limit 80
do-merges --dry-run
```

## Configuration

### GitHub App vs PAT

CLI tools talk to GitHub over HTTPS (REST, GraphQL, `git clone`/`fetch`/`push`). There is **no webhook server**. Installing an App on a repo does **not** give you a token; tools mint one when they know `owner/repo`.

**WHY App (preferred when creds are set):** Identity is `your-app[bot]`, permissions are least-privilege per install, rate limits are higher than a user PAT, and tokens expire (~1 hour). **WHY not a webhook:** minting is outbound JWT → `GET …/installation` → `POST …/access_tokens`. **WHY App wins over leftover `GITHUB_TOKEN`:** a PAT in `.env` would otherwise hide App mode after you add a key. **WHY `GITHUB_AUTH=token`:** escape hatch for a personal PAT without deleting App env.

**App mode needs both** an issuer (`GITHUB_APP_CLIENT_ID` preferred, else `GITHUB_APP_ID`) **and** a key (`GITHUB_APP_PRIVATE_KEY` or `GITHUB_APP_PRIVATE_KEY_PATH`). **WHY not “any `.pem` in `auth/`”:** a leftover key file must not silently switch every CLI from PAT to App. After App mode is on, a **single** `auth/*.pem` can still be used to *read* the key if PATH is unset.

**Git HTTPS** uses `https://x-access-token:<token>@github.com/…`. **WHY:** installation tokens (`ghs_`) and fine-grained PATs fail if the token is only the URL username (`https://ghs_…@` → git asks for a password). Classic `ghp_` still works with this form.

**Bind after `owner/repo`:** URL tools parse the CLI argument first; plan-file tools parse the plan, then `bindGithubAuth`. **WHY:** mint is per installation (`GET /repos/{owner}/{repo}/installation`). Octokit uses a **live getter** plus remint (`githubApiForConfig`) so a frozen `ghs_` is not kept for a long run.

Install the App on the target org/repo (Contents / Issues / Pull requests as needed). Set `PRR_BOT_LOGIN` to `your-app[bot]` for thread-reply idempotency. Debug mint: `bun auth/mint-installation-token.ts owner/repo`. Operator notes: **DEVELOPMENT.md** (*GitHub App auth*).

| Variable | Purpose |
|----------|---------|
| `GITHUB_TOKEN` | GitHub PAT. Ignored when App creds are set unless `GITHUB_AUTH=token`. |
| `GITHUB_APP_CLIENT_ID` / `GITHUB_APP_ID` + PEM | Optional GitHub App — tools mint `ghs_` tokens (`shared/github/resolve-token.ts`). **WHY Client ID as JWT `iss`:** GitHub’s current App JWT guidance; numeric App ID still works. |
| `GITHUB_AUTH` | `token` forces the PAT even if App creds exist. |
| `PRR_BOT_LOGIN` | App bot login for thread-reply idempotency (e.g. `slop-cash[bot]`). |
| `PRR_GITHUB_CACHE_DIR` | JSON cache of **GitHubAPI getters** (reads only, including review comments). **review** defaults to `~/.prr/github-cache`; **prr** needs this set (or `--github-cache-dir`). |
| `PRR_GITHUB_CACHE_NOT_OLDER_THAN` | Max age of a cache hit for most getters. **Review comments** (`getReviewComments` / threads) are capped at **1m**. `0` = always refetch (still write). |
| `PRR_GIT_SHA` / `PRR_SOURCE_COMMIT` | Optional — stamp startup/`output.log` when the prr tree has **no** `.git` (vendored install). If `.git` exists in the prr package root, revision comes from `git rev-parse` instead. **Not** `GITHUB_SHA` (host repo). |
| `ELIZACLOUD_API_KEY` / provider keys | LLM gateway or direct API: **`ANTHROPIC_API_KEY`**, **`OPENAI_API_KEY`**, **`NVIDIA_API_KEY`** or **`NVIDIA_CLOUD_API_KEY`** (NVIDIA NIM / integrate API), **`OPENROUTER_API_KEY`** (OpenRouter). First-class providers: **`nvidiacloud`**, **`openrouter`**, **`ollama`**, **`lmstudio`** (see below). |
| `NVIDIA_BASE_URL` | Optional — OpenAI-compatible API root for **`nvidiacloud`** (default **`https://integrate.api.nvidia.com/v1`**). |
| `OPENROUTER_BASE_URL` | Optional — API root for **`openrouter`** (default **`https://openrouter.ai/api/v1`**). |
| `OPENROUTER_HTTP_REFERER` / `OPENROUTER_APP_TITLE` | Optional — OpenRouter [ranking headers](https://openrouter.ai/docs) (`HTTP-Referer`, `X-Title`) when using **`openrouter`**. |
| `ANTHROPIC_BASE_URL` | Optional — Anthropic Messages API origin (default **`https://api.anthropic.com`**). No trailing **`/v1`**. Custom origins use **`ANTHROPIC_AUTH_TOKEN`** (Bearer) and raw HTTP (not the Anthropic JS SDK). |
| `ANTHROPIC_AUTH_TOKEN` | Optional — Bearer credential for a custom Messages origin. Official API still uses **`ANTHROPIC_API_KEY`**. |
| `PRR_ANTHROPIC_HTTP_RETRIES` | Anthropic (**LLMClient** + **llm-api** fixer): extra **5xx / Cloudflare 52x / 429 / network** retries per `complete()` (**0–15**). Default **4** (**5** HTTP attempts). **WHY:** See **Anthropic HTTP retries** below. |
| `PRR_ANTHROPIC_RETRY_BACKOFF_MS` | Optional comma-separated delays (ms) between those attempts. Default **15000,30000,45000,60000**. **WHY:** A Cloudflare **524** already waited on the origin; 2s/4s/8s (ElizaCloud 500 path) would immediately 524 again. |
| `PRR_ANTHROPIC_STREAM` | Custom Anthropic origin: **`0`** disables Messages **SSE**. Default **on**. **WHY:** Cloudflare 524 is origin silence (~100s); streaming sends bytes before the JSON would have been ready. |
| `PRR_REVIEW_DESIRE_BATCH` | Repo sniff: max PRs per desire LLM call (**1–80**, default **25**). |
| `PRR_REVIEW_DESIRE_BATCH_CHARS` | Repo sniff: max chars of PR metadata tables per desire call (default **24000**). |
| `OPENAI_BASE_URL` | Optional — when using **`PRR_LLM_PROVIDER=openai`** or the **`llm-api`** fixer, the OpenAI client / HTTP layer uses this as the API root. For **local OpenAI-compatible** servers it must end with **`/v1`** (e.g. Ollama **`http://host:11434/v1`**, LM Studio **`http://localhost:1234/v1`**). This is **not** Ollama’s native **`/api/...`** URL (that tree is a different protocol). See **Local OpenAI-compatible backends** below. You can still point **`openai`** at NVIDIA or OpenRouter URLs if you prefer one key layout; first-class **`nvidiacloud`** / **`openrouter`** IDs give clearer defaults and diagnostics. |
| `PRR_LLM_MODEL` | Pin the primary fixer/verifier model |
| `PRR_VERIFIER_MODEL` | Stronger model for batch verification (when default is weak) |
| `PRR_FINAL_AUDIT_MODEL` | Model for adversarial final-audit pass only |
| `PRR_STRICT_FINAL_AUDIT` | `1` / `true` — exit **2** when final audit re-queues were overridden (audit said UNFIXED for previously verified issues) |
| `PRR_STRICT_FINAL_AUDIT_UNCERTAIN` | `1` / `true` — exit **2** when the run succeeds but final audit **passed** any issue via **UNCERTAIN** or **truncation guard** |
| `PRR_THREAD_REPLY_INCLUDE_CHRONIC_FAILURE` | `1` / `true` — with `--reply-to-threads`, also post a short reply for **`chronic-failure`** dismissals (default: skip) |
| `PRR_MAX_CONCURRENT_LLM` | In-flight LLM cap (default `1`) |
| `PRR_ELIZACLOUD_SERVER_ERROR_RETRIES` | ElizaCloud only: inner **500/502/504** retry index per `complete()` call (**0–15**). Unset: **3** HTTP attempts locally, **5** when **`CI=true`**. Override in CI for flaky gateways (e.g. empty 500 bodies on batch check). |
| `PRR_ELIZACLOUD_GATEWAY_FALLBACK_MODELS` | ElizaCloud only: comma-separated model ids tried **after** **2** consecutive gateway/server-class errors on the current model in one `complete()` (e.g. DeepInfra **502** on Qwen). **`off`** / **`none`** / **`0`** disables. Default chain skips ids in the built-in skip list unless **`PRR_ELIZACLOUD_INCLUDE_MODELS`** re-enables them. **`getElizacloudGatewayFallbackModels`** in **`shared/constants.ts`**. |
| `PRR_ELIZACLOUD_EXTRA_SKIP_MODELS` | Comma-separated ids **added** to the built-in ElizaCloud skip list (`shared/constants.ts` **`ELIZACLOUD_SKIP_MODEL_IDS`**) |
| `PRR_ELIZACLOUD_INCLUDE_MODELS` | Comma-separated ids to **remove** from the built-in skip list (re-enable after transient timeouts) |
| `PRR_SESSION_MODEL_SKIP_FAILURES` | Skip a model for the rest of the run after N zero-fix verification failures (`0` = off) |
| `PRR_SESSION_MODEL_SKIP_RESET_AFTER_FIX_ITERATIONS` | After N fix iterations **since each model was session-skipped**, drop that key so rotation can retry it (`0` / unset = off) |
| `PRR_DIMINISHING_RETURNS_ITERATIONS` | Warn after N consecutive iterations with no new verified fixes (`0` = off) |
| `PRR_EXIT_ON_STALE_BOT_REVIEW` | `1` / `true` — exit setup **before clone** if bot review SHA ≠ PR HEAD (stale inline comments) |
| `PRR_EXIT_ON_UNMERGEABLE` | `1` / `true` — exit when GitHub (REST) reports **`mergeable: false`** or **`mergeableState: dirty`** and **`--no-merge-base`** is in effect: **before clone** (setup) **and** at the **start of each push iteration** after a fresh `pulls.get` (so `mergeable: null` at first fetch does not skip the check). With default base merge, PRR still runs but logs visible merge-noise warnings (see **DEVELOPMENT.md** / Cycle 80). |
| `PRR_CLEAR_ALL_DISMISSED_ON_HEAD` | `1` / `true` — on PR HEAD change, clear **all** dismissals (default: clear **`already-fixed`**, **`chronic-failure`**, and **`stale`**; keep other categories) |
| `PRR_STRICT_ALLOWED_PATHS` | `1` / `true` — restore **legacy** first-segment allowlist for fixer paths (static **`REPO_TOP_LEVEL`** + PR **`changedFiles`** roots). **Default (unset):** any repo-relative path passes except absolute, **`node_modules`**, **`dist/`**, **`.cursor` / `.prr` / `root`**. **WHY default open:** audits showed unknown roots like **`agent/`** were stripped from **`allowedPaths`**, blocking injection and wasting iterations; adjacent files in reviews need to be editable without maintaining a global dir list. |
| `PRR_MID_LOOP_NEW_COMMENT_CAP` | Max new bot threads to enqueue **per mid–fix-loop batch** (default **`45`**). **`0`** = unlimited. Defers overflow until the next full comment analysis. |
| `PRR_DISABLE_BLAST_RADIUS` | `1` / `true` — skip blast-radius graph (no deprioritization or injection subset from radius) |
| `PRR_BLAST_RADIUS_DEPTH` | Max graph hops from changed files over imports **and** reverse edges (default **`2`**) |
| `PRR_BLAST_RADIUS_DISMISS` | `1` / `true` — dismiss issues whose primary path is outside the radius as **`out-of-scope`** (default: deprioritize only) |
| `PRR_BLAST_RADIUS_MAX_FILES` | Max tracked source files scanned for the graph (default **`5000`**) |
| `PRR_BLAST_RADIUS_TIMEOUT_MS` | Abort graph build after this many ms (default **`30000`**) |
| `PRR_BLAST_RADIUS_MAX_DIR_NEIGHBORS` | Skip same-directory proximity when a directory has more than this many tracked files (default **`30`**) |
| `PRR_DISABLE_LATENT_MERGE_PROBE` | `1` / `true` — skip **`git merge-tree`** dry-merge vs `origin/<prBranch>` during sync (default: probe on) |
| `PRR_DISABLE_LATENT_MERGE_PROBE_BASE` | `1` / `true` — skip the **second** dry-merge vs `origin/<prBase>` (GitHub mergeable/dirty); default runs when base ≠ PR branch |
| `PRR_MATERIALIZE_LATENT_MERGE` | `1` / `true` — when the PR-tip probe predicts conflicts, run **`git merge origin/<branch> --no-commit --no-ff`** before pull so LLM conflict resolution can run early |
| `PRR_MATERIALIZE_LATENT_MERGE_BASE` | `1` / `true` — when the **PR-vs-base** probe predicts conflicts, run **`git merge origin/<prBase> --no-commit --no-ff`** for early LLM resolution |
| `PRR_BOT_LOGIN` | Optional override for thread-reply idempotency; if unset, PRR uses `GET /user` with your token |
| `PRR_REPLY_TO_THREADS` | `true` / `1` — opt in to posting thread replies (same as CLI **`--reply-to-threads`**) |
| `PRR_RESOLVE_THREADS` | **`0`** / **`false`** / **`off`** — when replies are on, do **not** resolve review threads (default is to resolve; same as **`--no-resolve-threads`**) |
| `PRR_THREAD_WORKING_REACTIONS` | **`0`** / **`false`** / **`off`** — disable 👀 on review comments while working issues (default: on; same as **`--no-thread-working-reactions`**) |
| `PRR_THREAD_WORKING_REACTION_MIN_MS` | Minimum ms between reaction POSTs in one run (default **`1000`**; invalid values fall back to default) |
| `PRR_THINKING_BUDGET` | Extended thinking token budget for Claude-class models; values above **500,000** clamp with a warning (**`shared/config.ts`**) |
| `PRR_LLM_MIN_DELAY_MS` | Override min ms between ElizaCloud request starts per slot (default **6,000** — see **`shared/constants/models.ts`**) |
| `PRR_LLM_TASK_TIMEOUT_MS` | Optional cap (ms) on concurrent pool tasks (**`0`** = none) |
| `PRR_LLM_API_REQUEST_TIMEOUT_MS` | **llm-api** only: fixed per-request timeout (ms) for non-full-file fix calls; unset = auto **90s → 180s** by prompt size (full-file rewrite stays **180s**). **Merge-conflict** batches (`MERGE CONFLICT RESOLUTION`) use **lower** char thresholds for the same caps (**18k+ → 120s**, **28k+ → 150s**, **45k+ → 180s**) so ~30–40k batches are less likely to hit client timeouts |
| `PRR_CLONE_TIMEOUT_MS` / `PRR_FETCH_TIMEOUT_MS` | Clone / fetch timeouts for large remotes (**AGENTS.md** / **Troubleshooting**) |
| `PRR_DISABLE_CONFLICT_SEPARATOR_REPAIR` | `1` — disable automatic insertion of missing **`=======`** between conflict markers |
| `PRR_DISABLE_MODEL_CATALOG_SOLVABILITY` / `PRR_DISABLE_MODEL_CATALOG_AUTOHEAL` | Disable catalog **0a6** dismissal and/or quoted-literal auto-heal (**AGENTS.md**) |
| `PRR_MODEL_CATALOG_PATH` | Override path to **`model-provider-catalog.json`** (malformed → empty catalog + warn) |
| `PILL_OUTPUT_LOG_PATH` / `PILL_PROMPTS_LOG_PATH` | Standalone **pill** rerun on explicit log paths (**`.env.example`** pill section) |

**CLI (related):** pass **`--merge-base`** when GitHub reports the PR as not mergeable / dirty and you want PRR to merge the PR base before the fix loop.

Create a `.env` file (see `.env.example`):

```bash
# PAT-only, or leftover PAT (ignored when App env is set)
# GITHUB_TOKEN=ghp_xxxx

# GitHub App (preferred): install the app on the repo, then
# GITHUB_APP_CLIENT_ID=Iv23…
# GITHUB_APP_PRIVATE_KEY_PATH=auth/your-app.private-key.pem
# WHY PATH or PRIVATE_KEY: a stray auth/*.pem must not select App mode by itself.
# Tools mint installation tokens at startup (no webhook).
# GITHUB_AUTH=token  # WHY: force PAT without deleting App env
# PRR_BOT_LOGIN=your-app[bot]  # WHY: GET /user is the App, not the human login

# LLM for verification (anthropic or openai)
PRR_LLM_PROVIDER=anthropic
PRR_LLM_MODEL=claude-sonnet-4-5-20250929
ANTHROPIC_API_KEY=sk-ant-xxxx

# Or use OpenAI
# PRR_LLM_PROVIDER=openai
# PRR_LLM_MODEL=gpt-4o
# OPENAI_API_KEY=sk-xxxx

# Or NVIDIA NIM / integrate (OpenAI-compatible)
# PRR_LLM_PROVIDER=nvidiacloud
# NVIDIA_API_KEY=nvapi-...
# PRR_LLM_MODEL=meta/llama-3.1-405b-instruct

# Or OpenRouter
# PRR_LLM_PROVIDER=openrouter
# OPENROUTER_API_KEY=sk-or-...
# PRR_LLM_MODEL=google/gemini-2.0-flash-001

# Default fixer tool (rotates automatically when stuck)
# If not set, prr will auto-detect which tool is installed
# PRR_TOOL=cursor

# Optional: max concurrent LLM requests (default 1). Raise to reduce wall-clock time when the backend allows.
# PRR_MAX_CONCURRENT_LLM=3
# Optional: min delay in ms between starting successive requests per slot (default 6000). Override if tuning rate limits.
# PRR_LLM_MIN_DELAY_MS=6000
# Optional: comma-separated ElizaCloud model IDs to include even if on the skip list (e.g. if timeouts were gateway-specific).
# PRR_ELIZACLOUD_INCLUDE_MODELS=openai/gpt-4o-mini,anthropic/claude-3.7-sonnet
# Optional: legacy strict first-segment allowlist for fixer paths (see README “Fixer allowed paths”).
# PRR_STRICT_ALLOWED_PATHS=1
```

**Local OpenAI-compatible backends (Ollama, LM Studio)**  
Both servers expose an **OpenAI-compatible** **`/v1`** HTTP API. PRR supports them two ways:

1. **Preferred — first-class providers:** **`PRR_LLM_PROVIDER=ollama`** or **`lmstudio`** (see bullets below). **WHY:** Dedicated defaults (`OLLAMA_BASE_URL` / `LMSTUDIO_BASE_URL`), **`max_tokens`**-style request fields, startup reachability checks, and **`llm-api`** selection follow **`PRR_LLM_PROVIDER`** so the fixer subprocess matches PRR’s analysis backend without hand-syncing **`OPENAI_BASE_URL`**.

2. **Legacy — generic OpenAI client:** **`PRR_LLM_PROVIDER=openai`** plus **`OPENAI_BASE_URL`** ending in **`/v1`**, **`OPENAI_API_KEY`** (often any non-empty string locally), and **`PRR_LLM_MODEL`**. **WHY:** One code path for any OpenAI-compatible root (including OpenRouter/NVIDIA URLs) when you already use that layout; same **`/v1`** rule — the SDK and **`llm-api`** call **`models.list`** and **`/chat/completions`** under that root.

**Ollama (first-class):** Default **`OLLAMA_BASE_URL`** is **`http://127.0.0.1:11434/v1`**. If you use **`OLLAMA_HOST`** / a reverse proxy on another port, set **`OLLAMA_BASE_URL`** to **`…/v1`**, not **`…/api`** (**WHY:** **`/api/*`** is Ollama’s native JSON API, not OpenAI-compatible).

**LM Studio (first-class):** Start the local server (default **`LMSTUDIO_BASE_URL`** **`http://127.0.0.1:1234/v1`** — see **[developer OpenAI-compat docs](https://lmstudio.ai/docs/developer/openai-compat)**). **`PRR_LLM_MODEL` is required** — use the model id from the LM Studio server UI. **WHY:** There is no single universal default id across installs.

**Smoke-test** (from any machine that can reach the server):

```bash
curl -sS "${OPENAI_BASE_URL%/}/models" | head
curl -sS -X POST "${OPENAI_BASE_URL%/}/chat/completions" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${OPENAI_API_KEY:-ollama}" \
  -d "{\"model\":\"${PRR_LLM_MODEL}\",\"messages\":[{\"role\":\"user\",\"content\":\"Say OK\"}],\"max_tokens\":128}"
```

**Limitations:** Model rotation / skip lists are tuned for cloud gateways; local runs are best with **`PRR_TOOL=llm-api`** or another fixer that uses your keys, and a single pinned **`PRR_LLM_MODEL`**. Some reasoning-heavy models may fill **`completion_tokens`** in a server-specific **`reasoning`** field until **`max_completion_tokens`** is high enough — if PRR logs empty LLM bodies for **`PRR_LLM_PROVIDER=openai`**, try a higher completion budget on the server or a model that returns the answer in **`message.content`**.

**`llm-api`, explicit providers, and model-list validation (WHY)**  
- **`PRR_LLM_PROVIDER=openrouter`** or **`nvidiacloud`**: **`llm-api`** uses that backend **only when the matching key is set** (`OPENROUTER_API_KEY`, or **`NVIDIA_API_KEY`** / **`NVIDIA_CLOUD_API_KEY`**). If you set the provider explicitly but omit the key, **`checkStatus`** reports **not ready** instead of silently falling through to ElizaCloud when **`ELIZACLOUD_API_KEY`** is also present. **WHY:** Avoids the subprocess fixer hitting a different gateway than PRR’s main config (audit: key-order vs explicit intent).

- **`isAvailable()`** sets both internal and **public** **`provider`** on success so logs between availability checks and **`getClient()`** show the correct backend. **WHY:** Operators and debug paths read **`runner.provider`** immediately after detection.

- **Startup rotation (`validateAndFilterModels` in `tools/prr/models/rotation.ts`):** OpenRouter/NVIDIA model lists use keys from **`loadConfig()`** **or**, if those fields were not passed through, **`OPENROUTER_API_KEY`** / **`getNvidiaApiKeyFromEnv()`** from the environment. **`llm-api`**’s resolved **`provider`** also gates whether OpenRouter/NVIDIA **`/v1/models`** is queried. **WHY:** Keeps list-fetch aligned with **`checkStatus`** when config objects and env differ (split-brain).

- **Empty `GET /v1/models` (or equivalent)** — network failure, local server down, or empty response: For **`llm-api`** on OpenAI-compatible backends (OpenRouter, NVIDIA, Ollama, LM Studio, native OpenAI/Anthropic when lists are used), rotation entries built from fallbacks or LM Studio’s pinned **`PRR_LLM_MODEL`** are **kept** when the fetched set is empty; PRR only **removes** a model when the provider returned a **non-empty** list and the id is missing. **WHY:** Otherwise a failed list call stripped every fallback and the fixer had nothing to rotate to (audit: local providers).

- **Reachability (`validateOllamaReachable` / `validateLmStudioReachable`):** Connection errors are detected from the full **`Error`** chain including **`cause`** (OpenAI SDK often wraps **`ECONNREFUSED`** there). **WHY:** Fail fast with a clear message instead of misclassifying as an unknown API error.

**NVIDIA Cloud and OpenRouter (first-class providers)**  
Both use the same **OpenAI-compatible** transport as **`openai`** / ElizaCloud (chat + **`models.list`**), with provider-specific env vars and defaults in **`shared/config.ts`** and **`shared/constants/models.ts`**:

- **`PRR_LLM_PROVIDER=nvidiacloud`** — set **`NVIDIA_API_KEY`** or **`NVIDIA_CLOUD_API_KEY`**. Optional **`NVIDIA_BASE_URL`** (default **`https://integrate.api.nvidia.com/v1`**). Default **`PRR_LLM_MODEL`** when unset: **`meta/llama-3.1-405b-instruct`** (override if your account exposes different NIM ids). **`llm-api`**, **pill**, and **split-plan** use the same provider id.
- **`PRR_LLM_PROVIDER=openrouter`** — set **`OPENROUTER_API_KEY`**. Optional **`OPENROUTER_BASE_URL`** (default **`https://openrouter.ai/api/v1`**), **`OPENROUTER_HTTP_REFERER`**, **`OPENROUTER_APP_TITLE`**. Default model when unset: **`google/gemini-2.0-flash-001`** (OpenRouter-style **`vendor/model`** ids — pin **`PRR_LLM_MODEL`** to what your key can access).
- **`PRR_LLM_PROVIDER=ollama`** — local **OpenAI-compatible** bridge (default **`OLLAMA_BASE_URL`** **`http://127.0.0.1:11434/v1`**). Optional **`OLLAMA_API_KEY`** (default **`ollama`** for the SDK). Default **`PRR_LLM_MODEL`** when unset: **`llama3.2`** — override to a model you have pulled. **`llm-api`** honors **`PRR_LLM_PROVIDER`** first so the fixer matches PRR’s backend.
- **`PRR_LLM_PROVIDER=lmstudio`** — LM Studio local server (default **`LMSTUDIO_BASE_URL`** **`http://127.0.0.1:1234/v1`**). Optional **`LMSTUDIO_API_KEY`** (default **`lm-studio`**). **`PRR_LLM_MODEL` is required** (no universal default id — use the model id from the LM Studio server UI). Same **`PRR_LLM_PROVIDER`** priority for **`llm-api`**.

**Compatibility:** You can still use **`PRR_LLM_PROVIDER=openai`** with **`OPENAI_BASE_URL`** set to Ollama, LM Studio, OpenRouter, or NVIDIA **`…/v1`** and a matching **`OPENAI_API_KEY`**; first-class **`nvidiacloud`** / **`openrouter`** / **`ollama`** / **`lmstudio`** are preferred for defaults, **`max_tokens`** vs **`max_completion_tokens`**, key discovery in **`llm-api`**, and startup validation messages. **`generated/model-provider-catalog.json`** is **not** extended for these gateways in the first pass — runtime **`/v1/models`** discovery is used for rotation where applicable.

**OpenAI-compatible chat: `max_tokens` vs `max_completion_tokens` (WHY)**  
Official **OpenAI** and **ElizaCloud** chat completions accept **`max_completion_tokens`** (and newer OpenAI models reject legacy **`max_tokens`**). Many third-party **`/v1/chat/completions`** stacks (notably **NVIDIA**, **OpenRouter**, **Ollama**, and **LM Studio**) still expect **`max_tokens`** only; sending **`max_completion_tokens`** alone can return **400**. PRR, **`llm-api`**, and **pill** therefore branch on provider when building the request body (**`shared/llm/openai-compat-chat-params.ts`** — single place so transport, subprocess fixer, and pill stay aligned).

**pill (`--pill`) and OpenAI-compat providers (WHY)**  
Standalone **pill** and **`prr --pill`** use the same env keys as PRR. The pill CLI’s default **`--audit-model`** is still an Anthropic id for historical reasons; when the **detected** provider is **`openai`**, **`nvidiacloud`**, **`openrouter`**, **`ollama`**, or **`lmstudio`** and you did not set **`PILL_AUDIT_MODEL`**, pill substitutes that provider’s default audit/story models so requests are not sent to the wrong API (**`tools/pill/config.ts`**). **`PILL_LLM_PROVIDER=lmstudio`** requires **`PILL_LLM_MODEL`** (same as PRR). Override anytime with **`PILL_AUDIT_MODEL`**, **`PILL_LLM_MODEL`**, or **`PILL_LLM_PROVIDER`**. Details: **[tools/pill/README.md](tools/pill/README.md)** (LLM provider and default models).

**Concurrency (optional)**  
- **`PRR_MAX_CONCURRENT_LLM`** (integer 1–32, default unset ⇒ 1): Maximum number of LLM requests in flight at once. Analysis batches, verification, and (when using llm-api) parallel fix groups all share this cap. **WHY:** Default 1 keeps behavior unchanged and avoids 429s; raising it (e.g. to 3) lets analysis and fix run in parallel and can cut wall-clock time significantly when the backend (e.g. ElizaCloud) supports it.  
- **`PRR_LLM_MIN_DELAY_MS`** (integer ≥ 0, default unset ⇒ 6000): Minimum milliseconds between starting successive requests per slot. **WHY:** Spacing requests reduces burst 429s; override only when tuning for a specific gateway.

**ElizaCloud skip-list override (optional)**  
- **`PRR_ELIZACLOUD_INCLUDE_MODELS`** (comma-separated model IDs): Models to *include* in rotation even if they are on the default skip list (e.g. `openai/gpt-4o`, `openai/gpt-4o-mini`, `anthropic/claude-3.7-sonnet`). **WHY:** Those models are skipped by default because audits showed timeouts or 0% fix rate on some gateways; if your environment is different, set this to re-enable them (e.g. `PRR_ELIZACLOUD_INCLUDE_MODELS=openai/gpt-4o-mini`). Full IDs or short names (e.g. `gpt-4o-mini`) both work.

**Fixer allowed paths (optional)**  
- **`PRR_STRICT_ALLOWED_PATHS`** (`1` / `true` / `yes`): Enables the **strict** first-segment heuristic in **`shared/path-utils.ts`** **`isPathAllowedForFix`**. **WHY off by default:** Real PRs use top-level dirs outside the old static list; stripping those paths emptied **`allowedPaths`** and **`allowedPathsForInjection`**, so batch fixes could not see the target file (Cycle 72). **WHY on sometimes:** If comment bodies often mention dependency-style paths you do not want in the allowlist, strict mode rejects segments that look like package names unless they appear in **`REPO_TOP_LEVEL`** or in the PR’s **`git diff --name-only`** file list (**`setDynamicRepoTopLevelDirs`** in **`tools/prr/workflow/main-loop-setup.ts`**). Hard denies (absolute paths, **`node_modules`**, **`dist/`**, **`.cursor` / `.prr`**) always apply. See **DEVELOPMENT.md** (State invariants — fixer allowed paths).

**Blast radius (optional)**  
After the PR’s changed files are known, PRR can build a **best-effort** dependency “bubble” (whole-file regex for imports/includes across common languages, plus same-directory and filename-pattern neighbors), then:

- **Deprioritize** threads whose primary file is outside that set (**`sortByPriority`** — out-of-scope last).
- **Narrow llm-api prompt injection** to paths inside the bubble (**`allowedPathsForInjection`**); the fixer’s **batch allowlist stays full** so edits to legitimately related files are not blocked — **WHY:** Save context on huge repos without the silent “empty injection” failure mode strict path filters caused.
- **Opt-in dismiss** with **`PRR_BLAST_RADIUS_DISMISS=1`** (**`out-of-scope`** + thread reply). Default is deprioritize only.

**WHY the feature:** Focus order and tokens on files likely related to the PR diff without requiring **`tsc`**, **`go list`**, language servers, or parsers in the clone. **WHY graceful degradation:** If the graph hits **`PRR_BLAST_RADIUS_TIMEOUT_MS`**, **`PRR_BLAST_RADIUS_MAX_FILES`**, or any error, PRR treats **all** issues as in-scope (same as **`PRR_DISABLE_BLAST_RADIUS=1`**) — no silent “fix nothing” path. Implementation uses **async** filesystem probes in **`shared/dependency-graph/specifier-resolver.ts`** so large scans do not block the event loop. See **DEVELOPMENT.md** (Blast radius), **`.env.example`**, **docs/ROADMAP.md** (optional follow-ups).

**Fix-loop hygiene (optional)**  
- **`PRR_SESSION_MODEL_SKIP_FAILURES`** (integer, default **4**; set **`0`** to disable): After this many cumulative verification failures for a tool/model pair **with no verified fix in this process**, skip that model until the next run; a verified fix clears the skip. **WHY:** Audit runs showed 0%-success models still consuming rotation slots; skipping for the rest of the session saves tokens without editing the static skip list in code.  
- **`PRR_SESSION_MODEL_SKIP_RESET_AFTER_FIX_ITERATIONS`** (integer; unset = off): Each session-skipped model key is removed after N **subsequent** completed fix iterations (per key, not a single global reset). **WHY:** Pill-output #847 — models skipped early get another chance after the loop has moved on, without clearing fresher skips on the same boundary.  
- **`PRR_DIMINISHING_RETURNS_ITERATIONS`** (integer, default **10**; set **`0`** to disable): Emit one **warning** when this many consecutive fix iterations produce **no** new verified fixes. **WHY:** Gives operators a visible cue to intervene (merge base, manual edits, or stop) instead of burning API budget quietly.

**Clone / fetch (optional)**  
- **`PRR_CLONE_TIMEOUT_MS`** (default 900000): Max ms for the initial clone. Large repos or slow connections may need more (e.g. 600000 for 10 min). Progress is logged every 30s.
- **`PRR_CLONE_DEPTH`** (optional): If set to a positive integer (e.g. `1`), clone uses **`git clone --depth`** (shallow clone). Faster on huge repos; trade-off: incomplete history.
- **`PRR_FETCH_TIMEOUT_MS`** (default 60000): Max ms for fetch during update/merge. Increase for slow networks. Non-integer env values use the default; **`--verbose`** logs a debug line if the value is invalid.
- **`PRR_LLM_TASK_TIMEOUT_MS`** (optional): Max ms per concurrent pool worker for LLM batch verification and parallel fix groups. Unset or `0` = no cap; env values below 5000 ms clamp to 5000.
- **Latent merge probe (sync):** After **`git fetch`**, **`checkForConflicts`** runs **`git merge-tree --write-tree`** on **`HEAD`** vs **`origin/<prBranch>`** (Git 2.38+) so PRR can warn about conflicts **before** `git status` shows an in-progress merge. A **second** probe runs **`HEAD`** vs **`origin/<prBase>`** when the PR’s GitHub base differs from the PR branch — closer to **mergeable / dirty** than the PR-tip probe alone. **`PRR_MATERIALIZE_LATENT_MERGE=1`** / **`PRR_MATERIALIZE_LATENT_MERGE_BASE=1`** start the matching real **`git merge --no-commit`**. **`PRR_DISABLE_LATENT_MERGE_PROBE=1`** / **`PRR_DISABLE_LATENT_MERGE_PROBE_BASE=1`** turn each probe off (e.g. huge repos).

**Provider model catalog (optional)**  
- **`PRR_MODEL_CATALOG_PATH`**: Absolute or relative path to a `model-provider-catalog.json` override. **WHY:** Forks or air-gapped runs can point at a custom snapshot; default is the repo’s `generated/model-provider-catalog.json`.
- **`PRR_DISABLE_MODEL_CATALOG_SOLVABILITY=1`**: Skips solvability check **0a6** (no dismissal of “both ids in catalog” model-typo advice). **WHY:** Escape hatch if framing regex misfires or you want every comment analyzed by the LLM regardless.
- **`PRR_DISABLE_MODEL_CATALOG_AUTOHEAL=1`**: Skips deterministic file rewrite for those comments (dismissal still applies when solvability is enabled). **WHY:** Inspect or fix strings manually without PRR touching the workdir.

**Audit / exit (optional)**  
- **`PRR_STRICT_FINAL_AUDIT`**: Set to `true` or `1` to exit with code **2** when the run succeeds but **audit overrides** exist (final audit said **UNFIXED** for issues that were previously verified; PRR normally re-queues those — overrides are a rare edge case tracked in state). Default exit remains **0** in that case.
- **`PRR_STRICT_FINAL_AUDIT_UNCERTAIN`**: Exit **2** when the run succeeds but at least one issue **passed** final audit via **`UNCERTAIN`** or the **truncation guard** (audit did not affirm a normal **FIXED**). Default **0**.
- **`PRR_FINAL_AUDIT_MODEL`**: Model id for the **adversarial final-audit** pass only. If unset, PRR uses **`PRR_VERIFIER_MODEL`** if set, else **`PRR_LLM_MODEL`**. **WHY:** Small default verifiers can mark UNFIXED by repeating review text while the prompt already shows fixed code; pinning a stronger model (often the same as the fixer) reduces false re-queues.

On 429 (rate limit), PRR calls `notifyRateLimitHit()` and temporarily halves effective concurrency for 60s so the next run backs off without a code change.

### Anthropic HTTP retries (proxies, Cloudflare 524)

**What:** `shared/llm/anthropic-gateway.ts` (`postAnthropicMessages`, `AnthropicHttpError`, `getAnthropicHttpMaxRetries`). Wired in **`tools/prr/llm/llm-client-transport.ts`** and **`shared/runners/llm-api.ts`** (`with504Retry` when the fixer is Anthropic). **review** / **story** / **prr** verification use LLMClient, so a repo sniff desire batch gets the same retries.

**WHY retries exist:** Non-ElizaCloud `complete()` used **`max504Retries=0`**. A custom **`ANTHROPIC_BASE_URL`** (Cloudflare in front of Messages) often returns **HTTP 524** with a full HTML error page on a large POST. The client used to throw that HTML and abort (e.g. `review owner/repo --dry-run` at Desire check). Auth and payload errors (**401 / 403 / 400 / 413**) still fail immediately — **WHY:** retries cannot fix a bad key or an oversized request.

**WHY summarize HTML:** Dumping 800 characters of Cloudflare markup hid the real status (`524: A timeout occurred` in `<title>`). Operators need one line in the terminal and in `output.log`.

**WHY yellow `Anthropic: transient HTTP 524 — retry n/N in Ns…`:** Default-on retries can wait minutes; a spinner that only says “Desire check (batch)…” looks hung. **`PRR_ANTHROPIC_HTTP_RETRIES=0`** restores fail-fast.

**Pill:** Custom-gateway POSTs throw the same **`AnthropicHttpError`** (no HTML dump). Pill’s own loop retries connection-class errors and 429, not the full 524 schedule — **WHY:** pill already chunks audits to avoid gateway timeouts; PRR/review batch prompts are the ones that historically 524’d once.

**Talking through Cloudflare (custom `ANTHROPIC_BASE_URL`):** A **524** means the **origin** (the pool) did not send a complete response before Cloudflare’s proxy read timeout (often ~100s). There is no “ideal PR count” — 25 small titles can be faster than 10 huge file lists. We pack by **count + table chars**, **stream SSE** so CF sees TTFB during decode, **cap sniff `max_tokens` at 8k**, **ignore Retry-After on 524** (that header is for 429), and **split the batch** if it still 524s. If you run the proxy: raise Cloudflare **origin / proxy read timeout** (or grey-cloud the API hostname). `PRR_ANTHROPIC_STREAM=0` if the pool cannot SSE.

### Troubleshooting (state, summary, logs)

- **Where state lives:** Per-PR resolver state is **`.pr-resolver-state.json`** at the **root of the clone workdir** (same directory as the PR checkout — see verbose lines like **Reusing existing workdir** or **Workdir preserved**). Lessons may live under **`.prr/`** inside that clone; resolver state is **not** only under **`.prr/`**.
- **Stale or contradictory decisions:** If the debug issue table or **RESULTS SUMMARY** looks wrong after a rebase, force-push, or manual edits, delete **`.pr-resolver-state.json`** in that workdir and re-run PRR (or remove the workdir with **`--no-keep-workdir`** on a previous run, then run again so clone is fresh). **WHY:** Head-change rules clear **verified** (and some dismissals), but a corrupted or hand-edited file can still confuse a run.
- **Same comment ID in both verified and dismissed:** PRR enforces **verified ∩ dismissed = ∅** on **load** and when marking verified/dismissed; overlap at end-of-run is unexpected — treat as a bug and **delete the state file** after capturing **`output.log`**. Debug logs may still list **Overlap IDs** during the run while repair runs.
- **“Cleaned N overlap” / “removed … from verifiedFixed” on startup:** Normal **one-time** repair of legacy state; no action if the run then looks sane. If the same message repeats every run or **RESULTS SUMMARY** still shows **verified ∩ dismissed**, delete **`.pr-resolver-state.json`** in the clone workdir (see **Where state lives** above) and use **`prr --clean-state`** on the PR if that file was committed by mistake.
- **`PRR_STRICT_STATE_OVERLAP=1`:** Optional — **fails load** (throws) when verified and dismissed still share a comment id **before** auto-repair, so corrupt hand-edited state does not silently continue. Default (unset) keeps automatic overlap cleanup. See **`.env.example`** / **AGENTS.md**.
- **`verifiedFixed` huge vs current PR (yellow warning):** Often stale IDs from older PR heads; pruning uses **`currentCommentIds`** for display. Clearing state resets counts.
- **Final audit re-queues:** **RESULTS SUMMARY** shows **Final audit re-queued: N** when the adversarial pass said **UNFIXED** for issues that were previously verified (safe-over-sorry). Details and paths appear in the **After Action Report** block and in **`output.log`**.
- **Re-verify everything:** **`--reverify`** ignores cached verification for another pass without deleting state (see CLI table).
- **State committed to git by mistake:** Run **`prr`** with **`--clean-state`** on the same PR URL to remove **`.pr-resolver-state.json`** from git tracking in the workdir (cleanup mode); use **`--clean-all`** for broader cleanup. See **`prr --help`**.
- **`PRR_FETCH_TIMEOUT_MS`:** Non-numeric values fall back to the default; with **`--verbose`**, a debug line notes invalid values. Check for typos if your setting seems ignored.
- **`PRR_LLM_TASK_TIMEOUT_MS`:** Optional per pool-task wall-clock cap (ms) for concurrent LLM batches / fix groups (`runWithConcurrency`). Unset or `0` = no cap. Env values below `5,000` ms are clamped to `5,000`. Invalid values disable the cap and log a debug line when verbose. Programmatic override: `runWithConcurrency(tasks, n, { taskTimeoutMs })` (no clamp; for advanced use / tests).
- **Partial base-merge resolutions:** When merge with **`origin/<base>`** fails part-way, PRR stores resolved file text in state for the next run. If **`origin/<base>`** moves to a new commit before you re-run, that cache is **cleared** so you don’t reuse content from an old merge attempt.
- **Model catalog missing:** If **`generated/model-provider-catalog.json`** is absent, solvability **0a6** (dismiss bogus “model typo” noise) is **skipped** with a one-time console warning — run **`npm run update-model-catalog`** (or set **`PRR_MODEL_CATALOG_PATH`**).
- **Thread replies: many HTTP 422 / “Validation Failed”:** PRR prints a **summary line** (succeeded vs 422 vs other vs skipped). Mass 422 usually means review comments are anchored on an **old commit** (see startup warning when a bot’s review SHA ≠ PR HEAD) or GitHub will not accept a reply on that thread anymore. **Mitigations:** wait for bots to re-review current HEAD, see **`PRR_EXIT_ON_STALE_BOT_REVIEW`** in **AGENTS.md**, and **[docs/THREAD-REPLIES.md](docs/THREAD-REPLIES.md)** (422 section).
- **Thread working reactions: no 👀 or “disabled further” warning:** Reactions require a token that can **`POST`** [reactions on pull request review comments](https://docs.github.com/en/rest/reactions/reactions#create-reaction-for-a-pull-request-review-comment) and a numeric **`databaseId`** on the comment (synthetic rows are skipped). **`--dry-run`** never calls the API. If you see a **yellow** line that reactions were **disabled for this run**, GitHub returned rate-limit or a hard error — use **`--no-thread-working-reactions`** / **`PRR_THREAD_WORKING_REACTIONS=0`** on token-tight CI, or widen spacing with **`PRR_THREAD_WORKING_REACTION_MIN_MS`**. **WHY:** Default-on should stay safe for automation: one clear message beats hundreds of identical errors. Details: **[docs/THREAD-REPLIES.md](docs/THREAD-REPLIES.md)**.
- **Pre-commit hooks / staged-file automation:** This **prr** repository does **not** ship bundled git hooks (pill sometimes cites hook paths from **application** repos). See **AGENTS.md** (**Pre-commit hooks**); install hooks in the repo you are developing, not here.
- **Anthropic / proxy `524: A timeout occurred` (HTML from Cloudflare):** Transient origin timeout on **`ANTHROPIC_BASE_URL`**. LLMClient and **llm-api** retry (default **4** extra waits of **15s–60s**). Repo sniff desire is **25 PRs per LLM call** (`--desire-batch`). If it still dies after retries, lower `--desire-batch` or `--limit`, or raise **`PRR_ANTHROPIC_HTTP_RETRIES`**. **401/403** will not retry — check **`ANTHROPIC_AUTH_TOKEN`**. See **Anthropic HTTP retries** above.

### Why These Defaults?

- **Claude Sonnet 4.5** for verification: Best balance of accuracy and speed. Opus is overkill for yes/no verification. Haiku misses edge cases.
- **Cursor** as default fixer: Most capable agentic coding tool. Falls back to others automatically.

## Usage

```bash
# Basic usage - auto-detects installed CLI tool
prr https://github.com/owner/repo/pull/123

# Shorthand syntax
prr owner/repo#123

# Auto-push mode - full automation loop
prr https://github.com/owner/repo/pull/123 --auto-push

# Use specific fixer tool
prr https://github.com/owner/repo/pull/123 --tool claude-code

# Dry run - show issues without fixing
prr https://github.com/owner/repo/pull/123 --dry-run
```

### Story (examples)

```bash
# PR
story https://github.com/owner/repo/pull/123
story owner/repo#456

# Single branch (commit history only)
story owner/repo@feature/siwe
story https://github.com/owner/repo/tree/feature/siwe

# Two branches (story from older → newer; primary branch = first arg)
story https://github.com/owner/repo/tree/v2-develop --compare v1-develop

# Write to file; verbose; tune context size
story owner/repo#456 --output CHANGELOG.md
story owner/repo@branch -v --max-commits 200 --max-files 500
story --help   # PR narrative & changelog
```

```bash
prr https://github.com/owner/repo/pull/123 --keep-workdir

# Re-verify all issues (ignore verification cache)
prr https://github.com/owner/repo/pull/123 --reverify

# Custom context size for LLM batching (default: 400k chars)
prr https://github.com/owner/repo/pull/123 --max-context 200000

# All options
prr https://github.com/owner/repo/pull/123 \
  --tool cursor \
  --model claude-4-sonnet-thinking \
  --auto-push \
  --max-fix-iterations 10 \
  --max-push-iterations 3 \
  --poll-interval 120 \
  --max-context 400000 \
  --reverify \
  --keep-workdir \
  --verbose
```

### CLI Options Reference

| Option | Default | Description |
|--------|---------|-------------|
| `--tool <name>` | `cursor` | Fixer tool: cursor, claude-code, aider, opencode, codex, llm-api |
| `--model <model>` | (auto) | Override model for fixer tool |
| `--auto-push` | **on** | Push after fixes verified, wait for re-review, loop |
| `--no-auto-push` | off | Disable auto-push (just push once) |
| `--max-fix-iterations <n>` | unlimited | Max fix attempts per push cycle |
| `--max-push-iterations <n>` | unlimited | Max push/re-review cycles |
| `--max-stale-cycles <n>` | 1 | Bail out after N complete tool/model cycles with zero progress |
| `--poll-interval <sec>` | 120 | Seconds to wait for re-review |
| `--max-context <chars>` | 400000 | Max chars per LLM batch (~100k tokens) |
| `--reverify` | off | Re-check all cached "fixed" issues |
| `--dry-run` | off | Show issues without fixing |
| `--no-commit` | off | Don't commit (for testing) |
| `--no-push` | off | Commit but don't push |
| `--no-bell` | off | Disable terminal bell on completion |
| `--keep-workdir` | on | Keep work directory after completion |
| `--no-batch` | off | Disable batched LLM calls |
| `--verbose` | on | Extra debug output on the console. **`prompts.log`** (in CWD or `PRR_LOG_DIR`) is **not** controlled by this flag: it records full prompt/response text when the **in-process** LLM runs (`LLMClient` in the main process). It may stay **empty** if the run never calls that path (e.g. exits at merge conflicts first) or fixers run only in a **subprocess** (see AGENTS.md). Use **`PRR_DEBUG_PROMPTS=1`** for per-prompt files under `~/.prr/debug/`. |
| `--reply-to-threads` | off | Post a short reply on each review thread when PRR fixes or dismisses an issue. Use `PRR_REPLY_TO_THREADS=true` to enable via env. **WHY:** Gives reviewers visible feedback in the PR; opt-in so default runs stay unchanged. |
| `--no-reply-to-threads` | (default) | Do not post replies on review threads. |
| `--resolve-threads` | on (when replies on) | When replying, also resolve the review thread (collapse with checkmark). **Default:** enabled whenever **`--reply-to-threads`** / **`PRR_REPLY_TO_THREADS`** is on. **WHY:** Avoids “fixed in SHA” replies with threads still open on GitHub. |
| `--no-resolve-threads` | off | Leave review threads open after replying (opt out of default resolve). |
| `--thread-working-reactions` | **on** | Post 👀 on each **inline** PR review comment while PRR is working that thread (REST; throttled). **WHY:** Visible “working on it” signal like review bots. |
| `--no-thread-working-reactions` | off | Disable 👀 reactions (saves GitHub REST calls when rate-limit sensitive). |

Defaults marked **on** (e.g. `--auto-push`, `--keep-workdir`) are true by default; use `--no-auto-push` or `--no-keep-workdir` to disable them.

**Note on `--no-*` options**: Commander.js handles these specially. `--no-commit` sets an internal flag to `false`, not a separate `noCommit` option. This is why you use `--no-commit` to disable committing (the default is to commit).

## GitHub Actions (run when requested)

You can run PRR from GitHub Actions **only when requested**: manually from the Actions tab or by adding the **run-prr** label on the PR.

### In this repo (PRR itself)

- **From the PR:** Add the **run-prr** label to run on that PR (no need to open the Actions tab). Create the label in the repo if it doesn’t exist yet (e.g. when adding the label, choose “Create new label” and name it `run-prr`).
- **From Actions:** **Actions → Run PRR (client) → Run workflow**, then enter the PR number.

The workflow runs PRR with `--no-wait-bot` (one push cycle, then exit). Add the label again or re-run manually for another cycle.

**PRR as a reviewer in the GitHub UI:** After each run, PRR submits a **formal Pull Request Review** (the card that appears in the PR's "Reviews" section), so PRR shows up like CodeRabbit or a human reviewer instead of only posting comments. You can also **request PRR as a reviewer**: add a bot user (or GitHub App) as a collaborator, set the workflow env `PRR_REVIEWER_LOGIN` to that bot's login (e.g. `prr-bot` or `my-app[bot]`), then when someone requests that reviewer on the PR, the workflow runs.

### In any other repo

1. **Add a client workflow** (e.g. `.github/workflows/run-prr-client.yml`) that calls the server workflow:

```yaml
name: Run PRR
on:
  workflow_dispatch:
    inputs:
      pr_number:
        description: 'PR number to run PRR on'
        required: true
        type: number
  pull_request:
    types: [labeled]

concurrency:
  group: prr-${{ github.event.pull_request.number || github.run_id }}
  cancel-in-progress: false

jobs:
  prr:
    if: github.event_name == 'workflow_dispatch' || github.event.label.name == 'run-prr'
    uses: OWNER/prr/.github/workflows/run-prr-server.yml@babylon
    with:
      pr_number: ${{ github.event_name == 'workflow_dispatch' && inputs.pr_number || github.event.pull_request.number }}
      prr_repo: 'OWNER/prr'
      prr_ref: 'babylon'
    secrets:
      PRR_GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
      ELIZACLOUD_API_KEY: ${{ secrets.ELIZACLOUD_API_KEY }}
      # or ANTHROPIC_API_KEY / OPENAI_API_KEY
```

Replace `OWNER` with the GitHub org/user that hosts the PRR repo (e.g. `elizaOS`), and use the branch you want (`@main` or `@v1`). **Important:** When using a branch in `uses:` (e.g. `@babylon`), pass the same value as `prr_ref` (e.g. `prr_ref: 'babylon'`) so the job checks out that branch; otherwise the default branch is used and the run may fail.

2. **Configure secrets** in that repo:

- **Token**: Pass `PRR_GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}` (as above) to use the workflow's built-in token — no extra secret. Use a PAT only if you need cross-repo access or higher rate limits.
- **One LLM key**: Add a repository secret for at least one of:
  - `ELIZACLOUD_API_KEY`
  - `ANTHROPIC_API_KEY`
  - `OPENAI_API_KEY`

3. **Run it**: Add the **run-prr** label on the PR, or Actions → Run PRR → Run workflow → enter the PR number.

The workflow checks out the PRR repo, builds it, and runs PRR on the given PR. It uses `--no-wait-bot` so the job exits after one push cycle (no waiting for bot re-review); push again or re-run for another cycle.

**Why pass the caller's token?** The job runs in the repo that triggered the workflow. Passing `PRR_GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}` uses that repo's default token, so you don't create a separate PAT. PRR uses it to read the PR, post comments, and push fixes. Use a PAT only when you need cross-repo access or higher API rate limits. (GitHub doesn't allow a secret named `GITHUB_TOKEN` in reusable workflows, so we use `PRR_GITHUB_TOKEN` and map it to `GITHUB_TOKEN` inside the job.)

## How It Works

### The Fix Loop

```text
┌─────────────────────────────────────────────────────────────┐
│  1. FETCH     → Get review comments from GitHub             │
│  2. ANALYZE   → LLM checks: "Is this issue still present?"  │
│  3. FIX       → Run fixer tool (Cursor, Claude Code, etc.)  │
│  4. VERIFY    → LLM checks: "Does this diff fix the issue?" │
│  5. LEARN     → Record what worked/failed for next attempt  │
│  6. REPEAT    → Until all issues resolved or max iterations │
│  7. AUDIT     → Final adversarial check before commit       │
│  8. COMMIT    → Squash into one clean commit                │
└─────────────────────────────────────────────────────────────┘
```

### Escalation Strategy

When fixes fail, prr escalates through multiple strategies:

```text
┌─────────────────────────────────────────────────────────────┐
│  BATCH MODE           → Try all issues at once              │
│      ↓ fail                                                 │
│  SINGLE-ISSUE MODE    → Focus on 1-3 random issues          │
│      ↓ fail                                                 │
│  ROTATE MODEL         → Try different model family          │
│      ↓ fail                                                 │
│  ROTATE TOOL          → Switch to next fixer tool           │
│      ↓ fail                                                 │
│  DIRECT LLM API       → Last resort, direct API call        │
│      ↓ fail                                                 │
│  BAIL OUT             → Commit partial progress, exit       │
└─────────────────────────────────────────────────────────────┘
```

*Why single-issue mode?* Batch prompts with 10+ issues can overwhelm LLMs. Single-issue = smaller context = better focus. Issues are **randomized** so hard issues don't block easy ones.

### Why Each Step Matters

1. **Fetch Comments**: Gets all review comments via GitHub GraphQL API. Works with humans, bots (CodeRabbit, Copilot, Claude), or any reviewer.
   - *Why parse ALL bot comments*: Bots may post multiple comments across re-reviews. Only reading the latest missed issues from earlier reviews. We parse every comment, filter noise (short messages, trigger commands), and recover path-less items with actionable language.
   - *Why noise filter*: When reading all comments, test messages and trigger commands would pollute the issue list. The filter runs before parsing so junk never enters the pipeline.
   - *Why include path-less items*: Some bot comments describe real issues without citing a file. Including them with a synthetic `(PR comment)` path lets downstream solvability checks decide whether they're actionable — at zero LLM cost if not.

2. **Analyze Issues**: For each comment, asks the LLM: "Is this issue still present in the code?" 
   - *Why*: Review comments may already be addressed, or partially addressed. We don't want to re-fix solved problems.
   - Uses strict prompts that require citing specific code evidence.

3. **Generate Prompt**: Builds a fix prompt including:
   - All unresolved issues with code context
   - "Lessons learned" from previous failed attempts (analyzed by LLM)
   - *Why lessons*: Prevents flip-flopping. If attempt #1 tried X and it was rejected, attempt #2 knows not to try X again.
   - *Why LLM-analyzed*: Generic "tool failed" messages aren't helpful. LLM analyzes the diff and rejection to generate actionable guidance.

4. **Run Fixer**: Executes the AI coding tool in the cloned repo.
   - **Model rotation**: Interleaves model families - tries Claude, then GPT, then Gemini before exhausting any single family
   - **Tool rotation**: Cursor → Claude Code → Aider → Direct LLM API when models exhausted
   - *Why interleave families*: Same-family models often fail the same way. Switching families gives fresh perspective.
   - *Why rotation*: Different models have different strengths. If one gets stuck, another might succeed.

5. **Verify Fixes**: For each changed file, asks the LLM: "Does this diff address the concern?"
   - *Why verify*: Fixer tools can make changes that don't actually fix the issue. Catches false positives early.
   - *Why "Code before fix" in verifier prompt*: The verifier now sees a "Code before fix" snippet (from the diff) alongside "Current Code (AFTER)" so it can compare before vs after and determine whether the issue was actually fixed instead of pattern-matching on current code alone; reduces false rejections when the fix was correct.

6. **Check for New Comments**: Before declaring "done", checks if any NEW review comments were added during the fix cycle.
   - *Why*: Bot reviewers or humans might add new issues while you're fixing others. Ensures nothing slips through.

7. **Final Audit**: Re-verifies ALL issues with a stricter adversarial prompt.
   - *Why clear cache first*: Verification cache can have stale entries from previous runs. The audit clears it.
   - *Why adversarial*: Regular verification asks "is this fixed?" (LLMs tend toward yes). Adversarial asks "find what's NOT fixed" (catches more issues).
   - *Why dynamic batching*: Large PRs might have 50+ issues. Groups by character count (~400k default) to stay within context limits.

8. **Commit**: Generates a clean commit message via LLM describing the actual changes.
   - *Why LLM-generated*: Commit messages are permanent history. They should describe WHAT changed, not the review process.
   - *Why forbidden phrases*: LLMs default to "address review comments" - we explicitly forbid this and fall back to file-specific messages.

9. **Push** (if `--auto-push`): Pushes changes with automatic retry on rejection.
   - *Why auto-inject token*: The remote URL might not have the GitHub token (old workdir, manual clone). We inject it automatically before pushing.
   - *Why fetch+rebase on rejection*: If someone else pushed while prr was working (common with CodeRabbit), we rebase our changes on top instead of failing.
   - *Why 30s timeout*: Push should be fast. If it takes longer, something's wrong (network, auth prompt). 60s was too generous.

### Auto-Conflict Resolution

**The Problem**: Merge conflicts block the fix loop. Previously, prr would bail out with "resolve manually" - frustrating when the same LLM tools that fix review comments can also resolve merge conflicts.

**Solution**: Automatic conflict resolution using a two-stage approach:

```text
┌─────────────────────────────────────────────────────────────┐
│  Stage 1: Lock Files (bun.lock, package-lock.json, etc.)    │
│    └─ Delete and regenerate via package manager             │
│    └─ WHY: LLMs can't merge lock files correctly            │
│                                                              │
│  Stage 2: Code Files (LLM-powered)                          │
│    └─ Attempt 1: Use fixer tool (Cursor, Aider, etc.)       │
│    └─ Attempt 2: Direct LLM API fallback                    │
│    └─ Check for conflict markers after each attempt         │
└─────────────────────────────────────────────────────────────┘
```

**Conflict scenarios handled:**
- **Remote sync conflicts**: Previous interrupted merge/rebase left conflict markers
- **Pull conflicts**: Branch diverged while prr was working
- **Stash conflicts**: Interrupted run had uncommitted changes
- **Base branch merge**: PR conflicts with target branch (main/master). PRR fetches the base branch with an explicit refspec so the merge sees the latest base tip (see Git Integration: "Base branch merge (explicit refspec)"); if the merge has conflicts, PRR resolves them with the LLM and pushes the merge commit before the fix loop.

**Why two attempts for code files?**
- Fixer tools are good at agentic changes but sometimes miss conflict markers
- Direct LLM API gives precise control for targeted resolution
- Second attempt catches what first attempt missed

**Why check both git status AND file contents?**
- Git might mark a file as resolved (not in `status.conflicted`)
- But file might still contain `<<<<<<<` markers if tool staged prematurely
- Double-check catches false positives

**Fallback and parse retries**
- If the main strategy (chunked or single-shot) fails for a file, PRR tries a **top+tails fallback**: chunk the entire file to build a short "story", then for each conflict send only the **top** (context + start of conflict) and **tails** (last lines of OURS and THEIRS) plus base top/tail; the model produces a full resolution from that. *Why*: We don't process the whole file this way unless we need to; when the main path has already failed, this gives the model a different view (how each side ends) and often succeeds.
- For TS/JS we **validate** resolved content (parse) before write/stage. If validation fails (e.g. `'*/' expected`), we **retry** resolution up to twice with the parse error (and location) in the prompt so the model can fix syntax. *Why*: Many parse failures are trivial (unclosed comment, missing comma); a few retries with the exact error avoid giving up on fixable output.
- See [tools/prr/CONFLICT-RESOLUTION.md](tools/prr/CONFLICT-RESOLUTION.md) for flow, constants, and the top+tails design.

### Bail-Out Mechanism

**The Problem**: AI agents can get into stalemates. The fixer says "done", the verifier says "not fixed", and this loops forever wasting time and money.

**Solution**: Track "no-progress cycles" and bail out gracefully:

```text
┌─────────────────────────────────────────────────────────────┐
│  Cycle = All tools tried × All models on each tool           │
│                                                              │
│  If a full cycle completes with zero verified fixes:         │
│    → Increment noProgressCycles counter                      │
│    → If noProgressCycles >= maxStaleCycles: BAIL OUT         │
│                                                              │
│  Bail-out sequence:                                          │
│    1. Try direct LLM API one last time                       │
│    2. Record what was tried and what remains                 │
│    3. Commit/push whatever WAS successfully fixed            │
│    4. Print clear summary for human follow-up                │
│    5. Exit cleanly (don't loop all night)                    │
└─────────────────────────────────────────────────────────────┘
```

**Why bail out?**
- Agents disagree: Fixer says "already fixed", verifier disagrees
- Issues genuinely beyond automation (conflicting requirements, unclear spec)
- Prevents infinite loops and wasted API costs
- Lets humans step in when automation is stuck

**Why track cycles, not individual attempts?**
- One "cycle" = all tools × all models tried
- Single failures are normal (model might just need a different approach)
- Full cycle failures indicate genuine stalemate
- More robust than counting consecutive failures

**Why default to 1 cycle?**
- Conservative default: step in early to debug
- Increase to 2-3 once you trust the system
- Use `--max-stale-cycles 0` to disable (unlimited retries)

**Bail-out output**:
```text
════════════════════════════════════════════════════════════════
  BAIL-OUT: Stalemate Detected
════════════════════════════════════════════════════════════════

  Reason: 1 complete cycle(s) with zero verified fixes
  Max allowed: 1 (--max-stale-cycles)

  Progress Summary:
    ✓ Fixed: 3 issues
    ✗ Remaining: 2 issues
    📚 Lessons learned: 7

  Remaining Issues (need human attention):
    • src/foo.ts:42
      "Consider using async/await instead of..."
════════════════════════════════════════════════════════════════
```

## Work Directory

- **What it is:** The **clone** of the **repository under review** (PR branch checkout), where PRR runs git and fixers. **Not** the prr tool’s own source tree and **not** required to equal `process.cwd()`.
- Location: `~/.prr/work/<hash>`
- Hash is based on `owner/repo#number` - same PR reuses same directory
- Cleaned up by default on success
- Use `--keep-workdir` to preserve for debugging

## State File

State is persisted in `<clone-workdir>/.pr-resolver-state.json` (the PR checkout path above):

```json
{
  "pr": "owner/repo#123",
  "branch": "feature-branch",
  "iterations": [...],
  "lessonsLearned": [...],
  "verifiedComments": [
    {
      "commentId": "comment_id_1",
      "verifiedAt": "2026-01-23T10:30:00Z",
      "verifiedAtIteration": 5
    }
  ],
  "currentRunnerIndex": 0,
  "modelIndices": { "cursor": 2, "llm-api": 0 },
  "noProgressCycles": 0,
  "bailOutRecord": null
}
```

**Why these fields:**
- `verifiedComments`: Tracks WHEN each verification happened (not just what). Enables verification expiry.
- `currentRunnerIndex`: Resume from the same tool after interruption. Prevents restarting rotation from scratch.
- `modelIndices`: Per-tool model position. If Cursor was on model #2, resume there.
- `noProgressCycles`: How many complete tool/model cycles completed with zero progress. Persists across restarts.
- `bailOutRecord`: Documents WHY automation stopped, what remains, for human follow-up.

**Why not just store tool/model names?** Indices are resilient to model list changes. If we add new models, existing indices still work.

## Team Lessons Sharing

prr learns from each fix attempt and stores "lessons learned" to avoid repeating mistakes.

### Two-Tier Storage

| Location | What | Who Controls |
|----------|------|--------------|
| `.prr/lessons.md` | **Full history** - all lessons, no limits | prr (completely) |
| `CLAUDE.md` | **Synced summary** - recent lessons only | prr (section only) |
| `CONVENTIONS.md` | **Synced summary** - if Aider detected | prr (section only) |

**Key insight**: `.prr/lessons.md` is our canonical file (we rewrite it freely). Other files like `CLAUDE.md` may have user content, so we only update a delimited section.

### Auto-Sync Targets

prr auto-detects which tools you use and syncs to their config files:

| Target | File | When Synced |
|--------|------|-------------|
| Cursor + Claude Code | `CLAUDE.md` | Always |
| Aider | `CONVENTIONS.md` | If `.aider.conf.yml` or `CONVENTIONS.md` exists |
| Cursor (native) | `.cursor/rules/prr-lessons.mdc` | If `.cursor/rules/` exists |

### Compaction for Synced Files

Synced files get a **compacted** version to prevent bloat:
- **15 global lessons** (most recent)
- **20 files** with the most lessons  
- **5 lessons per file** (most recent)

The full history stays in `.prr/lessons.md`.

### Format Example

`.prr/lessons.md` (full, we control completely):
```markdown
# PRR Lessons Learned

## Global Lessons
- When fixing TypeScript strict null checks, always add explicit null guards
- Avoid changing import styles - match existing patterns
- ... (all lessons, no limit)

## File-Specific Lessons
### src/components/Button.tsx
- Line 45: This component expects nullable props
- ... (all lessons for this file)
```

`CLAUDE.md` (synced section, preserves user content):
```markdown
# Project Configuration

<!-- User's existing content stays here -->

<!-- PRR_LESSONS_START -->
## PRR Lessons Learned

> Auto-synced from `.prr/lessons.md` - edit there for full history.

### Global
- When fixing TypeScript strict null checks, always add explicit null guards
- _(5 more in .prr/lessons.md)_

### By File
**src/components/Button.tsx**
- Line 45: This component expects nullable props
<!-- PRR_LESSONS_END -->
```

### When Lessons Are Committed

Lessons are **committed with your code fixes** - they're not a separate step:

```text
Fix loop runs
    ↓
Lessons added (when fixes rejected, etc.)
    ↓
Export lessons to .prr/lessons.md + CLAUDE.md  ← BEFORE commit
    ↓
Commit (includes code fixes AND lessons)
    ↓
Push
    ↓
Team gets everything in one atomic update
```

**WHY commit together?** Lessons explain the fixes. If you push fixes without lessons, teammates miss context about what was tried and why.

### Why This Approach?

1. **Full history preserved**: `.prr/lessons.md` keeps everything
2. **User content safe**: CLAUDE.md's existing content isn't touched. We never delete repo-owned sync targets: final cleanup only removes files prr created this run (we record which existed at detection and re-detect after clone so we know what was in the repo).
3. **Multi-tool support**: Works with Cursor, Claude Code, Aider
4. **No bloat**: Synced files get only recent/relevant lessons
5. **Team sync**: `git pull` gives everyone the latest
6. **Atomic commits**: Fixes and lessons travel together

## Requirements

**Runtime:**
- Node.js >= 18 (or Bun)

**GitHub Access:**
- PAT with `repo` scope (`GITHUB_TOKEN`), **or** a GitHub App (`GITHUB_APP_CLIENT_ID` / `GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY` or `GITHUB_APP_PRIVATE_KEY_PATH`) **installed** on the target repo (**WHY install:** mint looks up that repo’s installation; 404 means the App is not installed there)

**LLM API Keys** (for verification and some runners):
- `ANTHROPIC_API_KEY` - Required for verification (if using Anthropic), and for `claude-code`, `aider`, `llm-api` runners
- `OPENAI_API_KEY` - Required for verification (if using OpenAI), and for `codex`, `aider`, `llm-api` runners

**Fixer CLI Tools** (depending on `--tool` option; at least one required):
- `--tool cursor`: `cursor-agent` (Cursor login required)
- `--tool opencode`: `opencode` (configure API keys per opencode docs)
- `--tool aider`: `aider` (`ANTHROPIC_API_KEY` or `OPENAI_API_KEY`)
- `--tool claude-code`: `claude` or `claude-code` (`ANTHROPIC_API_KEY`)
- `--tool codex`: `codex` or `openai-codex` (OpenAI Codex access / `OPENAI_API_KEY`)
- `--tool llm-api`: no CLI (direct API; `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`)


| `--tool` value | CLI Binary | Requirements |
|----------------|------------|--------------|
| `cursor` | `cursor-agent` | Cursor account, login via `cursor-agent login` |
| `claude-code` | `claude` or `claude-code` | `ANTHROPIC_API_KEY` |
| `aider` | `aider` | `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` |
| `opencode` | `opencode` | (check opencode docs) |
| `codex` | `codex` or `openai-codex` | `OPENAI_API_KEY` |
| `llm-api` | (none - direct API) | `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` |


### Cursor CLI Setup

If you're new to Cursor's CLI agent, you'll need to install and authenticate first:

```bash
# Detect OS/arch (use to pick the right binary)
uname -s
uname -m

# Install cursor-agent (macOS ARM64)
curl -fsSL https://www.cursor.com/download/stable/agent/darwin/arm64 -o cursor-agent
chmod +x cursor-agent
sudo mv cursor-agent /usr/local/bin/

# Install cursor-agent (macOS Intel)
curl -fsSL https://www.cursor.com/download/stable/agent/darwin/amd64 -o cursor-agent
chmod +x cursor-agent
sudo mv cursor-agent /usr/local/bin/

# Install cursor-agent (Linux x86_64)
curl -fsSL https://www.cursor.com/download/stable/agent/linux/amd64 -o cursor-agent
chmod +x cursor-agent
sudo mv cursor-agent /usr/local/bin/

# Install cursor-agent (Linux ARM64)
curl -fsSL https://www.cursor.com/download/stable/agent/linux/arm64 -o cursor-agent
chmod +x cursor-agent
sudo mv cursor-agent /usr/local/bin/

# Login (required before first use!)
cursor-agent login

# Verify installation and list available models
agent models
# Or: cursor-agent --list-models
```

If you're unsure which platform you're on, check `uname -s` and `uname -m`. For manual downloads, see <https://www.cursor.com/download>.

This opens a browser window to authenticate with your Cursor account. You only need to do this once - your credentials are saved locally.

Without logging in first, you'll see authentication errors when prr tries to run the fixer.

**Dynamic Model Discovery**: prr automatically discovers available models by running `agent models` on startup. No hardcoded model lists to maintain.

Model names change over time — see `docs/MODELS.md` for latest (e.g. Claude 4.6, GPT-5). Use `agent models`, `cursor-agent --list-models`, or `curl https://api.cursor.com/v0/models` for the canonical list. The table below shows **illustrative examples**:

| Model | Notes |
|-------|-------|
| `auto` | Let Cursor pick |
| `claude-sonnet-4-6` | Claude Sonnet 4.6 (see docs/MODELS.md) |
| `claude-sonnet-4-5-20250929` | Claude Sonnet 4.5 (example) |
| `gpt-4o` | OpenAI (example) |
| `o3` | OpenAI reasoning (when available) |

**Model rotation strategy**: prr interleaves model families for better coverage:


```text
Round 1: claude-sonnet-4-5 (Claude) → gpt-4o (GPT) → o3 (OpenAI)
Round 2: next in rotation ...
... then next tool ...
// Review: interleaving models enhances diversity in responses, reducing similar failure patterns.
```


*Why interleave families?* Same-family models often fail the same way. If Claude Sonnet can't fix something, Claude Opus probably can't either. But GPT might succeed.

```bash
# Example: override model (bypasses rotation)
prr https://github.com/owner/repo/pull/123 --model claude-sonnet-4-5-20250929

# Let prr rotate through models automatically (recommended)
prr https://github.com/owner/repo/pull/123
```

## Debugging

### Debug Output Files

When `PRR_DEBUG_PROMPTS=1` is set, prr saves prompts and responses to debug files:

```bash
# Enable debug output
export PRR_DEBUG_PROMPTS=1
prr https://github.com/owner/repo/pull/123

# Operational log — what happened, when, and why
cat ~/.prr/debug/output.log

# Full prompt/response log — what the LLM actually saw
cat ~/.prr/debug/prompts.log

# Standalone debug files (requires PRR_DEBUG_PROMPTS=1)
ls ~/.prr/debug/*/*.txt
# or: find ~/.prr/debug -name '*.txt'
```

Files are saved under `~/.prr/debug/<timestamp>/` with descriptive names.

To view debug files:

```bash
# List all debug files (recursive, since files are in timestamp subdirs)
find ~/.prr/debug -name '*.txt' -type f

# Or use a recursive glob
ls ~/.prr/debug/*/*.txt

# View most recent
ls -lt ~/.prr/debug/*/*.txt | head -5
```

### Common log messages

- **"Overlap IDs (verifiedFixed ∩ dismissed)"** — A comment ID appeared in both verified and dismissed state (e.g. from an older run or state bug). State load now cleans this automatically; you may see "Cleaned N overlap" once. If it recurs, reset state: delete `.pr-resolver-state.json` in the workdir or run with `--reset-state` (see [State File](#state-file)).
- **"Tracked file not found for review path: X"** — The comment's path didn't match a repo file. PRR tries extension variants (e.g. `tsconfig.js` → `tsconfig.json`, or `.d.ts` in `types/`) before dismissing; if still missing, the issue is dismissed as missing-file.
- **"No model configured; defaulting to: …"** — You didn't set `PRR_LLM_MODEL`; PRR chose a default. Set `PRR_LLM_MODEL` to pin a specific model.
- **"Configured model unavailable; using: …"** — Your configured model was skipped (e.g. on the skip list) or not available; PRR fell back. Set `PRR_LLM_MODEL` to another model, or `PRR_ELIZACLOUD_INCLUDE_MODELS` to re-enable a skipped model (see AGENTS.md "Model skip list").

## License

MIT with one condition:

**Hours Saved Clause**: By using this tool, you agree to track the hours saved from not manually addressing PR review comments. Post your hours saved (with optional war stories) in a GitHub issue:

→ [Report Hours Saved](https://github.com/elizaOS/prr/issues/new?title=Hours+Saved&labels=hours-saved&body=Hours+saved:%0A%0AStory+(optional):)

We're building the case that cats sitting on PRs is a valid engineering strategy. 🐱
