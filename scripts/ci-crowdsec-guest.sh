#!/usr/bin/env bash
# Runs inside a throwaway container (see ci-crowdsec-install.sh), as root. /root/hpx-crowdsec-install.sh is the plug-in's
# own install script. Install, prove the bouncer blocks a test decision, uninstall, prove the site still answers.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive LC_ALL=C
. /etc/os-release; echo "guest: ${PRETTY_NAME}"
apt-get update -qq >/dev/null
apt-get install -y -qq nginx curl >/dev/null
systemctl enable --now nginx >/dev/null 2>&1
code() { curl -s -o /dev/null -w '%{http_code}' "$@" http://127.0.0.1/ || true; }
[[ "$(code)" == 200 ]] || { echo "nginx does not answer before the install" >&2; exit 1; }

# As the plug-in really runs it: under HyperProx's umask 077, with a 0600 keyring left by an earlier failed run.
install -d -m 0755 /etc/apt/keyrings && install -m 0600 /dev/null /etc/apt/keyrings/crowdsec.gpg
out="$(umask 077; bash /root/hpx-crowdsec-install.sh 2>&1 || true)"
grep -v '^CSX1 password' <<<"$out" | grep '^CSX1 ' || true
grep -qx 'CSX1 ok' <<<"$out" || { echo "install FAILED" >&2; exit 1; }
for f in /etc/apt/keyrings/crowdsec.gpg /etc/apt/sources.list.d/crowdsec.list; do
  [[ "$(stat -c %a "$f")" == 644 ]] || { echo "$f is $(stat -c %a "$f"), not 644: apt (as _apt) cannot read it" >&2; exit 1; }
done
rm -f /root/.hyperprox-lapi.yaml
systemctl is-active --quiet crowdsec || { echo "crowdsec is not running" >&2; exit 1; }

BAD=203.0.113.7   # TEST-NET-3: public, so not on the plug-in's allow-list
[[ "$(code -H "X-Forwarded-For: $BAD")" == 200 ]] || { echo "the test visitor was refused before any decision" >&2; exit 1; }
cscli decisions add --ip "$BAD" --duration 10m --reason hpx-ci >/dev/null
blocked=0
for _ in $(seq 1 30); do [[ "$(code -H "X-Forwarded-For: $BAD")" == 403 ]] && { blocked=1; break; }; sleep 2; done
[[ $blocked == 1 ]] || { echo "the bouncer did not block the test decision" >&2; exit 1; }
[[ "$(code)" == 200 ]] || { echo "the bouncer blocked a visitor with no decision" >&2; exit 1; }
echo "bouncer: 403 for the decided address, 200 for others"

# Uninstall: the packages, then what the install script added outside them.
apt-get purge -y -qq crowdsec-nginx-bouncer crowdsec >/dev/null
rm -f /etc/nginx/conf.d/00-hyperprox-realip.conf /etc/nginx/conf.d/crowdsec_nginx.conf /etc/apt/sources.list.d/crowdsec.list /etc/apt/keyrings/crowdsec.gpg
nft delete table inet crowdsec_lapi >/dev/null 2>&1 || true
sed -i '/nftables-crowdsec-lapi/d' /etc/nftables.conf 2>/dev/null || true
rm -f /etc/nftables-crowdsec-lapi.nft
nginx -t >/dev/null 2>&1 || { echo "nginx -t fails after the uninstall" >&2; nginx -t; exit 1; }
systemctl reload nginx
! dpkg -s crowdsec >/dev/null 2>&1 || { echo "crowdsec is still installed" >&2; exit 1; }
[[ "$(code -H "X-Forwarded-For: $BAD")" == 200 ]] || { echo "the site does not answer 200 after the uninstall" >&2; exit 1; }
echo "uninstall: clean, nginx answers 200"
