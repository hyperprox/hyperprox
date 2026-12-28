#!/usr/bin/env bash
# Every release tag must be a commit in main's own history. An install updates by moving forward along main: a release tagged
# anywhere else (a branch, or main before its history was rewritten) can never reach a newer one.
#
#   bash scripts/ci-release-tags.sh [REMOTE]     # default origin; reads the remote's main and tags, changes no branch
set -euo pipefail
remote="${1:-origin}"
# Published before this check, and known: such installs update once by hand (docs/install.md, "Updating from v0.9.0-beta").
KNOWN="v0.9.0-beta:861b46f7"

unshallow=(); [ "$(git rev-parse --is-shallow-repository)" = false ] || unshallow=(--unshallow)
# Into names of its own, so a tag here that differs from the remote's hides nothing.
git fetch --quiet --no-tags --force "${unshallow[@]}" "$remote" '+refs/heads/main:refs/ci-release/main' '+refs/tags/v*:refs/ci-release/tags/v*'
bad=0; n=0; known=0
while read -r ref; do
  [ -n "$ref" ] || continue
  tag="${ref#refs/ci-release/tags/}"; sha="$(git rev-parse "$ref^{commit}")"; n=$((n + 1))
  git merge-base --is-ancestor "$sha" refs/ci-release/main && continue
  if [ "$tag:${sha:0:8}" = "$KNOWN" ]; then echo "known  $tag (${sha:0:8}) is outside main's history"; known=1; continue; fi
  echo "FAIL   $tag (${sha:0:8}) is not in main's history: installs of it could never update. Tag a commit that is on main."; bad=1
done < <(git for-each-ref --format='%(refname)' refs/ci-release/tags)
[ "$bad" -eq 1 ] || echo "ok     $((n - known)) of $n release tags are on main; the rest are known"
exit "$bad"
