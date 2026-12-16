# merge-plan — Merge-order planner

## Why this document

Operator guide for **merge-plan**. Shared flags live in **`tools/pr-plan/`**; split details stay in **[../split-plan/README.md](../split-plan/README.md)**.

Default output is **`.merge-plan.md`**. It does **not** write `.split-plan.md` (that file is for split-plan / split-exec). Passing `-o .split-plan.md` is the only way to overwrite a split plan.

## Why a separate file

- Mixing merge-order refreshes into `.split-plan.md` would clobber or confuse the decomposition split-exec still needs.
- Same flags as split-plan; different default path so the two artifacts cannot be mistaken for each other.

If `.split-plan.md` exists, merge-plan **reads** it for split titles/branches, then **writes** `.merge-plan.md`. If only `.merge-plan.md` exists, it refreshes that file. If neither exists, it generates a Route-to plan from open PRs into `.merge-plan.md`.

## Usage (same flags as split-plan)

```bash
merge-plan https://github.com/owner/repo/pull/123
# → .merge-plan.md

merge-plan owner/repo#456 -o my-merge.md
merge-exec                    # prefers .merge-plan.md, else .split-plan.md
```

## Options

| Option | Default | Description |
|--------|---------|-------------|
| `-o, --output <file>` | `.merge-plan.md` | Write here. Not `.split-plan.md`. |
| `-v, --verbose` | off | Same as split-plan. |
| `--max-patch-chars <n>` | 120000 | Flag parity with split-plan (merge-plan does not send patches). |
| `--pill` | off | Same as split-plan. |

**Model:** `SPLIT_PLAN_LLM_MODEL` (then cheap default / `PRR_LLM_MODEL`).
