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
# A merge request from an unprotected branch does not receive the variable, so it is skipped there and checked
# when the change lands on a protected branch.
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

# Allow-listed paths become git pathspec excludes, for file contents only.
excludes=()
if [ -f .private-names-allow ]; then
  while IFS=$'\t' read -r glob reason; do
    case "$glob" in ''|'#'*) continue ;; esac
    [ -n "${reason:-}" ] || { echo "private-names: .private-names-allow entry '$glob' has no reason."; exit 1; }
    excludes+=(":(exclude,glob)$glob")
  done < .private-names-allow
fi

# Only paths and line numbers are printed, never the matched text. grep exit codes: 0 = found, 1 = none, else an error.

# File contents (tracked files, binary skipped). One git grep, so no batching can hide a hit.
rc=0
git grep -I -i -n -E -f "$work/patterns" -- . "${excludes[@]}" > "$work/hits" 2>/dev/null || rc=$?
case "$rc" in
  0) echo "private-names: private identifiers found in files (path:line):"
     sed 's/^\([^:]*:[0-9]*\):.*/\1/' "$work/hits" | head -50
     echo "($(wc -l < "$work/hits") matching lines in total)"
     fail=1 ;;
  1) ;;
  *) echo "private-names: the file search failed (exit $rc); failing closed."; fail=1 ;;
esac

# File names.
rc=0
git ls-files | grep -i -E -f "$work/patterns" > "$work/pathhits" || rc=$?
case "$rc" in
  0) echo "private-names: private identifiers found in $(wc -l < "$work/pathhits") file name(s). Run this script locally to see which."; fail=1 ;;
  1) ;;
  *) echo "private-names: the file-name search failed (exit $rc); failing closed."; fail=1 ;;
esac

# Commit messages the branch adds: only the short SHA is printed.
. scripts/ci-range.sh
if [ -n "$CI_BASE" ]; then
  git rev-list "$CI_BASE..HEAD" > "$work/shas"
  while read -r sha; do
    rc=0
    git log -1 --format=%B "$sha" | grep -q -i -E -f "$work/patterns" || rc=$?
    case "$rc" in
      0) echo "private-names: private identifier in the message of commit $(git rev-parse --short "$sha")"; fail=1 ;;
      1) ;;
      *) echo "private-names: the commit-message search failed (exit $rc); failing closed."; fail=1 ;;
    esac
  done < "$work/shas"
else
  echo "private-names: no earlier commit to compare against; commit-message check skipped"
fi

if [ "$fail" = 0 ]; then echo "private-names: clean"; fi
exit "$fail"
