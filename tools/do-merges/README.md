# do-merges — execute `.plan-merges.md`

## Why this document

Operator guide for **do-merges**. It is not **merge-exec** (that GitHub-*merges* split PRs in **## Merge order**). This tool **comments then closes** duplicate open PRs, pointing at the KEEP survivor.

## Why do-merges exists

**plan-merges** only writes a file. **WHY a second binary:** Exec must be re-runnable, dry-runnable, and skip-if-done without calling the clustering LLM again. **WHY KEEP is a no-op:** The survivor stays open; posting “you are the keeper” on every run would spam. **WHY comment before close:** Same as sniff — a closed PR with no explanation dumps the author. Comment failure **aborts** that close (PR stays open).

**WHY skip cluster if KEEP HEAD ≠ plan `head_sha`:** The survivor moved; closing “dupes” of an old tip may be wrong. Re-run **plan-merges**. **WHY skip already-closed CLOSE targets:** Idempotent re-runs after a partial success. **WHY `--dry-run` prints each action:** A count-only dry run cannot be audited.

## Usage

```bash
plan-merges elizaos/eliza
do-merges --dry-run
do-merges
do-merges path/to/.plan-merges.md
```

Writes happen unless **`--dry-run`**. No `--post` flag (**WHY:** this tool’s job is exec; dry-run is the only off switch).

Marker: `<!-- plan-merges:close -->`.

Logs: `do-merges-output.log`, `do-merges-prompts.log`.
