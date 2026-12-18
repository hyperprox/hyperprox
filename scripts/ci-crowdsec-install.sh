#!/usr/bin/env bash
# Nightly real-container test of the CrowdSec plug-in's "Protect a website" install, run by the `crowdsec-install` job.
# For Debian 12 and Debian 13 in turn: a throwaway container (made, watched and always destroyed by ci-fresh-install.sh),
# nginx, then the exact script the plug-in runs (installScript), then scripts/ci-crowdsec-guest.sh inside it: CrowdSec is
# running, a test decision makes the bouncer answer 403 for that address only, and an uninstall leaves nginx answering 200.
#
# Needs the fresh-install variables (see ci-fresh-install.sh) plus PVE_TEMPLATE_DEBIAN12 and PVE_TEMPLATE_DEBIAN13.
# Its containers are named hpx-ci-crowdsec and use PVE_VMID_BASE+1 and +2, so they never meet the fresh-install one.
#   ci-crowdsec-install.sh            run both
#   ci-crowdsec-install.sh cleanup    the job's after_script: destroy whatever this job made (timeout, cancel)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
NAME=hpx-ci-crowdsec

# Called back by ci-fresh-install.sh as FRESH_INSTALL_CHECK: <ip> <ssh key>.
if [[ "${1:-}" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
  SSH=(ssh -i "$2" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 -o LogLevel=ERROR "root@$1")
  "${SSH[@]}" 'cat > /root/hpx-crowdsec-install.sh' <"${CROWDSEC_INSTALL_SH:?}"
  "${SSH[@]}" 'bash -s' <"$here/ci-crowdsec-guest.sh"
  exit
fi

if [[ "${1:-}" == cleanup ]]; then
  for n in 1 2; do CI_CT_NAME=$NAME CI_VMID_OFFSET=$n FRESH_INSTALL_STATE=".crowdsec-state-$n" bash "$here/ci-fresh-install.sh" cleanup || true; done
  exit 0
fi

: "${PVE_TEMPLATE_DEBIAN12:?}" "${PVE_TEMPLATE_DEBIAN13:?}"
CROWDSEC_INSTALL_SH="$(mktemp)"; export CROWDSEC_INSTALL_SH
trap 'rm -f "$CROWDSEC_INSTALL_SH"' EXIT
# nginx trusts 127.0.0.1 for the visitor's address, so the guest test can pose as a public visitor with X-Forwarded-For.
(cd "$here/../apps/api" && pnpm exec tsx ../../scripts/ci-crowdsec-print.ts 127.0.0.1 192.0.2.51) >"$CROWDSEC_INSTALL_SH"
bash -n "$CROWDSEC_INSTALL_SH"

n=0
for t in "$PVE_TEMPLATE_DEBIAN12" "$PVE_TEMPLATE_DEBIAN13"; do
  n=$((n + 1))
  echo "=== CrowdSec install on ${t##*/}"
  PVE_TEMPLATE="$t" CI_CT_NAME=$NAME CI_VMID_OFFSET=$n FRESH_INSTALL_STATE=".crowdsec-state-$n" \
    FRESH_INSTALL_CHECK="$here/ci-crowdsec-install.sh" bash "$here/ci-fresh-install.sh"
done
echo "CrowdSec install OK on Debian 12 and 13"
