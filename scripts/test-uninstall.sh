#!/usr/bin/env bash
# uninstall.sh against a made-up two-node cluster (stand-ins for Proxmox's commands; no node and no container is touched):
# a dry run changes nothing; a real run removes exactly this install's container, tokens, keys, user and node additions; with a
# second HyperProx on the cluster everything they share stays; what is not provably its own is listed and left.
#
#   bash scripts/test-uninstall.sh
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "${tmp}"' EXIT
fail=0
check() { if eval "$2"; then echo "ok    $1"; else echo "FAIL  $1"; fail=1; fi; }
GATE=/usr/local/lib/hyperprox/maint-gate
B="${tmp}/bin"; mkdir -p "$B"
stand_in() { { echo '#!/usr/bin/env bash'; echo "echo \"${1} \$*\" >> \"\$W/calls\""; cat; } > "$B/$1"; chmod +x "$B/$1"; }
stand_in pveversion <<< 'echo pve-manager/9.3.1'
stand_in id <<< 'echo 0'
stand_in ssh <<< 'n="${@: -2:1}"; HPX_SYSROOT="$W/sys-$n" bash -s'     # the other node: its own folder
stand_in systemctl <<< 'exit 0'
stand_in udevadm <<< 'exit 0'
stand_in dpkg-query <<< '[ -e "$HPX_SYSROOT/pkg-${@: -1}" ] && echo "install ok installed"'
stand_in apt-get <<< 'p="${@: -1}"; case "$*" in *-s*) [ ! -e "$HPX_SYSROOT/apt-broken" ] || { echo "E: dpkg was interrupted, you must repair it"; exit 100; }; echo "Purg $p [1]"; [ ! -e "$HPX_SYSROOT/needs-$p" ] || echo "Remv other [1]";; *) rm -f "$HPX_SYSROOT/pkg-$p";; esac'
stand_in pct <<'S'
case "$1" in
  status) if grep -qx "$2" "$W/running"; then echo "status: running"; else echo "status: stopped"; fi;;
  exec) grep -qx "$2" "$W/running" || exit 1; case "$*" in *HPX-ABSENT*) [ -s "$W/ct$2${@: -1}" ] && echo HPX-THERE || echo HPX-ABSENT;; *cat*) [ "$2${@: -1}" != "${FAKE_NOREAD:-}" ] || exit 1; cat "$W/ct$2${@: -1}";; esac;;
  mount) [ ! -e "$W/mounted-$2" ] && ! grep -qx "$2" "$W/running" || exit 1; touch "$W/mounted-$2";;
  unmount) rm "$W/mounted-$2";;
  shutdown) [ -z "${FAKE_STUCK:-}" ] || exit 1; sed -i "/^$2\$/d" "$W/running";;
  destroy) [ ! -e "$W/mounted-$2" ] || exit 1; rm -f "$W"/pve/nodes/*/lxc/"$2".conf;;
esac
S
stand_in chroot <<< 'id="$(basename "$(dirname "$1")")"; [ -e "$W/mounted-$id" ] || exit 1; case "$*" in *HPX-ABSENT*) [ -s "$W/ct$id${@: -1}" ] && echo HPX-THERE || echo HPX-ABSENT;; *) cat "$W/ct$id$3";; esac'
stand_in pvesh <<'S'
case "${FAKE_READ:-}" in "$2 fails") exit 1;; "$2 empty") exit 0;; "$2 odd") echo "{}"; exit 0;; "$2 short") echo "[]"; exit 0;; esac
case "$2" in
  /nodes) echo "[{\"node\":\"pve1\",\"status\":\"online\"},{\"node\":\"pve2\",\"status\":\"${FAKE_PVE2:-online}\"}]";;
  /cluster/status) echo '[{"type":"node","name":"pve1","ip":"192.0.2.11"},{"type":"node","name":"pve2","ip":"192.0.2.12"},{"type":"cluster","quorate":'"${FAKE_QUORATE:-1}"'}]';;
  /access/users) perl -MJSON::PP -e 'my %u; while (<STDIN>) { chomp; my ($u, $n, $c) = split /\t/; push @{ $u{$u} }, { tokenid => $n, comment => $c // "" } } print encode_json([ map { { userid => $_, tokens => $u{$_} } } sort keys %u ])' < "$W/tokens";;
esac
S
stand_in pveum <<'S'
case "$1 $2" in
  "acl list") perl -MJSON::PP -e 'my @a; while (<STDIN>) { chomp; my ($p, $r, $u) = split / /; push @a, { path => $p, roleid => $r, ugid => $u } } print encode_json(\@a)' < "$W/acl";;
  "acl delete") grep -vxF "$3 $7 $5" "$W/acl" > "$W/acl.n"; cat "$W/acl.n" > "$W/acl";;
  "user token") grep -vP "^\Q$4\E\t\Q$5\E\t" "$W/tokens" > "$W/tokens.n"; cat "$W/tokens.n" > "$W/tokens";;
  "user list") grep -q . "$W/sched" && echo '[{"userid":"root@pam"},{"userid":"hyperprox-scheduler@pve"}]' || echo '[{"userid":"root@pam"}]';;
  "user delete") : > "$W/sched";;
esac
S

# A cluster: HyperProx in 100 on pve1 (made by bootstrap.sh), another guest, and what an install leaves on both nodes.
cluster() {
  W="${tmp}/$1"; export W; mkdir -p "$W"/pve/nodes/pve{1,2}/lxc "$W"/{ssh,pw,tmp} "$W/ct100/opt/hyperprox/data/setup"
  ln -s nodes/pve1 "$W/pve/local"
  printf '#HyperProx, installed by bootstrap.sh on 2026-01-02\narch: amd64\nhostname: hyperprox\nnet0: name=eth0,bridge=vmbr0,ip=192.0.2.50/24,type=veth\n[old]\nhostname: before\n' > "$W/pve/nodes/pve1/lxc/100.conf"
  printf '#my HyperProx notes\nhostname: files\nnet0: name=eth0,ip=192.0.2.60/24\n' > "$W/pve/nodes/pve1/lxc/105.conf"
  printf '100\n105\n' > "$W/running"
  printf 'PROXMOX_TOKEN_ID=hyperprox\nHYPERPROX_INSTALL_ID=0a1b2c3d\n' > "$W/ct100/opt/hyperprox/.env"
  echo '{"results":[{"status":"done","label":"Health monitoring","node":"pve1","reason":"x"},{"status":"already","label":"Health monitoring","node":"pve2","reason":"x"},{"status":"done","label":"Power monitoring","node":"pve2","reason":"x"},{"status":"ok","label":"Health answers","node":"pve1","reason":"x"}]}' > "$W/ct100/opt/hyperprox/data/setup/bootstrap.json"
  printf 'root@pam\thyperprox\t\nroot@pam\thyperprox-exporter\tHyperProx metrics exporter [exporter for root@pam!hyperprox]\nroot@pam\tbackup\tmine\nroot@pam\thyperprox-old\tHyperProx on old [install ffffffff]\nhyperprox-scheduler@pve\tmaintenance\tHyperProx scheduled maintenance\n' > "$W/tokens"
  printf '/ Administrator root@pam!hyperprox\n/ PVEAuditor root@pam!hyperprox-exporter\n/ PVEAdmin root@pam!backup\n/ HyperProxScheduler hyperprox-scheduler@pve!maintenance\n' > "$W/acl"
  echo yes > "$W/sched"
  printf 'ssh-ed25519 AAAAone root@pve1\nssh-ed25519 AAAAtwo hyperprox-ct100\nssh-ed25519 AAAAthree hyperprox-ct1001\nrestrict,command="%s",from="192.0.2.50",no-user-rc ssh-ed25519 AAAAfour hyperprox-scheduler\n' "$GATE" > "$W/ssh/authorized_keys"
  echo pw > "$W/pw/hyperprox-100.txt"
  mkdir -p "$W/ct100/etc" "$W/ct105/etc"; echo hyperprox > "$W/ct100/etc/hostname"; echo files > "$W/ct105/etc/hostname"
  local n; for n in pve1 pve2; do
    mkdir -p "$W/sys-$n/usr/local/lib/hyperprox" "$W/sys-$n/etc/hyperprox" "$W/sys-$n/etc/udev/rules.d"
    touch "$W/sys-$n$GATE" "$W/sys-$n/etc/hyperprox/maint-policy" "$W/sys-$n/pkg-prometheus-node-exporter" "$W/sys-$n/etc/udev/rules.d/99-hyperprox-rapl.rules"
  done
  printf 'installed=no\nenabled=no\nactive=no\n' > "$W/sys-pve1/etc/hyperprox/node-exporter-was"
}
on2() { cp "$W/sys-pve1/etc/hyperprox/node-exporter-was" "$W/sys-pve2/etc/hyperprox/"; }   # and pve2 likewise
second() {   # another HyperProx, in 101 on pve2, with an install id of its own
  mkdir -p "$W/ct101/opt/hyperprox"; mkdir -p "$W/ct101/etc"; echo x > "$W/ct101/etc/hostname"; echo HYPERPROX_INSTALL_ID=99999999 > "$W/ct101/opt/hyperprox/.env"; echo 101 >> "$W/running"
  printf '#HyperProx, installed by bootstrap.sh on 2026-02-02\nhostname: hyperprox-2\nnet0: name=eth0,ip=192.0.2.51/24\n' > "$W/pve/nodes/pve2/lxc/101.conf"
}
state() { (cd "$W" && find . -type f ! -name calls ! -path './tmp/*' | sort | xargs cat; find . ! -path './tmp/*' ! -name calls | sort) | cksum; }
run() { PATH="$B:$PATH" TMPDIR="$W/tmp" HPX_SYSROOT="$W/sys-pve1" HPX_PVE_ETC="$W/pve" HPX_SSH_DIR="$W/ssh" HPX_PW_DIR="$W/pw" bash "${here}/uninstall.sh" "$@" 2>&1; }
answer() { printf '%s\n' "$2" > "$1"; echo "$1"; }

cluster dry; before="$(state)"; out="$(run --dry-run)"; rc=$?
check "dry run: succeeds and changes nothing"                 '[[ $rc -eq 0 && "$(state)" == "$before" ]] && ! grep -qE "^pct (destroy|shutdown)|token remove|acl delete|user delete" "$W/calls"'
check "  it names the container, tokens, keys and node files" 'grep -q "container 100" <<< "$out" && grep -q "root@pam!hyperprox-exporter and" <<< "$out" && grep -q "2 SSH key lines" <<< "$out" && grep -q "on pve1: package prometheus-node-exporter" <<< "$out" && grep -q "on pve2: .*99-hyperprox-rapl" <<< "$out"'
check "  monitoring that was there before is not among what goes" '! sed "/^Left as it is/,\$d" <<< "$out" | grep -q "on pve2: package\|on pve1: .*rapl"'
check "  a token nobody can place is listed as left"          'grep -q "hyperprox-old: nothing says" <<< "$out" && ! grep -q "!backup" <<< "$out"'

cluster no; before="$(state)"; out="$(HPX_TTY="$(answer "$tmp/a" no)" run)"; rc=$?
check "asked, and answered with anything but the number: nothing changes" '[[ $rc -ne 0 && "$(state)" == "$before" ]] && grep -q "Nothing was changed" <<< "$out"'

cluster real; out="$(HPX_TTY="$(answer "$tmp/a" 100)" run)"; rc=$?
check "the real run succeeds"                                 '[[ $rc -eq 0 ]] || { echo "$out"; false; }'
check "  its container is gone, the other guest is not"       '[[ ! -e "$W/pve/nodes/pve1/lxc/100.conf" && -e "$W/pve/nodes/pve1/lxc/105.conf" ]] && grep -qx 105 "$W/running"'
check "  its tokens and their permissions are gone, others stay" '[[ "$(cut -f2 "$W/tokens" | tr "\n" " ")" == "backup hyperprox-old " && "$(cat "$W/acl")" == "/ PVEAdmin root@pam!backup" ]]'
check "  its two key lines are gone, the others stay"         '[[ "$(awk "{print \$NF}" "$W/ssh/authorized_keys" | tr "\n" " ")" == "root@pve1 hyperprox-ct1001 " ]]'
check "  the maintenance user, gate and policy are gone on both nodes" '[[ ! -s "$W/sched" && ! -e "$W/sys-pve1$GATE" && ! -e "$W/sys-pve2$GATE" && ! -e "$W/sys-pve2/etc/hyperprox" ]]'
check "  node_exporter goes only where HyperProx added it"    '[[ ! -e "$W/sys-pve1/pkg-prometheus-node-exporter" && -e "$W/sys-pve2/pkg-prometheus-node-exporter" ]]'
check "  and the power rule likewise"                         '[[ -e "$W/sys-pve1/etc/udev/rules.d/99-hyperprox-rapl.rules" && ! -e "$W/sys-pve2/etc/udev/rules.d/99-hyperprox-rapl.rules" ]]'
check "  the password file is gone"                           '[[ ! -e "$W/pw/hyperprox-100.txt" ]]'
check "  the container goes after everything else"            '[[ "$(grep -nE "^pct destroy" "$W/calls" | cut -d: -f1)" -gt "$(grep -nE "^pveum user token" "$W/calls" | tail -1 | cut -d: -f1)" ]]'
out="$(run -y)"; rc=$?
check "run again: nothing to remove, and it says so"          '[[ $rc -ne 0 ]] && grep -q "nothing was removed" <<< "$out"'

cluster two; second; out="$(run -y)"; rc=$?
check "two HyperProx: the number is asked for"                '[[ $rc -ne 0 ]] && grep -q "more than one HyperProx here: containers 100 101" <<< "$out" && [[ -e "$W/pve/nodes/pve1/lxc/100.conf" ]]'
out="$(run -y --vmid 100)"; rc=$?
check "  the other one's token is not called unused"          'grep -q "hyperprox-old: nothing says it is this one" <<< "$out"'
check "  only 100 goes; gate, monitoring and maintenance user stay" '[[ $rc -eq 0 && ! -e "$W/pve/nodes/pve1/lxc/100.conf" && -e "$W/pve/nodes/pve2/lxc/101.conf" && -e "$W/sys-pve1$GATE" && -e "$W/sys-pve1/pkg-prometheus-node-exporter" && -s "$W/sched" ]]'

# Container numbers and addresses are given out again. 100 was HyperProx once; its backup runs on as 101, with its token, metrics
# token and login key still named after 100. The new HyperProx that got the number 100 has its own on record.
freed() {
  cluster "$1"; second; cp "$W/ct100/opt/hyperprox/.env" "$W/ct101/opt/hyperprox/.env"; printf 'PROXMOX_TOKEN_ID=hyperprox-2\nHYPERPROX_INSTALL_ID=\nPOSTGRES_PASSWORD=new\n' > "$W/ct100/opt/hyperprox/.env"
  sed -i 's/^root@pam\thyperprox\t$/root@pam\thyperprox\tHyperProx [container 100]/' "$W/tokens"
  printf 'root@pam\thyperprox-2\tHyperProx [container 100]\nroot@pam\thyperprox-2-exporter\tHyperProx metrics exporter [exporter for root@pam!hyperprox-2]\n' >> "$W/tokens"; echo 'ssh-ed25519 AAAAnew hyperprox-ct100' >> "$W/ssh/authorized_keys"
}
rec() { sed -i "s/{\"results\"/{\"nodeLoginKey\":\"ssh-ed25519 $1 hyperprox-ct100\",\"results\"/" "$W/ct100/opt/hyperprox/data/setup/bootstrap.json"; }
others() { [[ "$(cut -f2 "$W/tokens" | grep -v "^hyperprox-2" | tr '\n' ' ')" == "hyperprox hyperprox-exporter backup hyperprox-old maintenance " ]] && grep -q AAAAtwo "$W/ssh/authorized_keys" && grep -q AAAAfour "$W/ssh/authorized_keys" && [[ -s "$W/sched" && -e "$W/sys-pve1$GATE" ]]; }
freed fr1; rec AAAAnew; out="$(run -y --vmid 100)"; rc=$?
check "a freed number: the new HyperProx takes only what it has on record; the restored one keeps its tokens and keys" '[[ $rc -eq 0 && ! -e "$W/pve/nodes/pve1/lxc/100.conf" ]] && others && ! grep -q "hyperprox-2" "$W/tokens" && ! grep -q AAAAnew "$W/ssh/authorized_keys"'
freed fr2; out="$(run -y --vmid 100)"; rc=$?
check "  without a key on record both keys stay, and are named" '[[ $rc -eq 0 ]] && others && grep -q AAAAnew "$W/ssh/authorized_keys" && [[ "$(grep -c "SSH key hyperprox-ct100 in .*full root login.*If no other HyperProx uses it.*sed -i" <<< "${out%%Still there*}")" -eq 2 ]]'
freed fr3; rm "$W/pve/nodes/pve2/lxc/101.conf"; rec AAAAnew; out="$(run -y)"
check "  the restored one is not a container here: its login key is noticed, and what they share stays" 'others && grep -q "one whose login key also has the number 100" <<< "$out"'
freed fr4; rm "$W/ct100/opt/hyperprox/.env"; out="$(run -y --vmid 100)"; rc=$?
check "an install that never finished goes, beside a working HyperProx that keeps everything" '[[ $rc -eq 0 && ! -e "$W/pve/nodes/pve1/lxc/100.conf" ]] && others && grep -q "hyperprox-2: nothing says it is this one.s.*pveum user token remove root@pam hyperprox-2$" <<< "$out" && ! grep -q "HyperProx is removed" <<< "$out"'
freed fr5; rm "$W/ct100/opt/hyperprox/.env"; sed -i /101/d "$W/running"; touch "$W/mounted-101"; out="$(run -y --vmid 100)"; rc=$?
check "  also when the working one cannot be read"             '[[ $rc -eq 0 ]] && others'
check "  no message anywhere advises deleting another HyperProx" '! grep -qiE "or delete it|need that one|Delete the one" "${here}/uninstall.sh"'
cluster sametok; second; echo PROXMOX_TOKEN_ID=hyperprox >> "$W/ct101/opt/hyperprox/.env"; out="$(run -y --vmid 100)"; rc=$?
check "a token another HyperProx has on record too stays, with its metrics token" '[[ $rc -eq 0 ]] && grep -qP "\thyperprox\t" "$W/tokens" && grep -qP "\thyperprox-exporter\t" "$W/tokens" && grep -q "hyperprox: another HyperProx here has it on record" <<< "$out"'
for c in "container 101" "install 99999999"; do
  cluster "names${c%% *}"; sed -i "s/^root@pam\thyperprox\t\$/root@pam\thyperprox\tHyperProx [$c]/" "$W/tokens"; out="$(run -y)"
  check "a token on record whose comment names another $c stays, named with its rights and command" 'grep -qP "\thyperprox\t" "$W/tokens" && grep -q "hyperprox: nothing says it is this one.s\. It has full administrator rights.*Permissions > API Tokens.*pveum user token remove root@pam hyperprox$" <<< "$out"'
done
cluster samekey; second; rec AAAAtwo; mkdir -p "$W/ct101/opt/hyperprox/data/setup"; echo '{"nodeLoginKey":"ssh-ed25519 AAAAtwo x"}' > "$W/ct101/opt/hyperprox/data/setup/bootstrap.json"; out="$(run -y --vmid 100)"
check "a login key another HyperProx has on record too stays"  'grep -q AAAAtwo "$W/ssh/authorized_keys" && grep -q "an SSH key in .*another HyperProx here has on record" <<< "$out"'
for f in .env data/scheduler-key.pub; do cluster "shut${f##*.}"; second; mkdir -p "$W/ct101/opt/hyperprox/data"; echo x > "$W/ct101/opt/hyperprox/$f"; before="$(state)"; out="$(FAKE_NOREAD="101/opt/hyperprox/$f" run -y --vmid 100)"; rc=$?
  check "another HyperProx whose $f is there but cannot be read: stops, nothing is removed" '[[ $rc -ne 0 && "$(state)" == "$before" ]] && grep -q "Container 101 on node pve2 may be a copy" <<< "$out"'
done
unfinished() { cluster "$1"; rm -r "$W/ct100/opt"; sed -i '1s/.*/#hyperprox-install-00112233aabbccdd/' "$W/pve/nodes/pve1/lxc/100.conf"; sed -i "s/^root@pam\thyperprox\t\$/root@pam\thyperprox\tHyperProx [container 100]$2/" "$W/tokens"; run -y; }
out="$(unfinished un1 ' [hyperprox-install-00112233aabbccdd]')"; W="$tmp/un1"
check "an unfinished install: its tokens go, by the mark of its run" '[[ "$(cut -f2 "$W/tokens" | tr "\n" " ")" == "backup hyperprox-old maintenance " ]]'
check "  the maintenance user and gate, which nothing ties to it, stay and are named" '[[ -s "$W/sched" && -e "$W/sys-pve1$GATE" ]] && grep -q "pveum user delete" <<< "$out" && grep -q "on pve1: .*maint-gate (scheduled maintenance; nothing says.*rm -r" <<< "$out"'
out="$(unfinished un2 ' [hyperprox-install-ffffffffffffffff]')"; W="$tmp/un2"
check "  another run's mark, and no mark: they stay, named"    'grep -qP "\thyperprox\t" "$W/tokens" && grep -q "hyperprox: nothing says" <<< "$out"'
out="$(unfinished un3 '')"; W="$tmp/un3"; check "  (no mark)" 'grep -qP "\thyperprox\t" "$W/tokens" && grep -q "hyperprox: nothing says" <<< "$out" && ! grep -q "HyperProx is removed" <<< "$out"'
cluster theirtok; sed -i 's/^root@pam\thyperprox\t$/root@pam\thyperprox\tmine, for backups/' "$W/tokens"; run -y > /dev/null
check "a token of the name on record with somebody else's comment stays" 'grep -q "mine, for backups" "$W/tokens"'
cluster named; sed -i 's/^PROXMOX_TOKEN_ID=.*/PROXMOX_TOKEN_ID=lab/' "$W/ct100/opt/hyperprox/.env"; printf 'root@pam\tlab\tHyperProx [container 100]\nother@pve\tlab\tHyperProx [container 100]\n' >> "$W/tokens"; run -y > /dev/null
check "a token with a name you chose goes, by the record; not the same name of another user" '! grep -qP "^root@pam\tlab" "$W/tokens" && grep -qP "^other@pve\tlab" "$W/tokens"'
cluster noread; before="$(state)"; out="$(FAKE_NOREAD=100/opt/hyperprox/.env run -y)"; rc=$?
check "its .env is there but cannot be read: not taken for an unfinished install" '[[ $rc -ne 0 && "$(state)" == "$before" ]] && grep -q "could not be read" <<< "$out"'

