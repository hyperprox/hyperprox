#!/usr/bin/env bash
# Proves the private-names job catches a hit that sorts first among thousands of clean files, a hit in a commit
# message, and a hit in a file name, never prints the matched text, and passes on a clean tree.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
export PRIVATE_NAME_PATTERNS="$(printf '%s\n' 'zq-secret-[0-9]+' 'bad-file-name' | base64 -w0)"
export CI_DEFAULT_BRANCH=main
unset CI_COMMIT_BRANCH CI_COMMIT_BEFORE_SHA # the job runs this inside a real push to main; the test builds its own repository
fails=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1 (wanted exit $2, got $3)"; fails=$((fails+1)); fi; }

cd "$t" && git init -q -b main . && git config user.email t@t && git config user.name t
mkdir scripts && cp "$here/ci-private-names.sh" "$here/ci-range.sh" scripts/
mkdir d && for i in $(seq 1 6000); do echo "nothing to see $i" > "d/clean-file-with-a-longish-name-$i.txt"; done
git add -A && git commit -qm base && git update-ref refs/remotes/origin/main HEAD

bash scripts/ci-private-names.sh >out 2>&1; check "clean tree passes" 0 $?

echo "first zq-secret-42 line" > 0-first.txt; git add -A; git commit -qm "add file"
bash scripts/ci-private-names.sh >out 2>&1; check "hit in the first file among 6000 fails" 1 $?
grep -q '0-first.txt:1' out && ! grep -q 'zq-secret' out; check "prints path:line only" 0 $?
git rm -qf 0-first.txt; git commit -qm "drop it"

git commit -q --allow-empty -m "mentions zq-secret-7 here"
bash scripts/ci-private-names.sh >out 2>&1; check "hit in a commit message fails" 1 $?
! grep -q 'zq-secret' out; check "message text not printed" 0 $?
git reset -q --hard HEAD~1

touch d/bad-file-name.txt; git add -A; git commit -qm "name"
bash scripts/ci-private-names.sh >out 2>&1; check "hit in a file name fails" 1 $?
exit "$fails"
