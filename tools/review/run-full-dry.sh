#!/usr/bin/env bash
# Full-repo dry run: issue audit, then PR sniff.
# WHY --all: CLI default is --limit 80 (newest-updated first). That is queue width, not "the whole repo".
# WHY issues first: --issues is report-only; sniff then writes .sniff.md / maybe .plan-merges.md.
# WHY copy logs: each review invocation truncates review-output.log / review-prompts.log.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  cat <<'EOF'
Usage: tools/review/run-full-dry.sh <owner/repo> [extra review flags...]

Runs, both --dry-run, never --post:
  1. review --issues --all
  2. review --all --force   (PR sniff)

Env:
  LIMIT   If set to a positive N, pass --limit N instead of --all.
  FORCE   1 (default) rewrite .plan-merges.md; 0 skip --force.
  REVIEW  Command prefix (default: bun run tools/review --).

Logs after a successful pair:
  review-issues-output.log / review-issues-prompts.log
  review-output.log / review-prompts.log   (PR sniff, last writer)
Reports: .issues-audit.md then .sniff.md
EOF
  exit 0
fi

if [[ $# -lt 1 ]]; then
  echo "Usage: tools/review/run-full-dry.sh <owner/repo> [extra review flags...]" >&2
  echo "Example: tools/review/run-full-dry.sh elizaos/eliza" >&2
  exit 2
fi

REPO="$1"
shift
LIMIT="${LIMIT:-0}"
FORCE="${FORCE:-1}"
# shellcheck disable=SC2206
review_cmd=(${REVIEW:-bun run tools/review --})

queue_flag=(--all)
queue_note="--all"
if [[ "$LIMIT" != "0" ]]; then
  queue_flag=(--limit "$LIMIT")
  queue_note="--limit ${LIMIT}"
fi

force_flag=()
force_note=""
if [[ "$FORCE" == "1" ]]; then
  force_flag=(--force)
  force_note=", --force"
fi

echo "==> issue audit (dry-run, ${queue_note})"
"${review_cmd[@]}" "$REPO" --issues --dry-run "${queue_flag[@]}" "$@"
cp -f review-output.log review-issues-output.log
cp -f review-prompts.log review-issues-prompts.log
echo "    saved review-issues-output.log / review-issues-prompts.log"
echo "    report: .issues-audit.md"

echo "==> PR sniff (dry-run, ${queue_note}${force_note})"
"${review_cmd[@]}" "$REPO" --dry-run "${queue_flag[@]}" "${force_flag[@]}" "$@"
echo "    report: .sniff.md"
echo "    (PR sniff overwrote review-output.log / review-prompts.log; issue copies kept)"
echo "==> done"