# A backup restored beside the original, or a clone: the same tokens, keys and install id.
kept() { grep -qP "\thyperprox\t" "$W/tokens" && grep -q "hyperprox-ct100$" "$W/ssh/authorized_keys" && grep -q AAAAfour "$W/ssh/authorized_keys" && [[ -s "$W/sched" && -e "$W/sys-pve1$GATE" && -e "$W/sys-pve2$GATE" && -e "$W/sys-pve1/pkg-prometheus-node-exporter" ]]; }
cluster copy; second; cp "$W/ct100/opt/hyperprox/.env" "$W/ct101/opt/hyperprox/.env"; out="$(run -y --vmid 101)"; rc=$?
check "a restored copy is removed: the original keeps every token, key and gate" '[[ $rc -ne 0 ]] && grep -q "Run this there" <<< "$out" && kept'
cat "$W/pve/nodes/pve2/lxc/101.conf" > "$W/pve/nodes/pve1/lxc/101.conf"; rm "$W/pve/nodes/pve2/lxc/101.conf"; mkdir -p "$W/ct101/etc"; echo x > "$W/ct101/etc/hostname"; out="$(run -y --vmid 101)"; rc=$?
check "  also on the same node, and it says why"              '[[ $rc -eq 0 && ! -e "$W/pve/nodes/pve1/lxc/101.conf" && -e "$W/pve/nodes/pve1/lxc/100.conf" ]] && kept && grep -q "container 100 is a copy of it" <<< "$out" && ! grep -q "HyperProx is removed\|this one.s; another" <<< "$out"'
cluster copyoff; second; cp "$W/ct100/opt/hyperprox/.env" "$W/ct101/opt/hyperprox/.env"; sed -i /101/d "$W/running"; run -y --vmid 100 > /dev/null; rc=$?
check "a copy that is off is read too: tokens and keys stay"  '[[ $rc -eq 0 && ! -e "$W/pve/nodes/pve1/lxc/100.conf" && ! -e "$W/mounted-101" ]] && kept'
cluster copyshut; second; sed -i /101/d "$W/running"; touch "$W/mounted-101"; before="$(state)"; out="$(run -y --vmid 100)"; rc=$?
check "another HyperProx that cannot be read could be a copy: stops, nothing is removed" '[[ $rc -ne 0 && "$(state)" == "$before" ]] && grep -q "Container 101 on node pve2 may be a copy" <<< "$out" && grep -q "Start that container" <<< "$out"'
out="$(FAKE_PVE2=offline run -y --vmid 100)"
check "  its node is off: the node is to be started, not the container" 'grep -q "Start node pve2" <<< "$out" && ! grep -q "Start that container" <<< "$out"'
cluster noid; second; rec AAAAtwo; for c in 100 101; do printf 'PROXMOX_TOKEN_ID=hp%s\nPOSTGRES_PASSWORD=pw%s\nHYPERPROX_INSTALL_ID=\n' "$c" "$c" > "$W/ct$c/opt/hyperprox/.env"; done; out="$(run -y --vmid 100)"
check "two installs without an install id are not copies of each other" '! grep -q "copy" <<< "$out" && ! grep -q AAAAtwo "$W/ssh/authorized_keys"'
cluster noid2; second; for c in 100 101; do printf 'PROXMOX_TOKEN_ID=hyperprox\nPOSTGRES_PASSWORD=pw\n' > "$W/ct$c/opt/hyperprox/.env"; done; run -y --vmid 100 > /dev/null
check "  and a copy without one is still known"                'kept'
cluster noeof; second; printf 'PROXMOX_TOKEN_ID=x\nPOSTGRES_PASSWORD=other' > "$W/ct101/opt/hyperprox/.env"; run -y --vmid 100 > /dev/null; rc=$?
check "the other one's .env ends without a line end, as after its first sign-in: read all the same" '[[ $rc -eq 0 ]] && ! grep -qP "\thyperprox\t" "$W/tokens"'
cluster samename; second; sed -i 1d "$W/pve/nodes/pve2/lxc/101.conf"; sed -i 's/hyperprox-2/hyperprox/' "$W/pve/nodes/pve2/lxc/101.conf"; cp "$W/ct100/opt/hyperprox/.env" "$W/ct101/opt/hyperprox/.env"; run -y --vmid 100 > /dev/null
check "a copy without bootstrap.sh's mark is known by its name" 'kept'
cluster namesake; second; sed -i 1d "$W/pve/nodes/pve2/lxc/101.conf"; sed -i 's/hyperprox-2/hyperprox/' "$W/pve/nodes/pve2/lxc/101.conf"; rm "$W/ct101/opt/hyperprox/.env"; run -y --vmid 100 > /dev/null
check "a container of that name without HyperProx in it changes nothing" '! grep -qP "\thyperprox\t" "$W/tokens" && [[ ! -s "$W/sched" ]]'

