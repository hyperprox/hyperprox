#!/usr/bin/env bash
# Runs a test command with its own TMPDIR and fails if the run left anything in it.
#   bash scripts/ci-test-tmp.sh <command...>
# Every test makes its temp directories under TMPDIR (os.tmpdir()), so a leftover here is a test that did not
# clean up after itself. The leftovers are named in the failure and removed, so they cannot pile up on the runner.
set -u
base="${TMPDIR:-/tmp}"
dir="$(mktemp -d "$base/hpx-test-run-XXXXXX")"
[ -n "$dir" ] && [ -d "$dir" ] || { echo "could not make a temp directory under $base" >&2; exit 1; }
chmod 755 "$dir"   # some tests run a command as another user (apt's _apt), which has to reach its scratch folders
trap 'rm -rf "$dir"' EXIT
# Where HyperProx keeps what it changes by itself. Without these a run would write to the machine's own places: a marker
# in /run/hyperprox-busy makes a real update wait, and /opt/hyperprox/data has the real state of the updates.
state="$dir/state"; mkdir -p "$state/busy" "$state/data" "$state/seal"
export HYPERPROX_BUSY_DIR="$state/busy" HYPERPROX_DATA_DIR="$state/data" HYPERPROX_SEAL_DIR="$state/seal" UPDATES_INVENTORY_DIR="$state/data"
export HYPERPROX_DEPLOY_LOCK="$state/deploy.lock" HYPERPROX_DEPLOY_FLAG="$state/deploying"
export UPDATES_CHECK_STATE_PATH="$state/data/updates-check.json" UPDATES_REBOOTS_PATH="$state/data/updates-reboots.json"
export UPDATES_AUTO_PATH="$state/data/updates-auto.json" UPDATES_AUTO_LAST_PATH="$state/data/updates-auto-last.json"
export ALERTS_FORWARD_STATE_PATH="$state/data/alerts-forward.json" QNAP_ALERTS_STATE_PATH="$state/data/qnap-alerts.json"
export PLEX_NEW_STATE_PATH="$state/data/plex-new.json" PLEX_IDENTITY_STATE_PATH="$state/data/plex-identity.json"
export HYPERPROX_APP_RECORD_DIR="$state/app-updates" HYPERPROX_UPDATE_BACKUP_DIR="$state/backups" HYPERPROX_DIR="$state/install"
export ENV_FILE_PATH="$state/install/.env" UPDATES_POLICY_PATH="$state/install/config/updates.yaml" CERTS_POLICY_PATH="$state/install/config/certs.yaml"
live="${HPX_LIVE_BUSY_DIR:-/run/hyperprox-busy}"
busy_before="$(ls -A "$live" 2>/dev/null)"
# test-tmp-cleanup.cjs goes in through NODE_OPTIONS so that every node process a test starts removes its own temp folders too.
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMPDIR="$dir" NODE_OPTIONS="${NODE_OPTIONS:-} --require $here/test-tmp-cleanup.cjs" "$@"
code=$?
# tsx keeps its own IPC folder (tsx-<uid>) in TMPDIR, and "state" is made above; they are not a test's.
left="$(ls -A "$dir" | grep -v -e '^tsx-[0-9]*$' -e '^state$')"
if [ -n "$left" ]; then
  echo "TEST LEFT FILES BEHIND in its temp directory:" >&2
  echo "$left" | head -40 >&2
  [ "$code" -eq 0 ] && code=1
fi
leaked="$(comm -13 <(sort <<<"$busy_before") <(ls -A "$live" 2>/dev/null | sort))"
if [ -n "$leaked" ]; then
  echo "NEW IN $live, where only a real HyperProx may write (a marker there makes a real update wait):" >&2
  echo "$leaked" | head -40 >&2
  [ "$code" -eq 0 ] && code=1
fi
exit "$code"
