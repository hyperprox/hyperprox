# Sourced by the security-check scripts. Sets CI_BASE to the commit that the branch under test grew from,
# or to the empty string when there is nothing to compare (a push to main that has no earlier commit to name).
# On a branch or merge request that is the merge-base with main; on main it is the commit before the push.
default_branch="${CI_DEFAULT_BRANCH:-main}"
CI_BASE=""
if git rev-parse --verify -q "origin/$default_branch" >/dev/null 2>&1 || git fetch -q origin "+refs/heads/$default_branch:refs/remotes/origin/$default_branch" 2>/dev/null; then
  if [ "${CI_COMMIT_BRANCH:-}" = "$default_branch" ]; then
    before="${CI_COMMIT_BEFORE_SHA:-}"
    if [ -n "$before" ] && [ "$before" != "0000000000000000000000000000000000000000" ] && git cat-file -e "$before^{commit}" 2>/dev/null; then
      CI_BASE="$before"
    fi
  else
    CI_BASE="$(git merge-base HEAD "origin/$default_branch" 2>/dev/null || true)"
  fi
fi
export CI_BASE