cluster off; echo 105 > "$W/running"; before="$(state)"; out="$(run --dry-run)"; rc=$?
check "HyperProx switched off: a dry run reads it and leaves it unmounted" '[[ $rc -eq 0 && "$(state)" == "$before" ]] && grep -q "root@pam!hyperprox and" <<< "$out" && grep -q "on pve1: package" <<< "$out"'
out="$(run -y)"; rc=$?
check "  and it is removed like a running one"                '[[ $rc -eq 0 && ! -e "$W/pve/nodes/pve1/lxc/100.conf" && ! -e "$W/sys-pve1/pkg-prometheus-node-exporter" ]] && ! grep -qP "\thyperprox\t" "$W/tokens"'
cluster locked; echo 105 > "$W/running"; touch "$W/mounted-100"; before="$(state)"; out="$(run -y)"; rc=$?
check "a container that cannot be read: nothing is removed"   '[[ $rc -ne 0 && "$(state)" == "$before" ]] && grep -q "pct unmount 100" <<< "$out"'

cluster away; before="$(state)"; out="$(FAKE_PVE2=offline run -y)"; rc=$?
check "a node that is off: nothing is removed, and it says why" '[[ $rc -ne 0 && "$(state)" == "$before" ]] && grep -q "Not every node answers" <<< "$out"'

