#!/usr/bin/env bash
# Secret scan: gitleaks over the working tree, then over the commits this branch adds to main.
# Rules and the narrow allow-list for test fixtures live in .gitleaks.toml. Fails on any finding.
set -euo pipefail
cd "$(dirname "$0")/.."

GITLEAKS_VERSION="8.30.1"
GITLEAKS_SHA256="551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb"   # gitleaks_8.30.1_linux_x64.tar.gz
TOOLS="${CI_TOOLS_DIR:-$PWD/.ci-tools}"
BIN="$TOOLS/gitleaks-$GITLEAKS_VERSION/gitleaks"

if [ ! -x "$BIN" ]; then
  mkdir -p "$TOOLS/gitleaks-$GITLEAKS_VERSION"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --retry 3 -o "$tmp/g.tgz" "https://github.com/gitleaks/gitleaks/releases/download/v$GITLEAKS_VERSION/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz"
  echo "$GITLEAKS_SHA256  $tmp/g.tgz" | sha256sum -c - >/dev/null || { echo "gitleaks download failed its checksum"; exit 1; }
  tar -xzf "$tmp/g.tgz" -C "$TOOLS/gitleaks-$GITLEAKS_VERSION" gitleaks
fi

echo "== working tree"
"$BIN" dir . --config .gitleaks.toml --redact --no-banner --exit-code 1

. scripts/ci-range.sh
if [ -n "$CI_BASE" ]; then
  echo "== commits added since ${CI_BASE:0:10}"
  "$BIN" git . --config .gitleaks.toml --redact --no-banner --exit-code 1 --log-opts "$CI_BASE..HEAD"
else
  echo "== no earlier commit to compare against; commit scan skipped"
fi
