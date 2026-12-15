#!/usr/bin/env bash
# Fails if a tracked file, or a commit message this branch adds to main, matches one of the private identifiers
# that must never appear in this public repository.
#
# The patterns are NOT in the repo. They come from the masked, protected CI/CD variable PRIVATE_NAME_PATTERNS:
# case-insensitive extended regular expressions, one per line, the whole list base64-encoded onto one line
# (GitLab will not mask a value with backslashes or newlines). To make or change it:
#     printf '%s\n' 'first-pattern' 'second-pattern' | base64 -w0
# Without the variable the job fails on protected branches and tags (closed), and skips elsewhere
# (forks and merge requests from unprotected branches never receive a protected variable).
#
# .private-names-allow lists hits that are legitimately generic, one per line: <path-glob> <TAB> <reason>.
# A path listed there is skipped for file contents only; its reason is required.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -z "${PRIVATE_NAME_PATTERNS:-}" ]; then
  if [ "${CI_COMMIT_REF_PROTECTED:-false}" = "true" ]; then
    echo "private-names: PRIVATE_NAME_PATTERNS is not set on a protected ref. Failing closed."
    echo "Set it under Settings > CI/CD > Variables (masked, protected); see scripts/ci-private-names.sh."
    exit 1
  fi
  echo "private-names: PRIVATE_NAME_PATTERNS is not available to this pipeline (a fork, or a merge request from an unprotected branch). Skipped."
  exit 0
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
printf '%s' "$PRIVATE_NAME_PATTERNS" | base64 -d | sed '/^[[:space:]]*$/d' > "$work/patterns" 2>/dev/null || true
if [ ! -s "$work/patterns" ]; then
  echo "private-names: PRIVATE_NAME_PATTERNS did not decode to any patterns (expected base64 of one pattern per line)."
  exit 1
fi
# A pattern that grep cannot compile would silently match nothing, so prove each one compiles.
while IFS= read -r p; do
  rc=0; printf '' | grep -E -- "$p" >/dev/null 2>&1 || rc=$?
  [ "$rc" -le 1 ] || { echo "private-names: one of the patterns is not a valid regular expression (line $(grep -nxF -- "$p" "$work/patterns" | head -1 | cut -d: -f1))."; exit 1; }
done < "$work/patterns"

fail=0

# Files: everything tracked, binary files skipped. Allow-listed paths are removed from the list.
git ls-files -z > "$work/files0"
if [ -f .private-names-allow ]; then
  while IFS=$'\t' read -r glob reason; do
    case "$glob" in ''|'#'*) continue ;; esac
    [ -n "${reason:-}" ] || { echo "private-names: .private-names-allow entry '$glob' has no reason."; exit 1; }
    printf '%s\n' "$glob" >> "$work/allow"
  done < .private-names-allow
fi
: > "$work/files"
while IFS= read -r -d '' f; do
  [ -f "$f" ] || continue
  skip=0
  if [ -s "$work/allow" ]; then
    while IFS= read -r g; do
      # shellcheck disable=SC2254
      case "$f" in $g) skip=1; break ;; esac
    done < "$work/allow"
  fi
  [ "$skip" = 1 ] || printf '%s\0' "$f" >> "$work/files"
done < "$work/files0"

if [ -s "$work/files" ]; then
  if xargs -0 grep -I -i -n -E -f "$work/patterns" -- < "$work/files" > "$work/hits" 2>/dev/null; then
    echo "private-names: private identifiers found in files (path:line, first 120 characters):"
    cut -c1-120 "$work/hits" | head -50
    echo "($(wc -l < "$work/hits") matching lines in total)"
    fail=1
  fi
fi

# Path names themselves.
if git ls-files | grep -i -E -f "$work/patterns" > "$work/pathhits"; then
  echo "private-names: private identifiers found in file names:"
  head -20 "$work/pathhits"
  fail=1
fi

# Commit messages the branch adds.
. scripts/ci-range.sh
if [ -n "$CI_BASE" ]; then
  git log --format='commit %h%n%B' "$CI_BASE..HEAD" > "$work/msgs"
  if grep -i -n -E -f "$work/patterns" "$work/msgs" > "$work/msghits"; then
    echo "private-names: private identifiers found in commit messages (message-log line, first 120 characters):"
    cut -c1-120 "$work/msghits" | head -20
    fail=1
  fi
else
  echo "private-names: no earlier commit to compare against; commit-message check skipped"
fi

if [ "$fail" = 0 ]; then echo "private-names: clean"; fi
exit "$fail"