# "No answer" and "nothing there" are different things: every list Proxmox gives is either read whole or nothing goes.
cluster unread; before="$(state)"
for l in /nodes /cluster/status /access/users; do for how in fails empty odd short; do
  out="$(FAKE_READ="$l $how" run -y)"; rc=$?
  check "pvesh get $l, $how: nothing is removed, and it says what it could not read" '[[ $rc -ne 0 && "$(state)" == "$before" ]] && grep -q "pvesh get $l" <<< "$out" && ! grep -q "^pct shutdown" "$W/calls"'
done; done
out="$(FAKE_QUORATE=0 run -y)"; rc=$?
check "no quorum: said at the start, nothing is removed"      '[[ $rc -ne 0 && "$(state)" == "$before" ]] && grep -q "no quorum" <<< "$out"'

# authorized_keys holds the owner's own keys.
two='ssh-ed25519 AAAAtwo hyperprox-ct100'
cluster glued; printf 'ssh-ed25519 AAAAown owner@pc%s\n' "$two" > "$W/ssh/authorized_keys"; before="$(cat "$W/ssh/authorized_keys")"; out="$(run -y)"; rc=$?
check "its key glued to the owner's: the line stays, and it says how to part them" '[[ $rc -eq 0 && "$(cat "$W/ssh/authorized_keys")" == "$before" ]] && grep -q "line 1 of .*authorized_keys: .*not alone" <<< "$out"'
cluster edited; printf 'from="192.0.2.0/24" %s\n# note %s\n' "$two" "$two" > "$W/ssh/authorized_keys"; before="$(cat "$W/ssh/authorized_keys")"; run -y >/dev/null
check "a line somebody changed, and a comment: left"          '[[ "$(cat "$W/ssh/authorized_keys")" == "$before" ]]'
cluster noeol; printf '# mine\nssh-ed25519 AAAAown owner@pc\n%s\n\nssh-rsa AAAAlast last@pc' "$two" > "$W/ssh/authorized_keys"; cp "$W/ssh/authorized_keys" "$W/k"; out="$(run -y)"
check "only its line goes; comments, blank lines and order stay" '[[ "$(cat "$W/ssh/authorized_keys")" == "$(grep -v ct100 "$W/k")" ]]'
bk="$(sed -n 's/^.*readable by root only: //p' <<< "$out")"
check "  a copy is kept where a restart does not lose it, for root only, and named" '[[ "$bk" == "$W/pw/"* && "$(stat -c %a "$bk")" == 600 ]] && cmp -s "$bk" "$W/k"'
cluster short; cat > "$B/cat" <<'S'
#!/bin/bash
# The first write into authorized_keys comes out empty, as on a full disk.
if [ -n "${FAKE_SHORT:-}" ] && [ "$(readlink /proc/$$/fd/1)" = "$W/ssh/authorized_keys" ] && [ ! -e "$W/tmp/short" ]; then /bin/touch "$W/tmp/short"; exit 1; fi
exec /bin/cat "$@"
S
chmod +x "$B/cat"; before="$(cat "$W/ssh/authorized_keys")"; out="$(FAKE_SHORT=1 run -y)"; rc=$?; rm "$B/cat"
check "a write that fails is put back, and the container stays" '[[ $rc -ne 0 && -e "$W/tmp/short" && "$(cat "$W/ssh/authorized_keys")" == "$before" && -e "$W/pve/nodes/pve1/lxc/100.conf" ]] && grep -q "Could not change" <<< "$out"'

