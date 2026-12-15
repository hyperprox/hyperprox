#!/usr/bin/env bash
# Static analysis: semgrep with pinned rule packs over apps/ and scripts/. Fails on ERROR findings.
# Inline suppressions use `nosemgrep: rule-id` plus the reason on the same comment; no blanket excludes.
set -euo pipefail
cd "$(dirname "$0")/.."

SEMGREP_VERSION="1.189.0"
TOOLS="${CI_TOOLS_DIR:-$PWD/.ci-tools}"
VENV="$TOOLS/semgrep-$SEMGREP_VERSION"
PIP_VERSION="26.3.1"
PIP_SHA256="5a08f47025d7d2502ca1434017098ba9ad26ab253cbfde8065aa4accc0d22afb"
PIP_URL="https://files.pythonhosted.org/packages/81/58/267b69da183283de67d6f1567dca30b7725f556a5a96451a096e426097e4/pip-$PIP_VERSION-py3-none-any.whl"

if [ ! -x "$VENV/bin/semgrep" ]; then
  rm -rf "$VENV"
  # The runners have python3 but no ensurepip, so make the venv without pip and bootstrap it from the pinned pip wheel.
  python3 -m venv --without-pip "$VENV"
  whl="$VENV/pip-$PIP_VERSION-py3-none-any.whl"
  curl -fsSL --retry 3 -o "$whl" "$PIP_URL"
  echo "$PIP_SHA256  $whl" | sha256sum -c - >/dev/null || { echo "pip download failed its checksum"; rm -rf "$VENV"; exit 1; }
  PYTHONPATH="$whl" "$VENV/bin/python" -m pip install --quiet --disable-pip-version-check "$whl" "semgrep==$SEMGREP_VERSION"
fi

# Rules come from the semgrep registry by pack name; no account or login. Packs are pinned by the semgrep
# version above only as far as the registry allows, so a new rule can fail a build: read the finding, then fix it
# or suppress it inline with a reason.
export SEMGREP_SEND_METRICS=off
export SEMGREP_ENABLE_VERSION_CHECK=0
"$VENV/bin/semgrep" scan \
  --config p/typescript --config p/nodejs --config p/secrets \
  --severity ERROR --error --metrics=off --disable-version-check --quiet \
  --exclude node_modules --exclude .next --exclude .next-demo --exclude dist --exclude dist-demo \
  apps scripts
