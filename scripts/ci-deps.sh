#!/usr/bin/env bash
# Dependency audit: production dependencies only, fails on any high or critical advisory that is not in
# .audit-allowlist.json. Each allow-list entry needs an advisory id, a reason and an expiry date; an
# expired entry stops counting, so the advisory fails the job again and has to be looked at.
set -euo pipefail
cd "$(dirname "$0")/.."

out="$(mktemp)"
trap 'rm -f "$out"' EXIT
# pnpm audit exits non-zero when it finds anything; the verdict below is ours, so only a failed request is an error.
pnpm audit --prod --audit-level=high --json > "$out" || true

node scripts/ci-deps-check.mjs "$out" .audit-allowlist.json