# Switched off, with an address from DHCP: known by its keys, not by where it was.
cluster newip; sed -i 's|192.0.2.50/24|192.0.2.77/24|' "$W/pve/nodes/pve1/lxc/100.conf"; before="$(state)"; out="$(run -y)"; rc=$?
check "an older version at another address than its maintenance key: stops, update and sign in once first" '[[ $rc -ne 0 && "$(state)" == "$before" ]] && grep -q "Update HyperProx, sign in to it once" <<< "$out"'
out="$(run -y --leave-maintenance-key)"; rc=$?
check "  told that the key is another one's: goes on, and leaves and names it" '[[ $rc -eq 0 && -s "$W/sched" ]] && grep -q AAAAfour "$W/ssh/authorized_keys" && ! grep -q "HyperProx is removed" <<< "$out" && sed -n "/^Still there/,\$p" <<< "$out" > "$W/tmp/still" && grep -q "scheduled-maintenance key .*AAAAfour" "$W/tmp/still" && grep -q "pveum user delete hyperprox-scheduler@pve; pveum role delete" "$W/tmp/still" && grep -q "hyperprox-ct100 .*full root login.*AAAAtwo" "$W/tmp/still"'
grep -o "sed -i .*" "$W/tmp/still" > "$W/tmp/cmds"; bash "$W/tmp/cmds"
check "  the commands it gives take exactly those key lines out" '[[ "$(awk "{print \$2}" "$W/ssh/authorized_keys" | tr "\n" " ")" == "AAAAone " ]]'
cluster newip2; sed -i 's|192.0.2.50/24|192.0.2.77/24|' "$W/pve/nodes/pve1/lxc/100.conf"; sed -i '/PROXMOX_TOKEN_ID/d' "$W/ct100/opt/hyperprox/.env"; before="$(state)"; out="$(run -y)"; rc=$?
check "  also without a token on record" '[[ $rc -ne 0 && "$(state)" == "$before" ]] && grep -q "Update HyperProx, sign in to it once" <<< "$out"'
cluster dhcp; sed -i 's|ip=192.0.2.50/24|ip=dhcp|' "$W/pve/nodes/pve1/lxc/100.conf"; echo 105 > "$W/running"; before="$(state)"; out="$(run -y)"; rc=$?
check "off, DHCP, an older version's record: stops and says to start it" '[[ $rc -ne 0 && "$(state)" == "$before" ]] && grep -q "Start the container and run this again" <<< "$out"'
echo 'ssh-ed25519 AAAAfour hyperprox-scheduler' > "$W/ct100/opt/hyperprox/data/scheduler-key.pub"; out="$(run -y)"; rc=$?
check "off, DHCP, its key on record: everything of its own goes" '[[ $rc -eq 0 && ! -s "$W/sched" && ! -e "$W/sys-pve2$GATE" ]] && ! grep -q AAAAfour "$W/ssh/authorized_keys"'
cluster moved; echo 'ssh-ed25519 AAAAother hyperprox-scheduler' > "$W/ct100/opt/hyperprox/data/scheduler-key.pub"; out="$(run -y)"
check "somebody else's maintenance key at the address it has now: left, with the gate" 'grep -q AAAAfour "$W/ssh/authorized_keys" && [[ -e "$W/sys-pve1$GATE" && -s "$W/sched" ]]'
cluster renum; sed -i 's/hyperprox-ct100$/hyperprox-ct88/' "$W/ssh/authorized_keys"; out="$(run --dry-run)"
check "a key under a number no container has: named"          'grep -q "hyperprox-ct88 .*no container 88" <<< "$out"'
sed -i 's/{"results"/{"nodeLoginKey":"ssh-ed25519 AAAAtwo hyperprox-ct88","results"/' "$W/ct100/opt/hyperprox/data/setup/bootstrap.json"; run -y > /dev/null
check "  and removed when its record says it is its own"      '! grep -q AAAAtwo "$W/ssh/authorized_keys" && grep -q hyperprox-ct1001 "$W/ssh/authorized_keys"'

# node_exporter: only what this install brought is taken away.
nx() { cluster "$1"; if [ -n "$2" ]; then printf "$2" > "$W/sys-pve1/etc/hyperprox/node-exporter-was"; else rm "$W/sys-pve1/etc/hyperprox/node-exporter-was"; fi; }
nx on 'installed=yes\nenabled=no\nactive=no\n'; out="$(run -y)"
check "node_exporter that was there, off: stays, and is off again" '[[ -e "$W/sys-pve1/pkg-prometheus-node-exporter" && ! -e "$W/sys-pve1/etc/hyperprox" ]] && grep -qx "systemctl disable prometheus-node-exporter" "$W/calls" && grep -qx "systemctl stop prometheus-node-exporter" "$W/calls" && grep -q "it was here before HyperProx" <<< "$out"'
nx stopped 'installed=yes\nenabled=yes\nactive=no\n'; run -y >/dev/null
check "  enabled but stopped: only stopped"                   '! grep -q "systemctl disable prometheus-node-exporter" "$W/calls" && grep -qx "systemctl stop prometheus-node-exporter" "$W/calls"'
nx old ''; out="$(run -y)"
check "  an older version's record does not say which: left, with the command" '[[ -e "$W/sys-pve1/pkg-prometheus-node-exporter" ]] && grep -q "on pve1: .*did not keep which.*apt purge prometheus-node-exporter" <<< "$out"'
nx taken 'installed=no\n'; touch "$W/sys-pve1/etc/hyperprox/node-exporter-prior"; run -y >/dev/null
check "  another HyperProx watches the node with it now: left" '[[ -e "$W/sys-pve1/pkg-prometheus-node-exporter" ]]'

# The Intel exporter: a service, or a container with full rights on a node with Docker.
intel() { cluster "$1"; sed -i 's/"label":"Power monitoring","node":"pve2"/"label":"Intel GPU monitoring","node":"pve2"/' "$W/ct100/opt/hyperprox/data/setup/bootstrap.json"; touch "$W/sys-pve2/pkg-intel-gpu-tools"; }
stand_in docker <<'S'
[ -n "${FAKE_DOCKER:-}" ] || exit 1
case "$*" in *label=*) [ "$FAKE_DOCKER" = theirs ] || [ -e "$W/rmd" ] || echo c1;; "ps "*) [ -e "$W/rmd" ] || echo c1;; "rm "*) touch "$W/rmd";; esac
S
intel ig1; touch "$W/sys-pve2/etc/hyperprox/intel-gpu-tools-added"; out="$(FAKE_DOCKER=ours run -y)"
check "Intel GPU: its container and the package it added go"  '[[ -e "$W/rmd" && ! -e "$W/sys-pve2/pkg-intel-gpu-tools" ]]'
intel ig2; out="$(FAKE_DOCKER=theirs run -y)"
check "  without proof both stay, named with their command"   '[[ ! -e "$W/rmd" && -e "$W/sys-pve2/pkg-intel-gpu-tools" ]] && grep -q "docker rm -f intel-gpu-exporter" <<< "$out" && grep -q "apt purge intel-gpu-tools" <<< "$out"'

cluster rest; mkdir -p "$W/pve/priv/hyperprox-reboot.lock" "$W/ct100/var/lib/tailscale"; echo '{}' > "$W/ct100/var/lib/tailscale/tailscaled.state"; out="$(run -y)"
check "the restart lock goes; the Tailscale machine is named" '[[ ! -e "$W/pve/priv/hyperprox-reboot.lock" ]] && grep -q "login.tailscale.com/admin/machines" <<< "$out"'

wgct() { printf '#HyperProx WireGuard server, installed by bootstrap.sh on 2026-01-02\nhostname: %s\n' "$2" > "$W/pve/nodes/pve1/lxc/$1.conf"; }
left() { (cd "$W/pve/nodes/pve1/lxc" && ls | tr '\n' ' '); }
cluster wg; wgct 110 hyperprox-wg; wgct 111 hyperprox-2-wg; printf 'hostname: hyperprox-wg\n' > "$W/pve/nodes/pve1/lxc/112.conf"; run -y >/dev/null
check "its WireGuard container goes; another HyperProx's, and one you made, stay" '[[ "$(left)" == "105.conf 111.conf 112.conf " ]]'
cluster wg2; wgct 110 hyperprox-wg; wgct 111 hyperprox-wg; out="$(run -y)"
check "  two of that name: both stay, and are named"           '[[ "$(left)" == "105.conf 110.conf 111.conf " ]] && grep -q "containers 110 111" <<< "$out"'
cluster wg4; wgct 110 hyperprox-wg; second; sed -i 's/hyperprox-2/hyperprox/' "$W/pve/nodes/pve2/lxc/101.conf"; out="$(run -y --vmid 100)"
check "  another HyperProx has the same name: it stays, and is named" '[[ "$(left)" == "105.conf 110.conf " ]] && grep -q "container 110, the WireGuard server" <<< "$out"'
cluster wg3; wgct 110 hyperprox-wg; cp -r "$W/ct100" "$W/ct101"; sed 's/hostname: hyperprox$/hostname: restored/' "$W/pve/nodes/pve1/lxc/100.conf" > "$W/pve/nodes/pve1/lxc/101.conf"; echo 101 >> "$W/running"; run -y --vmid 100 >/dev/null
check "  a copy of this HyperProx is there: it stays"          '[[ "$(left)" == "101.conf 105.conf 110.conf " ]]'

# The first look goes well and then the node is gone: said, the container stays as the record, and a second run finishes.
cluster late; cat > "$B/cmp" <<'S'
#!/bin/bash
# Somebody adds a key while the uninstaller works: right after it has made its copy of the file.
/usr/bin/cmp "$@"; rc=$?
if [ ! -e "$W/tmp/added" ] && [ $rc -eq 0 ]; then /usr/bin/touch "$W/tmp/added"; echo 'ssh-ed25519 AAAAlate late@pc' >> "$W/ssh/authorized_keys"; fi
exit $rc
S
chmod +x "$B/cmp"; out="$(run -y)"; rc=$?; rm "$B/cmp"
check "the key file changed by somebody else meanwhile: their key stays, nothing is written over it, and it says so" '[[ $rc -ne 0 && -e "$W/pve/nodes/pve1/lxc/100.conf" ]] && grep -q AAAAlate "$W/ssh/authorized_keys" && grep -q AAAAtwo "$W/ssh/authorized_keys" && grep -q "Could not change" <<< "$out" && grep -q "was kept, switched off\. Run this again" <<< "$out"'
cluster ctkey; echo 'ssh-ed25519 AAAAsix hyperprox-ct105' >> "$W/ssh/authorized_keys"; out="$(run -y)"
check "another container has a HyperProx login key: a second HyperProx, so what they share stays" '[[ -s "$W/sched" && -e "$W/sys-pve1$GATE" ]] && grep -q "container 105" <<< "$out" && grep -q AAAAsix "$W/ssh/authorized_keys"'

cluster dies; cp "$B/ssh" "$tmp/ssh"; printf '#!/bin/bash\n[ ! -e "$W/tmp/seen" ] || exit 255\ntouch "$W/tmp/seen"\n' > "$B/ssh"; tail -n +2 "$tmp/ssh" >> "$B/ssh"
out="$(run -y)"; rc=$?; cat "$tmp/ssh" > "$B/ssh"
check "a node that stops answering part-way: said, and the container is kept" '[[ $rc -ne 0 && -e "$W/pve/nodes/pve1/lxc/100.conf" && -e "$W/sys-pve2$GATE" ]] && grep -q "pve2 stopped answering part-way" <<< "$out" && grep -q "Run this again to finish" <<< "$out"'
out="$(run -y)"; rc=$?
check "  run again when it is back: everything goes"           '[[ $rc -eq 0 && ! -e "$W/pve/nodes/pve1/lxc/100.conf" && ! -e "$W/sys-pve2$GATE" ]]'

# Another HyperProx's own login key and token, here on the cluster.
cluster theirs; second; rec AAAAtwo; printf 'ssh-ed25519 AAAAninth hyperprox-ct101\n' >> "$W/ssh/authorized_keys"; printf 'root@pam\thyperprox-2\tHyperProx on hyperprox-2 [install 99999999]\n' >> "$W/tokens"; run -y --vmid 100 >/dev/null
check "another HyperProx's login key and token stay"           'grep -q "AAAAninth hyperprox-ct101" "$W/ssh/authorized_keys" && ! grep -q AAAAtwo "$W/ssh/authorized_keys" && grep -q "hyperprox-2" "$W/tokens"'

cluster noport; before="$(state)"; cp "$B/ssh" "$tmp/ssh"; printf '#!/bin/bash\nexit 255\n' > "$B/ssh"; out="$(run -y)"; rc=$?; cat "$tmp/ssh" > "$B/ssh"
check "a node that is on but refuses the login: never told to remove it from the cluster" '[[ $rc -ne 0 && "$(state)" == "$before" ]] && grep -q "another port" <<< "$out" && ! grep -q "remove it from the cluster" <<< "$out"'

cluster shared; touch "$W/sys-pve1/needs-prometheus-node-exporter" "$W/sys-pve2/etc/hyperprox/node-exporter-prior"; out="$(run -y)"
check "a package others use stays, and is listed"             '[[ -e "$W/sys-pve1/pkg-prometheus-node-exporter" ]] && grep -q "other packages use it" <<< "$out"'
check "  its record stays with it"                             '[[ -e "$W/sys-pve1/etc/hyperprox/node-exporter-was" ]]'
cluster apt; touch "$W/sys-pve1/apt-broken"; out="$(run -y)"; rc=$?
check "apt is broken on a node: said in its words, not \"other packages use it\"; the container and the record stay" '[[ $rc -ne 0 && -e "$W/pve/nodes/pve1/lxc/100.conf" && -e "$W/sys-pve1/etc/hyperprox/node-exporter-was" ]] && grep -q "apt does not work on this node: dpkg was interrupted" <<< "$out" && ! grep -q "other packages use it" <<< "$out"'
rm "$W/sys-pve1/apt-broken"; run -y > /dev/null; rc=$?
check "  run again when it is repaired: the package goes"      '[[ $rc -eq 0 && ! -e "$W/sys-pve1/pkg-prometheus-node-exporter" ]]'

cluster new; mkdir -p "$W/sys-pve2/etc/systemd/system/x.service.d"; touch "$W/sys-pve2/etc/systemd/system/hyperprox-something.timer" "$W/sys-pve2/usr/local/lib/hyperprox/something.sh"; out="$(run -y)"; rc=$?
check "what it does not know is listed and left"              '[[ $rc -eq 0 && -e "$W/sys-pve2/etc/systemd/system/hyperprox-something.timer" ]] && grep -q "on pve2: .*hyperprox-something.timer (named after" <<< "$out" && grep -q "on pve2: .*something.sh (named after" <<< "$out" && ! grep -q "maint-gate (named" <<< "$out"'
check "  and so is what its record does not claim"            'grep -q "on pve1: .*99-hyperprox-rapl.rules (HyperProx" <<< "$out" && [[ -e "$W/sys-pve1/etc/udev/rules.d/99-hyperprox-rapl.rules" ]]'
cluster amd; sed -i 's/"label":"Power monitoring","node":"pve2"/"label":"AMD GPU monitoring","node":"pve2"/' "$W/ct100/opt/hyperprox/data/setup/bootstrap.json"; mkdir -p "$W/sys-pve2/etc/systemd/system/prometheus-node-exporter.service.d"; touch "$W/sys-pve2/etc/systemd/system/prometheus-node-exporter.service.d/hyperprox-amd-gpu.conf"; out="$(run -y)"
check "AMD figures it turned on are turned off again"         '[[ ! -e "$W/sys-pve2/etc/systemd/system/prometheus-node-exporter.service.d" ]] && grep -q "systemctl restart prometheus-node-exporter.service" "$W/calls"'

# Drive health: its own undo script does the work (a stand-in here), and what it says and how it ends both count.
drives() {   # drives NAME: pve2's record names the step, and the undo script is there
  cluster "$1"; sed -i 's/"label":"Power monitoring","node":"pve2"/"label":"Drive health and temperature","node":"pve2"/' "$W/ct100/opt/hyperprox/data/setup/bootstrap.json"
  local s="$W/sys-pve2"; mkdir -p "$s/etc/systemd/system" "$s/var/lib/hyperprox-drives"
  touch "$s"/etc/systemd/system/hyperprox-drive-health.{service,timer} "$s/usr/local/lib/hyperprox/drive-health.py" "$s"/etc/hyperprox/{drive-health-dir,smartmontools-added}
  cat > "$s/usr/local/lib/hyperprox/drive-health-remove" <<'U'
#!/bin/bash
cat > /dev/null
echo "undo $*" >> "$W/calls"
[ -n "${1:-}" ] || [ -n "${FAKE_UNDO:-}" ] || rm -rf "$HPX_SYSROOT"/etc/systemd/system/hyperprox-drive-health.* "$HPX_SYSROOT"/usr/local/lib/hyperprox/drive-health* "$HPX_SYSROOT"/etc/hyperprox/{drive-health-dir,smartmontools-added} "$HPX_SYSROOT/var/lib/hyperprox-drives"
printf 'DID\t/etc/systemd/system/hyperprox-drive-health.timer\nKEPT\tpackage smartmontools (other packages use it)\nHPX-RESULT\tdone\tx\n'
[ "${FAKE_UNDO:-}" != bad ] || { printf 'BAD\t/usr/local/lib/hyperprox/drive-health.py\n'; exit 1; }
[ "${FAKE_UNDO:-}" != fails ] || exit 3
U
  chmod +x "$s/usr/local/lib/hyperprox/drive-health-remove"
}
drives dr1; before="$(state)"; out="$(run --dry-run)"; rc=$?
check "drive health: a dry run names what goes and what stays, and changes nothing" '[[ $rc -eq 0 && "$(state)" == "$before" ]] && grep -q "on pve2: .*drive-health.timer$" <<< "$out" && grep -q "on pve2: package smartmontools (other" <<< "$out" && ! grep -q "HPX-RESULT\|does not know" <<< "$out"'
out="$(run -y)"; rc=$?
check "  a real run takes it away, and the rest of the node is still cleaned after it" '[[ $rc -eq 0 && -z "$(find "$W/sys-pve2" -name "*drive*")" && ! -e "$W/sys-pve2$GATE" ]] && grep -qx "undo " "$W/calls"'
drives dr2; out="$(FAKE_UNDO=bad run -y)"; rc=$?
check "  a part it could not remove is shown, once, and counts as a failure" '[[ $rc -ne 0 ]] && grep -q "pve2: could not remove .*drive-health.py" <<< "$out" && ! grep -q "stopped with exit code" <<< "$out"'
drives dr3; out="$(FAKE_UNDO=fails run -y)"; rc=$?
check "  so does the script itself failing"                   '[[ $rc -ne 0 ]] && grep -q "pve2: could not remove .*stopped with exit code 3" <<< "$out"'
out="$(FAKE_UNDO=fails run --dry-run --vmid 100)"
check "  and after a failure the container is still there, so it can be run again" '[[ -e "$W/pve/nodes/pve1/lxc/100.conf" ]] && grep -q "on pve2, needs a look: drive health" <<< "$out"'
drives dr4; rm "$W/sys-pve2/usr/local/lib/hyperprox/drive-health-remove"; out="$(run -y)"; rc=$?
check "  its undo script missing: said, not passed over"      '[[ $rc -ne 0 ]] && grep -q "undo script .* is missing" <<< "$out"'
drives dr5; sed -i 's/Drive health and temperature/x/' "$W/ct100/opt/hyperprox/data/setup/bootstrap.json"; out="$(run -y)"; rc=$?
check "  not this install's by its record: left, and listed"  '[[ $rc -eq 0 && -e "$W/sys-pve2/etc/systemd/system/hyperprox-drive-health.timer" ]] && ! grep -q "^undo" "$W/calls" && grep -q "drive-health.timer (HyperProx.s, but not added" <<< "$out"'
drives dr6; touch "$W/sys-pve2/etc/hyperprox/node-exporter-prior"; out="$(run -y)"
check "  another HyperProx watches the node: left"            '! grep -q "^undo" "$W/calls" && grep -q "drive health and temperature (another HyperProx" <<< "$out"'

cluster far; printf 'hyperprox@pve\tremote\t\n' >> "$W/tokens"; echo 'ssh-ed25519 AAAAfive hyperprox-deck:home:pve1' >> "$W/ssh/authorized_keys"; out="$(run -y)"
check "a HyperProx elsewhere keeps its token and key here"    'grep -qP "^hyperprox@pve\tremote" "$W/tokens" && grep -q "hyperprox-deck:home:pve1" "$W/ssh/authorized_keys" && grep -q "remote: a HyperProx elsewhere may" <<< "$out" && grep -q "1 SSH key line(s) of a HyperProx elsewhere" <<< "$out"'

cluster stuck; before="$(state)"; out="$(FAKE_STUCK=1 run -y)"; rc=$?
check "a container that will not stop: nothing else is touched" '[[ $rc -ne 0 && "$(state)" == "$before" ]]'

cluster hand; sed -i 1d "$W/pve/nodes/pve1/lxc/100.conf"; out="$(run -y --vmid 100)"; rc=$?
check "a container you made yourself is left, its tokens and keys go" '[[ $rc -eq 0 && -e "$W/pve/nodes/pve1/lxc/100.conf" ]] && grep -qx 100 "$W/running" && ! grep -qP "\thyperprox\t" "$W/tokens" && ! grep -q "hyperprox-ct100$" "$W/ssh/authorized_keys"'
out="$(run -y --vmid 105)"; rc=$?
check "a container without HyperProx in it is refused"        '[[ $rc -ne 0 ]] && grep -q "does not hold a HyperProx" <<< "$out" && [[ -e "$W/pve/nodes/pve1/lxc/105.conf" ]]'

cluster vm; rm "$W/pve/nodes/pve1/lxc/100.conf"; printf 'root@pam\thyperprox-vm-0a1b2c3d\tHyperProx on vm [install 0a1b2c3d] (created by the setup wizard)\n' >> "$W/tokens"
out="$(run -y --address 192.0.2.50 --install-id 0a1b2c3d)"; rc=$?
check "HyperProx in a VM: its token and maintenance key go, by install id and address" '[[ $rc -eq 0 ]] && ! grep -q 0a1b2c3d "$W/tokens" && ! grep -q "from=\"192.0.2.50\"" "$W/ssh/authorized_keys" && grep -qP "\thyperprox\t" "$W/tokens" && ! grep -q "^pct destroy" "$W/calls"'

cluster vm4; rm "$W/pve/nodes/pve1/lxc/100.conf"; run -y --address 192.0.2.50 > /dev/null
check "  its maintenance key also without an install id"      '! grep -q AAAAfour "$W/ssh/authorized_keys"'
cluster vm3; second; printf 'root@pam\thyperprox-vm-0a1b2c3d\tHyperProx on vm [install 0a1b2c3d]\n' >> "$W/tokens"; rm "$W/pve/nodes/pve1/lxc/100.conf"; out="$(run -y --address 192.0.2.50 --install-id 0a1b2c3d)"; rc=$?
check "  with a healthy HyperProx container beside it: that one keeps everything" '[[ $rc -eq 0 && -e "$W/pve/nodes/pve2/lxc/101.conf" && -s "$W/sched" && -e "$W/sys-pve1$GATE" ]] && ! grep -q 0a1b2c3d "$W/tokens" && grep -q "hyperprox-ct100$" "$W/ssh/authorized_keys"'
out="$(run -y --address 192.0.2.51)"; rc=$?
check "  the address of that container: refused"               '[[ $rc -ne 0 ]] && grep -q "is container 101 here" <<< "$out"'

cluster later; on2; printf 'pve2 node-exporter\npve1 rapl\n; rm -rf x\n' > "$W/ct100/opt/hyperprox/data/setup/node-work.txt"; out="$(run -y)"; rc=$?
check "monitoring added later, by the wizard or the Setup checklist, goes too" '[[ $rc -eq 0 && ! -e "$W/sys-pve2/pkg-prometheus-node-exporter" && ! -e "$W/sys-pve1/etc/udev/rules.d/99-hyperprox-rapl.rules" ]]'
cluster vm2; on2; rm "$W/pve/nodes/pve1/lxc/100.conf"; out="$(run -y --address 192.0.2.50 --install-id 0a1b2c3d --added pve2:node-exporter,pve2:rapl)"; rc=$?
check "  and for a HyperProx on another machine, by the list it printed" '[[ $rc -eq 0 && ! -e "$W/sys-pve2/pkg-prometheus-node-exporter" && ! -e "$W/sys-pve2/etc/udev/rules.d/99-hyperprox-rapl.rules" && -e "$W/sys-pve1/pkg-prometheus-node-exporter" ]]'
check "  node_exporter nobody recorded: left, and said"        'grep -q "on pve1: package prometheus-node-exporter (nothing says" <<< "$out"'
out="$(run -y --address 192.0.2.50 --added "pve2;reboot")"; rc=$?
check "  a list that is not one: refused"                      '[[ $rc -ne 0 ]] && grep -q "added takes the list" <<< "$out"'

# ---- `hyperprox uninstall`, on the machine HyperProx runs on ----------------------------------------------------------
stand_in docker <<< '[ -z "${FAKE_DOCKER_DOWN:-}" ]'
machine() {
  W="${tmp}/$1"; export W; H="$W/opt/hyperprox"; mkdir -p "$H"/{bin,apps/api,data/setup} "$W/units/hyperprox-api.service.d" "$W/seal"
  cp "${here}/bin/hyperprox" "$H/bin/"; touch "$H/docker-compose.yml" "$W/units/hyperprox-api.service" "$W/units/ssh.service"; echo "HYPERPROX_INSTALL_ID=0a1b2c3d" > "$H/.env"
  ln -s "$H/bin/hyperprox" "$W/link"
}
cli() { PATH="$B:$PATH" HYPERPROX_DIR="$H" SYSTEMD_DIR="$W/units" HYPERPROX_LINK="$W/link" HYPERPROX_SEAL_DIR="$W/seal" bash "$H/bin/hyperprox" uninstall "$@" 2>&1 < /dev/null; }
machine m1; printf 'pve1 node-exporter\npve2 rapl\n' > "$H/data/setup/node-work.txt"; before="$(state)"; out="$(cli --dry-run)"; rc=$?
check "hyperprox uninstall --dry-run: lists, changes nothing, names the command for the nodes" '[[ $rc -eq 0 && "$(state)" == "$before" ]] && grep -q -- "--install-id 0a1b2c3d --added pve1:node-exporter,pve2:rapl$" <<< "$out"'
out="$(cli)"; rc=$?
check "  without a terminal and without -y: refused"           '[[ $rc -ne 0 && "$(state)" == "$before" ]]'
out="$(FAKE_DOCKER_DOWN=1 cli -y)"; rc=$?
check "  Docker down: the folder stays, so it can be run again" '[[ $rc -ne 0 && -d "$H" ]]'
out="$(cli -y)"; rc=$?
check "  -y: services, folder, command and key are gone, nothing else" '[[ $rc -eq 0 && ! -e "$H" && ! -e "$W/link" && ! -e "$W/seal" && "$(ls "$W/units")" == ssh.service ]]'
machine m2; echo '{"source":"bootstrap","results":[]}' > "$H/data/setup/bootstrap.json"; before="$(state)"; out="$(cli -y)"; rc=$?
check "  in a container bootstrap.sh made: points to the node, changes nothing" '[[ $rc -eq 0 && "$(state)" == "$before" ]] && grep -q "uninstall.sh | bash -s -- --dry-run" <<< "$out"'
machine m3; rm "$H/docker-compose.yml"; out="$(cli -y)"; rc=$?
check "  a folder that is not HyperProx is never deleted"      '[[ $rc -ne 0 && -d "$H" ]]'
exit "${fail}"
