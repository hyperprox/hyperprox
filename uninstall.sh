#!/usr/bin/env bash
#
# HyperProx — uninstall. Run it on the Proxmox node HyperProx was installed from:
#
#   curl -fsSL https://raw.githubusercontent.com/hyperprox/hyperprox/main/uninstall.sh | bash -s -- --dry-run
#   curl -fsSL https://raw.githubusercontent.com/hyperprox/hyperprox/main/uninstall.sh | bash
#
# It removes what one HyperProx install made, and nothing else:
#   - its container (and the WireGuard one bootstrap.sh made beside it),
#   - its Proxmox API tokens with their permission lines, and its scheduled-maintenance user and role,
#   - its SSH keys in root's authorized_keys, and its maintenance gate on every node,
#   - the monitoring it added to the nodes (only where the install's own record says HyperProx added it),
#   - the file with the container's root password.
# Each thing needs proof that it is this install's: its own record, or its mark (scripts/test-uninstall.sh lists each). What looks like
# HyperProx's but has no proof is listed at the end with how to remove it, and is left. Guests you made with HyperProx, other
# guests, backups, storage and your settings are never touched. A second HyperProx on the cluster keeps what it uses.
#
# --dry-run changes nothing. It can be run again after an interruption: the container goes last, so the proof is still there.
#
# One function, called on the last line: a cut-off download runs nothing.

set -uo pipefail

usage() {
  cat <<'USAGE'
Usage: uninstall.sh [--dry-run] [--vmid N] [-y]

  --dry-run   Say what would be removed and what would stay; change nothing
  --vmid N    Which HyperProx container, when there is more than one
  --address IP [--install-id ID] [--added LIST]
              HyperProx is not in a container of this cluster (a virtual machine, another computer): remove what
              the one at this address has on the nodes. `hyperprox uninstall` prints both values
  --leave-maintenance-key
              Go on although a scheduled-maintenance key here may be this HyperProx's (an older version that moved).
              That key, its Proxmox user and the login key then stay; each is named with the command that removes it
  -y, --yes   Do not ask. Without it you type the container's number to confirm
USAGE
}

PVE_ETC="${HPX_PVE_ETC:-/etc/pve}"
KEYS="${HPX_SSH_DIR:-/root/.ssh}/authorized_keys"
PW_DIR="${HPX_PW_DIR:-/root}"
GATE=/usr/local/lib/hyperprox/maint-gate
SCHED_USER=hyperprox-scheduler@pve; SCHED_ROLE=HyperProxScheduler
MARK='HyperProx, installed by bootstrap.sh'
WG_MARK='HyperProx WireGuard server, installed by bootstrap.sh'
DRY=0; YES=0; CTID=""; FAILED=0; ADDR=""; ID_ARG=""; ADDED=""; LEAVE_GATE=0
PLAN=(); LEFT=(); STAYS=()   # STAYS: the part of LEFT that still gives access, for the last word

say()  { printf '%s\n' "$*"; }
ok()   { printf '[ ok ] %s\n' "$*"; }
bad()  { printf '[fail] %s\n' "$*"; FAILED=1; }
die()  { printf '[fail] %s\n' "$*" >&2; exit 1; }

# ---- reading the cluster ----------------------------------------------------
# An answer that is no JSON is a failure (exit 3), never "nothing there".
json() { perl -MJSON::PP -e 'local $/; my $d = eval { decode_json(<STDIN>) }; exit 3 unless ref $d; '"$1"; }   # json 'perl using $d'
conf_of() { local f; for f in "$PVE_ETC"/nodes/*/lxc/"$1".conf; do [ -f "$f" ] && { echo "$f"; return 0; }; done; return 1; }
conf_node() { local d="${1%/lxc/*}"; echo "${d##*/}"; }
# Only the current config, not its snapshots; the description is its leading # lines.
conf_desc() { awk '!/^#/ {exit} {sub(/^#/, ""); print}' "$1"; }
conf_get()  { awk -v k="$2:" '/^\[/ {exit} $1 == k {sub(/^[^:]*: */, ""); print; exit}' "$1"; }
conf_ip()   { awk '/^\[/ {exit} /^net[0-9]+:/ && match($0, /ip=[0-9.]+\//) {print substr($0, RSTART + 3, RLENGTH - 4); exit}' "$1"; }
is_ours()   { conf_desc "$1" | grep -qE "^(${MARK}|hyperprox-install-[0-9a-f]+$)"; }
run_mark()   { conf_desc "$1" | grep -m1 -oE '^hyperprox-install-[0-9a-f]+$'; }   # there until an install is finished
wg_name() { local h; h="$(conf_get "$1" hostname)"; h="${h%%.*}"; h="${h:0:60}"; echo "${h%-}-wg"; }   # as bootstrap.sh names it
# The WireGuard container of an unfinished install carries the same mark as its HyperProx, and is not one itself.
wg_of_run() {
  local m f h; m="$(run_mark "$1")" || return 1; h="$(conf_get "$1" hostname)"; [[ "$h" == *-wg ]] || return 1
  for f in "$PVE_ETC"/nodes/*/lxc/*.conf; do [ "$f" != "$1" ] && [ "$(run_mark "$f")" = "$m" ] && [ "$(wg_name "$f")" = "$h" ] && return 0; done
  return 1
}
hyperprox_cts() { local f; for f in "$PVE_ETC"/nodes/*/lxc/*.conf; do [ -f "$f" ] && is_ours "$f" && ! wg_of_run "$f" && basename "$f" .conf; done | sort -n; }

nodes() { pvesh get /nodes --output-format json 2>/dev/null | json 'exit 3 if ref $d ne "ARRAY" || grep { !$_->{node} || !$_->{status} } @$d; print "$_->{node}\t$_->{status}\n" for sort { $a->{node} cmp $b->{node} } @$d'; }
# Whether the cluster has a majority: without it nothing in /etc/pve can be written, tokens and keys included.
quorate() { pvesh get /cluster/status --output-format json 2>/dev/null | json 'exit 3 if ref $d ne "ARRAY" || !@$d; exit 4 if grep { ($_->{type} // "") eq "cluster" && !$_->{quorate} } @$d'; }
node_ip() { pvesh get /cluster/status --output-format json 2>/dev/null | json "for (@\$d) { print \$_->{ip} // '' if (\$_->{name} // '') eq '$1' }"; }
# A script (stdin) on a node, over the cluster's own SSH trust; this node runs it directly.
on_node() {
  if [ "$1" = "$THIS_NODE" ]; then bash -s; return $?; fi
  local ip f kh="" opts=(-o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=yes -o "HostKeyAlias=$1")
  ip="$(node_ip "$1")"; [ -n "$ip" ] && opts+=(-o "HostName=$ip")
  for f in "$PVE_ETC/nodes/$1/ssh_known_hosts" "$PVE_ETC/priv/known_hosts"; do [ -f "$f" ] && kh="${kh:+$kh }$f"; done
  [ -n "$kh" ] && opts+=(-o "GlobalKnownHostsFile=$kh")
  ssh "${opts[@]}" "$1" 'bash -s'
}

# ---- looking into a container -------------------------------------------------
# Sent to a node ahead of what looks into a container there, the chosen one included. Three rules:
# - Nothing in a container that is off is run: that would be as root of the node. Its files are read from the node. `inside` gives a
#   file's place there, and fails when a link in the container leads out of it.
# - One that is off is opened (pct mount, which locks it) and always closed again: signals and a closed terminal are ignored, so
#   nothing can end this between the two.
# - So that it cannot hang for ever instead, every step has a time limit. One somebody else holds open is never closed.
LOOK='
trap "" INT TERM HUP PIPE
lim() { timeout -s KILL "${HPX_WAIT:-60}" "$@" </dev/null 2>/dev/null; }
held=""; up=0
open_ct() {
  held=""; up=0; case "$(lim pct status "$1")" in *running*) up=1; return 0;; esac
  lim pct mount "$1" >/dev/null; case $? in 0) held="$1";; 137) held="$1"; return 1;; *) return 1;; esac
}
close_ct() { [ -z "$held" ] || lim pct unmount "$held" >/dev/null; held=""; }
inside() { local b f; b="$(lim realpath -e "$lxc/$1/rootfs")" && f="$(lim realpath -m "$b$2")" && [ "${f#"$b"/}" != "$f" ] && printf "%s\n" "$f"; }
'
look() { printf 'export HPX_WAIT=%q; lxc=%q\n%s\n' "${HPX_WAIT:-60}" "${HPX_LXC_DIR:-/var/lib/lxc}" "$LOOK"; }
# read_ct NODE CTID FILE...: each file whole (nothing when it is not there or empty; for ?FILE only whether it is), each followed
# by HPX-END, and HPX-READ last. Without that last line it failed, and the last line says at what: HPX-SHUT, HPX-BLIND, HPX-UNREAD.
read_ct() {
  local node="$1"; shift
  { look; printf 'n=%s; files=(' "$1"; shift; printf '%q ' "$@"; echo ')'; cat <<'S'
end() { close_ct; echo "$1"; exit 0; }
p='[ -s "$0" ] && echo HPX-THERE || echo HPX-ABSENT'
r() { local f; if [ "$up" = 1 ]; then lim pct exec "$n" -- cat "$1"; else f="$(inside "$n" "$1")" && lim test -f "$f" && lim cat "$f"; fi; }
q() { local f; if [ "$up" = 1 ]; then lim pct exec "$n" -- sh -c "$p" "$1"; elif f="$(inside "$n" "$1")"; then lim sh -c "$p" "$f"; fi; }
open_ct "$n" || end HPX-SHUT
[ -n "$(r /etc/hostname)" ] || end HPX-BLIND
for f in "${files[@]}"; do
  if [ "${f#\?}" != "$f" ]; then [ "$(q "${f#\?}")" != HPX-THERE ] || echo yes
  elif o="$(r "$f")" && [ -n "$o" ]; then printf '%s\n' "$o"
  elif [ "$(q "$f")" != HPX-ABSENT ]; then end HPX-UNREAD; fi
  echo HPX-END
done
end HPX-READ
S
  } | on_node "$node" 2>/dev/null
}
part() { awk -v want="$1" '$0 == "HPX-END" {n++; next} n == want && !/^HPX-READ$/'; }   # the file number N (from 0) in what read_ct gave

# One rule decides about everything that gives access or that two HyperProx could share (a token, a key, the maintenance user, a
# WireGuard container): it goes only if this install's own record proves that it is its own, and no other HyperProx has it on
# record too. Everything else stays, is named, and its command is given.
CLAIMS=""   # what the other HyperProx containers have on record: "token user!name", "key AAAA...", "user name", "wg name"
claim() { CLAIMS+="$1"$'\n'; }
claimed() { grep -qxF -- "$1" <<< "$CLAIMS"; }
ours() { [ "$1" = 1 ] && [ -z "$copies" ] && ! claimed "$2"; }   # ours PROVED(0|1) "KIND NAME"
stays() { LEFT+=("$1"); STAYS+=("$1"); }

val() { sed -n "s/^$1=//p" | tr -d "\"' \r" | head -1; }
token_in() {   # the token an .env (stdin) has on record, as user!name
  local e t u; e="$(cat)"; t="$(val PROXMOX_TOKEN_ID <<< "$e")"; u="$(val PROXMOX_USER <<< "$e")"
  [ -n "$t" ] || return 0
  if [[ "$t" == *!* ]]; then echo "$t"; else echo "${u:-root@pam}!$t"; fi
}
login_key_in() { json 'print $1 if ($d->{nodeLoginKey} // "") =~ m{^ssh-ed25519 (AAAA[A-Za-z0-9+/=]+)}'; }
wg_ct_in() { json 'print $1 if ($d->{wireguardCt} // "") =~ /^([1-9][0-9]{2,8})$/'; }
sched_key_in() { awk '$1 == "ssh-ed25519" && $2 ~ /^AAAA[A-Za-z0-9+\/=]+$/ {print $2; exit}'; }

# A copy of this HyperProx (a clone, or a backup restored beside it) logs in with the same tokens and keys. It is known by what
# is made once per install and copied with it: any of these lines of .env the same. (The install id is not in every .env.)
whose() { tr -d '\r' | grep -E '^(HYPERPROX_INSTALL_ID|GRAFANA_SECRET_KEY|POSTGRES_PASSWORD|PROXMOX_TOKEN_SECRET)=.' | sort -u; }
is_copy() {   # is_copy CTID CONF: 0 yes, 1 no, 2 it could not be read. Notes what that one has on record as claimed.
  local out mine theirs e k; mine="$(whose <<< "$env")"
  out="$(read_ct "$(conf_node "$2")" "$1" /opt/hyperprox/.env /opt/hyperprox/data/setup/bootstrap.json /opt/hyperprox/data/scheduler-key.pub)"
  [ "$(tail -1 <<< "$out")" = HPX-READ ] || return 2
  e="$(part 0 <<< "$out")"
  k="$(token_in <<< "$e")"; [ -z "$k" ] || claim "token $k"
  k="$(part 1 <<< "$out" | login_key_in)"; [ -z "$k" ] || claim "key $k"
  k="$(part 2 <<< "$out" | sched_key_in)"; [ -z "$k" ] || claim "key $k"
  k="$(part 1 <<< "$out" | wg_ct_in)"; [ -z "$k" ] || claim "wg $k"
  theirs="$(whose <<< "$e")"
  [ -n "$mine" ] && [ -n "$theirs" ] && grep -qxF -f <(printf '%s\n' "$mine") <<< "$theirs"
}

# Looks into every container of a node, by HyperProx's own files and not by its name or notes: "HPX n" or "DARK n" (it could not
# be looked into). One that is off is opened for it and closed again. Virtual machines cannot be looked into.
scan_node() {   # scan_node NODE, with the containers to pass over on standard input
  { look; printf 'skip=" %s "\n' "$(tr '\n' ' ')"; cat <<'S'
t='if [ -s "$0" ] || [ -s "$1" ]; then echo HPX; else echo NONE; fi'; e=/opt/hyperprox/.env; c=/opt/hyperprox/docker-compose.yml
for n in $(lim pct list | awk 'NR > 1 {print $1}'); do
  case "$skip" in *" $n "*) continue;; esac
  a=""
  if open_ct "$n"; then
    if [ "$up" = 1 ]; then a="$(lim pct exec "$n" -- sh -c "$t" "$e" "$c")"
    elif fe="$(inside "$n" "$e")" && fc="$(inside "$n" "$c")"; then a="$(lim sh -c "$t" "$fe" "$fc")"; fi
  fi
  close_ct
  case "$a" in HPX) echo "HPX $n";; NONE) ;; *) echo "DARK $n";; esac
done
echo HPX-SCANNED
S
  } | on_node "$1" 2>/dev/null
}

# ---- tokens -----------------------------------------------------------------
# Every API token as "user<TAB>name<TAB>comment", and every user as "user". root@pam is always there: a list without it is no list.
all_tokens() {
  pvesh get /access/users --full 1 --output-format json 2>/dev/null | json '
    exit 3 if ref $d ne "ARRAY" || !grep { ($_->{userid} // "") eq "root\@pam" } @$d;
    print "$_->{userid}\n" for @$d;
    for my $u (@$d) { for my $t (@{ $u->{tokens} // [] }) { my $c = $t->{comment} // ""; $c =~ s/\s+/ /g; print "$u->{userid}\t$t->{tokenid}\t$c\n" } }'
}
acl_of() { pveum acl list --output-format json 2>/dev/null | json "for (@\$d) { print \"\$_->{path}\t\$_->{roleid}\n\" if \$_->{ugid} eq '$1' }"; }
# Whether a token's comment says it was made for another container, install or run than this one.
# (Restored under a new number and the only HyperProx here, it is still this one while no container has the old number.)
names_other() {
  { [[ "$1" =~ \[container\ ([0-9]+)\] ]] && [ "${BASH_REMATCH[1]}" != "$CTID" ] && { [ -n "$other$dark" ] || conf_of "${BASH_REMATCH[1]}" >/dev/null; }; } || { [[ "$1" =~ \[install\ ([a-f0-9]+)\] ]] && [ "${BASH_REMATCH[1]}" != "$id" ]; } \
    || { [ -n "$mark" ] && [[ "$1" =~ \[(hyperprox-install-[a-f0-9]+)\] ]] && [ "${BASH_REMATCH[1]}" != "$mark" ]; }
}
# Its permission lines first: Proxmox keeps a deleted token's lines, and a later token of that name would inherit them.
remove_token() {   # user name
  local p r acl
  acl="$(acl_of "$1!$2")" || return 1
  while IFS=$'\t' read -r p r; do [ -z "$p" ] || pveum acl delete "$p" --tokens "$1!$2" --roles "$r" >/dev/null 2>&1; done <<< "$acl"
  pveum user token remove "$1" "$2" >/dev/null 2>&1
}

# ---- keys -------------------------------------------------------------------
# The lines of authorized_keys that are this install's: by its own record of its two keys, and by nothing else where there is
# one. Older versions leave only the container's number in the name, and HyperProx's address on the maintenance key. Both can
# have been another HyperProx's before (a freed number, a backup restored under a new one), so they count only while there is
# no other HyperProx (BY_NUMBER, BY_ADDRESS). One that another HyperProx has on record too is not its own. A line goes only if it is exactly one key, as HyperProx writes it. `kind` is
# mine | odd (ours is on it, but not alone or not as written) | gate (a maintenance key not known as its own) | old (a login
# key not known as its own; num is the number in its name) | theirs (another HyperProx has it on record). `body` is the key.
NL_KEY=""; SCHED_KEY=""; BY_NUMBER=1; BY_ADDRESS=1
keys_awk() {   # keys_awk ACTION: what to do with each line; `kind` holds the above
  awk -v ct="$CTID" -v ip="$ip" -v nk="$NL_KEY" -v sk="$SCHED_KEY" -v bn="$BY_NUMBER" -v ba="$BY_ADDRESS" -v gate="command=\"$GATE\"" -v claims=" $(sed -n 's/^key //p' <<< "$CLAIMS" | tr '\n' ' ')" '
    { body = match($0, /(ssh-[a-z0-9]+|ecdsa-sha2-[a-z0-9-]+|sk-[a-z0-9@.-]+) AAAA[A-Za-z0-9+\/=]+/) ? substr($0, RSTART, RLENGTH) : ""; sub(/^[^ ]+ /, "", body); kind = ""; exact = 0; one = $0; keys = gsub(/(ssh-[a-z0-9]+|ecdsa-sha2-[a-z0-9-]+|sk-[a-z0-9@.-]+) AAAA/, "", one)
      if (keys == 1) exact = /^ssh-ed25519 [A-Za-z0-9+\/=]+ hyperprox-ct[0-9]+$/ || (index($0, gate) > 0 && /^restrict,[^ ]* ssh-ed25519 [A-Za-z0-9+\/=]+ hyperprox-scheduler$/)
      login = (nk != "") ? (index($0, " " nk " ") > 0) : (bn == 1 && $NF == "hyperprox-ct" ct)
      isgate = index($0, gate) > 0
      sched = (sk != "") ? (index($0, " " sk " ") > 0) : (isgate && ba == 1 && ip != "" && index($0, "from=\"" ip "\"") > 0)
      if (/^[ \t]*#/) kind = ""
      else if (login) kind = (exact && !isgate) ? "mine" : "odd"
      else if (sched) kind = (exact && isgate) ? "mine" : "odd"
      else if (isgate) kind = (keys > 1) ? "odd" : "gate"
      else if ($NF ~ /hyperprox-ct[0-9]+$/ && keys > 1) kind = "odd"
      else if ($NF ~ /hyperprox-ct[0-9]+$/) { kind = "old"; num = $NF; sub(/^.*hyperprox-ct/, "", num) }
      if (kind != "" && kind != "odd" && index(claims, " " body " ") > 0) kind = "theirs" }
    '"$1" "$KEYS" 2>/dev/null
}
# Take those lines out. The cluster shares the file: a copy only root can read is kept in root's folder, the result is
# compared byte for byte, and put back if it is not exactly what it should be.
drop_keys() {
  local new
  KEYS_COPY="$PW_DIR/authorized_keys.before-hyperprox-uninstall-$(date +%Y%m%d-%H%M%S)"
  (umask 077; cat -- "$KEYS" > "$KEYS_COPY") 2>/dev/null && cmp -s -- "$KEYS" "$KEYS_COPY" || { rm -f -- "$KEYS_COPY"; KEYS_COPY=""; return 1; }
  new="$(mktemp)" && keys_awk 'kind != "mine" { print }' > "$new" || return 1
  cmp -s -- "$KEYS" "$KEYS_COPY" || { rm -f -- "$new"; return 1; }   # somebody changed it meanwhile
  cat -- "$new" 2>/dev/null > "$KEYS"
  if cmp -s -- "$new" "$KEYS"; then rm -f -- "$new"; return 0; fi
  rm -f -- "$new"; cat -- "$KEYS_COPY" 2>/dev/null > "$KEYS"
  cmp -s -- "$KEYS" "$KEYS_COPY" || say "  $KEYS could not be put back either. What was in it is in $KEYS_COPY: copy it back before you log out."
  return 1
}
KEYS_COPY=""

# ---- what is done on a node -------------------------------------------------
# Sent with a first line that sets what to remove: STEPS (the monitoring this install added) and SHARED (1: another HyperProx
# is on this cluster, so what the two would share stays) and MAINT (1: scheduled maintenance is this install's).
node_script() {
  cat <<'NODE'
set -u
R="${HPX_SYSROOT:-}"
did() { printf 'DID\t%s\n' "$1"; }
kept() { printf 'KEPT\t%s\n' "$1"; }
gone() { [ -e "$1" ] || return 0; if [ "$DRY" = 1 ]; then did "$1"; elif rm -rf -- "$1"; then did "$1"; else printf 'BAD\t%s\n' "$1"; fi; }
unit() {   # stop and delete a unit HyperProx wrote
  [ -e "$R/etc/systemd/system/$1" ] || return 0
  [ "$DRY" = 1 ] || systemctl disable --now "$1" >/dev/null 2>&1 || true
  gone "$R/etc/systemd/system/$1"; [ "$DRY" = 1 ] || systemctl daemon-reload >/dev/null 2>&1 || true
}
NXWAS="$R/etc/hyperprox/node-exporter-was"
installed() { dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q 'install ok installed'; }
pkg() {    # a package this install added: only if nothing else would go with it. Fails when it is still there afterwards.
  installed "$1" || return 0
  local sim; sim="$(LC_ALL=C apt-get -s -q purge "$1" 2>&1)" || { printf 'BAD\tpackage %s (apt does not work on this node: %s)\n' "$1" "$(grep -m1 '^E: ' <<< "$sim" | cut -c4-200)"; return 1; }
  if [ "$(grep -cE '^(Remv|Purg) ' <<< "$sim")" != 1 ] || grep -qE '^Inst ' <<< "$sim"; then kept "package $1 (other packages use it)"; return 1; fi
  [ "$DRY" = 1 ] || DEBIAN_FRONTEND=noninteractive apt-get -q -y purge "$1" </dev/null >/dev/null 2>&1 || { printf 'BAD\tpackage %s\n' "$1"; return 1; }
  did "package $1"
}
drive_health() {
  local undo="$R/usr/local/lib/hyperprox/drive-health-remove" out rc=0 args=()
  if [ -e "$R/etc/hyperprox/node-exporter-prior" ] || [ -e "$R/etc/hyperprox/node-exporter-installed" ]; then kept "drive health and temperature (another HyperProx watches this node)"; return 0; fi
  if [ ! -x "$undo" ]; then
    [ ! -e "$R/etc/systemd/system/hyperprox-drive-health.timer" ] || printf 'BAD\tdrive health and temperature (its undo script %s is missing)\n' "$undo"
    return 0
  fi
  [ "$DRY" = 0 ] || args=(--dry-run)
  # Its exit code counts too, and it must not read this script, which arrives on standard input.
  out="$("$undo" "${args[@]}" </dev/null 2>/dev/null)" || rc=$?
  grep -E $'^(DID|KEPT|BAD)\t' <<< "$out" || true
  # It ends with 1 when it says itself what could not go: counted once, not twice.
  [ "$rc" -eq 0 ] || grep -q $'^BAD\t' <<< "$out" || printf 'BAD\tdrive health and temperature (%s stopped with exit code %s)\n' "$undo" "$rc"
}
step() { case " $STEPS " in *" $1 "*) return 0;; esac; return 1; }
if [ "$SHARED" = 0 ]; then
  # Its AMD drop-in repeats the unit's command: it goes before the package does, and the exporter goes back to its own.
  if step amd-gpu-metrics; then
    for f in "$R"/etc/systemd/system/*.service.d/hyperprox-amd-gpu.conf; do
      [ -e "$f" ] || continue
      d="$(dirname "$f")"; gone "$f"; [ "$DRY" = 1 ] && continue
      rmdir "$d" 2>/dev/null || true; systemctl daemon-reload >/dev/null 2>&1 || true; systemctl restart "$(basename "$d" .d)" >/dev/null 2>&1 || true
    done
  fi
  # Drive health brings its own undo, which knows all its files. It goes before the exporter whose folder it writes in.
  if step drive-health; then drive_health; fi
  if step node-exporter; then
    # A HyperProx elsewhere (Clusters) may have taken it over since: its record says so.
    if [ -e "$R/etc/hyperprox/node-exporter-prior" ] || [ -e "$R/etc/hyperprox/node-exporter-installed" ]; then kept "node_exporter (another HyperProx watches this node with it)"
    elif grep -qx installed=no "$NXWAS" 2>/dev/null; then
      # Its record goes last: without it the next run would not know that the package may go.
      if pkg prometheus-node-exporter; then gone "$R/etc/default/prometheus-node-exporter.hyperprox-orig"; gone "$NXWAS"; fi
    elif grep -qx installed=yes "$NXWAS" 2>/dev/null; then
      # It was there before, and off: HyperProx only switched it on.
      if [ "$DRY" = 0 ]; then
        grep -qx enabled=yes "$NXWAS" || systemctl disable prometheus-node-exporter >/dev/null 2>&1 || true
        grep -qx active=yes "$NXWAS" || systemctl stop prometheus-node-exporter >/dev/null 2>&1 || true
      fi
      kept "package prometheus-node-exporter (it was here before HyperProx, switched off; it is switched off again)"; gone "$NXWAS"
    elif installed prometheus-node-exporter; then
      kept "package prometheus-node-exporter (an earlier version added it or only switched it on, and did not keep which. If nothing else reads this node's figures: apt purge prometheus-node-exporter)"
    fi
  fi
  if step rapl && [ -e "$R/etc/udev/rules.d/99-hyperprox-rapl.rules" ]; then
    gone "$R/etc/udev/rules.d/99-hyperprox-rapl.rules"
    if [ "$DRY" = 0 ]; then
      udevadm control --reload-rules >/dev/null 2>&1 || true
      for f in "$R"/sys/class/powercap/*/energy_uj; do [ -e "$f" ] && chmod o-r "$f" 2>/dev/null; done
    fi
  fi
  if step intel-gpu-exporter; then
    unit hyperprox-intel-gpu-exporter.service; gone "$R/usr/local/lib/hyperprox/intel-gpu-exporter.py"
    if [ -e "$R/etc/hyperprox/intel-gpu-tools-added" ]; then if pkg intel-gpu-tools; then gone "$R/etc/hyperprox/intel-gpu-tools-added"; fi
    elif installed intel-gpu-tools; then kept "package intel-gpu-tools (HyperProx may have added it. If you do not use intel_gpu_top: apt purge intel-gpu-tools)"; fi
    # On a node with Docker it is a container with full rights. Ours carries a label; an older one, or somebody else's, does not.
    if command -v docker >/dev/null 2>&1 && c="$(docker ps -aq --filter name='^/?intel-gpu-exporter$' 2>/dev/null)" && [ -n "$c" ]; then
      if [ -z "$(docker ps -aq --filter name='^/?intel-gpu-exporter$' --filter label=dev.hyperprox.added=1 2>/dev/null)" ]; then
        kept "Docker container intel-gpu-exporter, which runs with full rights (nothing on it says HyperProx made it. If you did not: docker rm -f intel-gpu-exporter)"
      elif [ "$DRY" = 1 ] || docker rm -f intel-gpu-exporter >/dev/null 2>&1; then did "Docker container intel-gpu-exporter"
      else printf 'BAD\tDocker container intel-gpu-exporter\n'; fi
    fi
  fi
  if step nvidia-gpu-exporter; then unit hyperprox-nvidia-gpu-exporter.service; for f in "$R"/usr/local/lib/hyperprox/nvidia_gpu_exporter-*; do gone "$f"; done; fi
  # The maintenance gate and what it keeps: one per cluster, and no other HyperProx uses it.
  for f in "$R/usr/local/lib/hyperprox/maint-gate" "$R/usr/local/lib/hyperprox/maint-gate.json" "$R/etc/hyperprox/maint-policy" \
           "$R/var/lib/hyperprox-gate" "$R/var/lib/hyperprox-gate-backups" "$R/var/lib/hyperprox-updates"; do
    if [ "$MAINT" = 1 ]; then gone "$f"; elif [ -e "$f" ]; then kept "$f (scheduled maintenance; nothing says it is this HyperProx's. If no other one uses it: rm -r $f)"; fi
  done
  if [ "$DRY" = 0 ]; then for d in "$R/usr/local/lib/hyperprox" "$R/etc/hyperprox" "$R/var/lib/hyperprox"; do rmdir "$d" 2>/dev/null || true; done; fi
fi
if step igpu-access; then kept "built-in graphics open to containers (undo: Settings in HyperProx, or delete /etc/udev/rules.d/99-hyperprox-igpu.rules and restart the node)"; fi
# Anything else with HyperProx's name on it: from a newer version, another HyperProx, or not finished. Never guessed at, never hidden.
known() {
  case "${1#"$R"}" in
    /usr/local/lib/hyperprox/maint-gate|/usr/local/lib/hyperprox/maint-gate.json|/usr/local/lib/hyperprox/intel-gpu-exporter.py|/usr/local/lib/hyperprox/nvidia_gpu_exporter-*) ;;
    /etc/hyperprox/maint-policy|/etc/hyperprox/node-exporter-prior|/etc/hyperprox/node-exporter-installed|/etc/hyperprox/node-exporter-was|/etc/hyperprox/intel-gpu-tools-added) ;;
    /var/lib/hyperprox-gate|/var/lib/hyperprox-gate-backups|/var/lib/hyperprox-updates) ;;
    /usr/local/lib/hyperprox/drive-health.py|/usr/local/lib/hyperprox/drive-health-remove|/etc/hyperprox/drive-health-dir|/etc/hyperprox/smartmontools-added) ;;
    /etc/systemd/system/hyperprox-drive-health.service|/etc/systemd/system/hyperprox-drive-health.timer|/var/lib/hyperprox-drives) ;;
    /etc/udev/rules.d/99-hyperprox-rapl.rules|/etc/udev/rules.d/99-hyperprox-igpu.rules) ;;
    /etc/systemd/system/hyperprox-intel-gpu-exporter.service|/etc/systemd/system/hyperprox-nvidia-gpu-exporter.service|/etc/systemd/system/*.service.d/hyperprox-amd-gpu.conf) ;;
    *) return 1;;
  esac
}
for f in "$R"/usr/local/lib/hyperprox/* "$R"/usr/local/bin/*hyperprox* "$R"/usr/local/sbin/*hyperprox* "$R"/etc/hyperprox/* "$R"/var/lib/*hyperprox* "$R"/var/lib/hyperprox/* \
         "$R"/etc/systemd/system/*hyperprox* "$R"/etc/systemd/system/*.d/*hyperprox* "$R"/etc/udev/rules.d/*hyperprox* "$R"/etc/cron.d/*hyperprox* \
         "$R"/etc/modprobe.d/*hyperprox* "$R"/etc/modules-load.d/*hyperprox* "$R"/etc/sysctl.d/*hyperprox* "$R"/etc/apt/*.d/*hyperprox*; do
  { [ -e "$f" ] || [ -L "$f" ]; } && ! known "$f" && [ "$f" != "$R/var/lib/hyperprox" ] && kept "$f (named after HyperProx, but this uninstaller does not know it. If nothing uses it: rm -r $f)"
done
# Known, but nothing says this install added it (its record is missing, or it belongs to another HyperProx).
if [ "$SHARED" = 0 ]; then
  if ! step node-exporter && installed prometheus-node-exporter; then
    kept "package prometheus-node-exporter (nothing says this install added it. If nothing else reads this node's figures: apt purge prometheus-node-exporter)"
  fi
  for f in "$R"/etc/systemd/system/hyperprox-*-gpu-exporter.service "$R"/etc/systemd/system/hyperprox-drive-health.timer "$R"/etc/udev/rules.d/99-hyperprox-rapl.rules "$R"/etc/systemd/system/*.service.d/hyperprox-amd-gpu.conf; do
    [ -e "$f" ] || continue
    case "$f" in *intel-gpu*) s=intel-gpu-exporter;; *nvidia-gpu*) s=nvidia-gpu-exporter;; *drive-health*) s=drive-health;; *rapl*) s=rapl;; *) s=amd-gpu-metrics;; esac
    step "$s" || kept "$f (HyperProx's, but not added by this install as far as its record says. If no other one uses it: rm $f, then restart the node)"
  done
fi
echo HPX-NODE-DONE
NODE
}

main() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) DRY=1; shift;;
      --vmid) CTID="${2:-}"; [[ "$CTID" =~ ^[1-9][0-9]{2,8}$ ]] || die "--vmid takes a container number, such as 105."; shift 2;;
      --address) ADDR="${2:-}"; [[ "$ADDR" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "--address takes HyperProx's IPv4 address."; shift 2;;
      --install-id) ID_ARG="${2:-}"; [[ "$ID_ARG" =~ ^[a-f0-9]{8}$ ]] || die "--install-id takes the 8 characters 'hyperprox uninstall' printed."; shift 2;;
      --added) ADDED="${2:-}"; [[ "$ADDED" =~ ^[A-Za-z0-9.-]+:[a-z-]+(,[A-Za-z0-9.-]+:[a-z-]+)*$ ]] || die "--added takes the list 'hyperprox uninstall' printed."; shift 2;;
      --leave-maintenance-key) LEAVE_GATE=1; shift;;
      -y|--yes) YES=1; shift;;
      -h|--help) usage; exit 0;;
      *) die "Unknown option: $1 (try --help)";;
    esac
  done
  command -v pveversion >/dev/null 2>&1 || die "This runs on a Proxmox node, not inside HyperProx's container. In Proxmox open the node, then Shell, and run it there."
  [ "$(id -u)" -eq 0 ] || die "This must run as root. Put sudo before bash: ... | sudo bash"
  THIS_NODE=""; [ -L "$PVE_ETC/local" ] && THIS_NODE="$(basename "$(readlink -f "$PVE_ETC/local")")"
  [ -n "$THIS_NODE" ] || THIS_NODE="$(hostname -s)"

  # ---- the cluster, read before anything else: no answer or an odd one stops here -------------
  local list alltok
  quorate || { [ $? -eq 4 ] && die "This cluster has no quorum (too few of its nodes answer), so nothing can be removed from it now. Nothing was changed. Start the missing nodes and run this again."
    die "Proxmox did not say how this cluster is doing (pvesh get /cluster/status). Nothing was changed. Try again in a minute."; }
  list="$(nodes)" && grep -q "^$THIS_NODE"$'\t' <<< "$list" || die "Proxmox did not give the list of this cluster's nodes (pvesh get /nodes). Nothing was changed. Try again in a minute."
  alltok="$(all_tokens)" || die "Proxmox did not give the list of users and API tokens (pvesh get /access/users --full 1). Nothing was changed. Try again in a minute."
  if { [ -e "$KEYS" ] || [ -L "$KEYS" ]; } && ! cat -- "$KEYS" >/dev/null 2>&1; then die "$KEYS could not be read. Nothing was changed."; fi

  # ---- which HyperProx ------------------------------------------------------
  local looking="Looking into the containers on each node; this can take a minute."
  node_on() { grep -qx "$1"$'\t'online <<< "$list"; }
  local all conf="" host ip made=0 other wg="" f env="" rec="" work="" id steps="" what out
  all="$(hyperprox_cts)"; CT_RUNS=0
  if [ -n "$ADDR" ]; then
    [ -z "$CTID" ] || die "Use --vmid or --address, not both."
    for f in $all; do [ "$(conf_ip "$(conf_of "$f")")" != "$ADDR" ] || die "$ADDR is container $f here. To remove that one, use --vmid $f. Nothing was changed."; done
    say "$looking"
    ip="$ADDR"; id="$ID_ARG"; host=""; CTID=none; what="the HyperProx at $ip"; env="${ID_ARG:+HYPERPROX_INSTALL_ID=$ID_ARG}"
  else
  [ -z "$ID_ARG$ADDED" ] || die "--install-id and --added go with --address."
  if [ -z "$CTID" ]; then
    [ -n "$all" ] || die "No container here carries bootstrap.sh's mark, so nothing was removed. If you made HyperProx's container yourself, name it: --vmid N (that container itself is then left for you to delete)."
    [ "$(wc -l <<< "$all")" -eq 1 ] || die "There is more than one HyperProx here: containers $(paste -sd' ' <<< "$all"). Say which with --vmid."
    CTID="$all"
  fi
  conf="$(conf_of "$CTID")" || die "There is no container $CTID in this cluster."
  f="$(conf_node "$conf")"
  [ "$f" = "$THIS_NODE" ] || node_on "$f" || die "Container $CTID is on node $f, which is off or out of reach. Start node $f first, then run this there. Nothing was changed."
  [ "$f" = "$THIS_NODE" ] || die "Container $CTID is on node $f. Run this there."
  host="$(conf_get "$conf" hostname)"; is_ours "$conf" && made=1
  pct status "$CTID" 2>/dev/null | grep -q running && CT_RUNS=1
  trap 'exit 130' INT TERM HUP
  ip="$(conf_ip "$conf")"; [ -n "$ip" ] || [ "$CT_RUNS" -eq 0 ] || ip="$(pct exec "$CTID" -- hostname -I 2>/dev/null </dev/null | awk '{print $1}')"
  say "$looking"
  # What is in it says which tokens and node files are its own. Without that nothing may go, the container least of all.
  out="$(read_ct "$THIS_NODE" "$CTID" /opt/hyperprox/{.env,data/setup/bootstrap.json,data/setup/node-work.txt,data/scheduler-key.pub} '?/var/lib/tailscale/tailscaled.state')"
  case "$(tail -1 <<< "$out")" in
    HPX-READ) ;;
    HPX-SHUT) die "Container $CTID is off and could not be opened to read what HyperProx did. Nothing was changed. If Proxmox shows it as locked (mounted), run: pct unmount $CTID   Otherwise start it, and run this again.";;
    HPX-UNREAD) die "What HyperProx wrote down in container $CTID could not be read. Nothing was changed. Restart the container and run this again.";;
    *) die "Container $CTID could not be read, so there is no telling what is HyperProx's. Nothing was changed. Start it (or restart it) and run this again.";;
  esac
  env="$(part 0 <<< "$out")"; rec="$(part 1 <<< "$out")"; work="$(part 2 <<< "$out")"; SCHED_KEY="$(part 3 <<< "$out")"
  [ -z "$(part 4 <<< "$out")" ] || LEFT+=("its machine in your Tailscale network: remove it at https://login.tailscale.com/admin/machines")
  SCHED_KEY="$(sched_key_in <<< "$SCHED_KEY")"; NL_KEY="$(login_key_in <<< "$rec")"
  [ "$made" -eq 1 ] || [ -n "$env" ] || die "Container $CTID ($host) does not hold a HyperProx, so nothing was removed."
  id="$(sed -n 's/^HYPERPROX_INSTALL_ID=//p' <<< "$env" | tr -cd 'a-f0-9' | head -c 8)"; what="HyperProx in container $CTID ($host${ip:+, $ip}) on $THIS_NODE"
  fi

  # ---- another HyperProx on this cluster ------------------------------------
  # A copy lives on the same tokens and keys, so they stay. Looked for among HyperProx's containers and any of the same name.
  local copies="" c mytok mark="" dark="" unfinished=0 bare=0
  mytok="$(token_in <<< "$env")"
  [ -z "$conf" ] || mark="$(run_mark "$conf")"
  [ -z "$mark" ] && [ -n "$env$ADDR" ] || unfinished=1
  other="$(grep -vx "$CTID" <<< "$all" | tr '\n' ' ')"; other="${other% }"
  local n st scan=""
  while IFS=$'\t' read -r n st; do
    f="$([ "$st" = online ] && printf '%s\n' "$CTID" | scan_node "$n")"
    if grep -qx HPX-SCANNED <<< "$f"; then scan+="$f"$'\n'
    else for f in "$PVE_ETC/nodes/$n"/lxc/*.conf; do [ -f "$f" ] && scan+="DARK $(basename "$f" .conf)"$'\n'; done; fi
  done <<< "$list"
  while read -r k c; do
    [[ "$k" == HPX || "$k" == DARK ]] && [ "$c" != "$CTID" ] && f="$(conf_of "$c")" || continue
    n=0; if [ "$k" = HPX ]; then is_copy "$c" "$f" || n=$?; else n=2; fi
    if [ "$n" -eq 0 ]; then copies="${copies:+$copies, }$c"
    elif [ "$k" = DARK ] && ! grep -qx "$c" <<< "$all" && { [ -z "$host" ] || [ "$(conf_get "$f" hostname)" != "$host" ]; }; then dark="${dark:+$dark, }$c"
    elif [ "$n" -eq 1 ] || [ "$unfinished" -eq 1 ]; then grep -qx "$c" <<< "$all" || other="${other:+$other, }container $c"
    else
      c="Container $c on node $(conf_node "$f") may be a copy of this HyperProx, using the same tokens and keys, and it could not be read"
      node_on "$(conf_node "$f")" || die "$c, because that node is off or out of reach. Nothing was changed. Start node $(conf_node "$f") and run this again."
      die "$c. Nothing was changed. Start that container and run this again."
    fi
  done <<< "$scan"
  [ -z "$dark" ] || LEFT+=("container $dark could not be looked into (switched off and locked, a template, or on a node that does not answer), so it is not known whether a HyperProx is in there")
  [ -z "$copies" ] || other="${other:+$other, }container $copies with this one's tokens and keys"
  if [ -r "$KEYS" ]; then
    while IFS= read -r f; do [ "$f" != "$CTID" ] && conf_of "$f" >/dev/null && other="${other:+$other, }container $f"; done \
      < <(keys_awk 'kind == "old" {print num}' | sort -un | grep -vxF -f <(printf '%s\n' "$all"))
    # An older version says nothing of its maintenance key but the address it had. With another HyperProx here that key is left
    # and named; without one it is most likely its own, so its record is needed first.
    if [ -z "$SCHED_KEY$other$ADDR" ] && [ -n "$env" ] && [ "$LEAVE_GATE" -eq 0 ] && [ "$(keys_awk 'kind == "gate" {n++} END {print n + 0}')" -gt 0 ]; then
      c="If you know that key is another HyperProx's, add --leave-maintenance-key."
      [ -n "$ip" ] || die "Container $CTID is off and gets its address by DHCP, so there is no telling whether the scheduled-maintenance key in $KEYS is its own. Nothing was changed. Start the container and run this again. $c"
      die "The scheduled-maintenance key in $KEYS is for another address than $ip, where HyperProx is now. If its address changed, that key is its own, but this older version kept no record of it. Nothing was changed. Update HyperProx, sign in to it once, and run this again. $c"
    fi
    [ "$(keys_awk 'kind == "gate" {n++} END {print n + 0}')" -eq 0 ] || other="${other:+$other, }one that runs scheduled maintenance here"
    [ "$unfinished" -eq 1 ] || [ "$(keys_awk 'kind == "old" && num == ct {n++} END {print n + 0}')" -eq 0 ] || other="${other:+$other, }one whose login key also has the number $CTID"
  fi
  # An install that never finished had no maintenance key yet, and its number may have been another one's.
  [ "$unfinished" -eq 0 ] || { BY_NUMBER=0; BY_ADDRESS=0; }
  # An unfinished install beside anything that is, or may be, another HyperProx loses its container and nothing else.
  if [ "$unfinished" -eq 1 ] && [ -n "$other$dark" ]; then bare=1; mark=""; id=""; mytok=""; NL_KEY=""; SCHED_KEY=""; BY_NUMBER=0; BY_ADDRESS=0; fi
  [ -z "$dark" ] || BY_NUMBER=0
  if [ -n "$other" ]; then BY_NUMBER=0; [ -n "$ADDR" ] || BY_ADDRESS=0; claim "user $SCHED_USER"; fi

  # ---- the plan -------------------------------------------------------------
  # Tokens: the one on record in .env; or its install id, or this run's mark, in the token's comment. The container's number
  # proves nothing: another one may have had it before. A token you made yourself (its comment is not HyperProx's) stays.
  local tokens=() u n t sched=0 maint=0 proved text gone_if="If no other HyperProx uses it, remove it"
  [ -z "$copies" ] || LEFT+=("this HyperProx's API tokens, SSH keys and maintenance key: container $copies is a copy of it and would stop working without them")
  while IFS=$'\t' read -r u n c; do
    [ -n "$n" ] || continue; proved=0
    if [ "$u!$n" = "$mytok" ]; then [[ "$c" == HyperProx* ]] || { [ -z "$c" ] && [[ "$n" == hyperprox* ]]; } && proved=1
    elif [ -z "$mytok" ]; then { [ -n "$id" ] && [[ "$c" == *"[install $id]"* ]]; } || { [ -n "$mark" ] && [[ "$c" == *"[$mark]"* ]]; } && proved=1; fi
    names_other "$c" && proved=0
    ours "$proved" "token $u!$n" && tokens+=("$u"$'\t'"$n")
  done <<< "$alltok"
  # Its read-only metrics token names the main one in its comment.
  for t in "${tokens[@]}"; do
    while IFS=$'\t' read -r u n c; do [[ "$c" == *"[exporter for ${t%%$'\t'*}!${t#*$'\t'}]"* ]] && ! printf '%s\n' "${tokens[@]}" | grep -qxF -- "$u"$'\t'"$n" && ours 1 "token $u!$n" && tokens+=("$u"$'\t'"$n"); done <<< "$alltok"
  done
  while IFS=$'\t' read -r u n c; do
    [ -n "$n" ] && [[ "$n" == hyperprox* || "$u" == hyperprox* || "$u!$n" == "$mytok" ]] || continue
    [ "$u" != "$SCHED_USER" ] || continue
    for t in "${tokens[@]}"; do [ "$t" = "$u"$'\t'"$n" ] && continue 2; done
    if [ "$u" = hyperprox@pve ]; then LEFT+=("API token ${u}!${n}: a HyperProx elsewhere may manage this server with it")
    elif [ -n "$copies" ]; then :   # said above
    elif claimed "token $u!$n" || { [[ "$c" =~ \[exporter\ for\ ([^]]+)\] ]] && claimed "token ${BASH_REMATCH[1]}"; }; then LEFT+=("API token ${u}!${n}: another HyperProx here has it on record and uses it")
    else
      text="API token ${u}!${n}: nothing says it is this one's."
      grep -q $'\tAdministrator$' <<< "$(acl_of "$u!$n")" && text+=" It has full administrator rights."
      stays "$text $gone_if under Datacenter > Permissions > API Tokens, or with: pveum user token remove $u $n"
    fi
  done <<< "$alltok"

  # Scheduled maintenance (its Proxmox user, and the gate on each node) is this one's if the maintenance key is.
  [ -z "$SCHED_KEY" ] && [ "$(keys_awk 'kind == "mine" && isgate {n++} END {print n + 0}')" -eq 0 ] || maint=1
  if grep -qxF "$SCHED_USER" <<< "$alltok" && [ -z "$copies" ]; then
    if ours "$maint" "user $SCHED_USER"; then sched=1
    else stays "Proxmox user $SCHED_USER with its token, and role $SCHED_ROLE (scheduled maintenance): nothing says they are this one's. $gone_if with: pveum user delete $SCHED_USER; pveum role delete $SCHED_ROLE"; fi
  fi

  # What bootstrap.sh recorded as done (not "already there") on each node, as "node<TAB>step"; then what the setup wizard and
  # the Setup checklist added later, by their own record.
  steps="$(json '
    my %s = ("Health monitoring","node-exporter","Drive health and temperature","drive-health","Power monitoring","rapl","Intel GPU monitoring","intel-gpu-exporter","NVIDIA GPU monitoring","nvidia-gpu-exporter","AMD GPU monitoring","amd-gpu-metrics","Built-in graphics for containers","igpu-access");
    for (@{ $d->{results} // [] }) { print "$_->{node}\t$s{$_->{label}}\n" if $_->{status} eq "done" && $s{$_->{label}} }' <<< "$rec")"
  steps="$({ printf '%s\n' "$steps"; tr -d '\r' <<< "$work" | tr ' ' '\t'; tr ',:' '\n\t' <<< "$ADDED"; } | grep -E $'^[A-Za-z0-9.-]+\t[a-z-]+$' | sort -u)"

  if [ "$made" -eq 1 ] && [ -z "$rec$work" ]; then
    LEFT+=("monitoring on the nodes: this install has no record of what it added there (it did not finish?), so nothing was assumed")
  fi
  # Its WireGuard container: the number on record and the WireGuard mark, or this run's mark while the install is unfinished.
  # Its name proves nothing. Any other one that no HyperProx has on record is named, and so is its own on another node.
  if [ "$made" -eq 1 ]; then
    t="$(wg_ct_in <<< "$rec")"; [ "$bare" -eq 0 ] || t=""
    for f in "$PVE_ETC"/nodes/*/lxc/*.conf; do
      c="$(basename "$f" .conf)"; [ -f "$f" ] && [ "$c" != "$CTID" ] || continue
      proved=0; n="$(conf_node "$f")"
      if conf_desc "$f" | grep -q "^${WG_MARK}"; then [ "$c" = "$t" ] && proved=1
      elif u="$(run_mark "$f")" && [[ "$(conf_get "$f" hostname)" == *-wg ]]; then [ "$u" = "$mark" ] && proved=1
      else continue; fi
      if ours "$proved" "wg $c"; then
        if [ "$n" = "$THIS_NODE" ]; then wg="$c"; else stays "container $c on node $n, its WireGuard server. Remove it there: pct shutdown $c; pct destroy $c --purge"; fi
      elif [ "$proved" -eq 1 ] || ! claimed "wg $c"; then
        stays "container $c on node $n, a WireGuard server: nothing says it is this one's alone. If no other HyperProx uses it, remove it there: pct shutdown $c; pct destroy $c --purge"
      fi
    done
  fi

  # Held while HyperProx restarts a node, so that two never go at once. One left behind would block the next HyperProx.
  local lock="$PVE_ETC/priv/hyperprox-reboot.lock"
  [ -e "$lock" ] || lock=""
  if [ -n "$lock" ] && ! ours "$maint" "user $SCHED_USER"; then LEFT+=("$lock: the mark that a node is being restarted, maybe by another HyperProx. If none is, it blocks the next restart: rm -r $lock"); lock=""; fi

  local keys_n=0 k v e
  if [ -r "$KEYS" ]; then
    [ -n "$copies" ] || keys_n="$(keys_awk 'kind == "mine" {n++} END {print n + 0}')"
    while read -r f n; do
      text="Look at it, and remove it by hand"; [ "$n" -le 1 ] || text="Remove only the part from its last 'ssh-ed25519' on; anything before that is another key"
      LEFT+=("line $f of $KEYS: HyperProx's key is on it, but not alone or not as HyperProx wrote it. $text")
    done < <(keys_awk 'kind == "odd" {print NR, keys}')
    # (With another HyperProx here, the login key of a container that is there is that one's.)
    while read -r k f e v; do
      [ -z "$copies" ] || continue
      # The command takes out every line with that key on it, so it is given only when that is this one line, and that line is
      # exactly as HyperProx writes it.
      if [ "$e" = 1 ] && [ "$(grep -cF -- "$v" "$KEYS")" -eq 1 ]; then text="with: sed -i --follow-symlinks '\\|$v|d' $KEYS"; else text="by hand, after a look at that line: it is not exactly as HyperProx writes it, or its key is on another line too"; fi
      if [ "$k" = theirs ]; then LEFT+=("an SSH key in $KEYS that another HyperProx here has on record and uses")
      elif [ "$k" = gate ]; then stays "a scheduled-maintenance key in $KEYS (hyperprox-scheduler): nothing says it is this one's. $gone_if $text"
      elif [ "$f" != "$CTID" ] && conf_of "$f" >/dev/null; then LEFT+=("the SSH key hyperprox-ct$f in $KEYS: that is container $f's")
      else stays "the SSH key hyperprox-ct$f in $KEYS, a full root login: nothing says it is this one's$([ "$f" = "$CTID" ] || echo ", and there is no container $f"). $gone_if $text"; fi
    done < <(keys_awk 'kind == "gate" || kind == "old" || kind == "theirs" {print kind, (kind == "old" ? num : "-"), exact, body}')
  fi

  # ---- each node: look first ------------------------------------------------
  local node st shared=0; [ -z "$other" ] && [ "$bare" -eq 0 ] || shared=1
  node_do() { { printf 'DRY=%s; SHARED=%s; MAINT=%s; STEPS=%q\n' "$1" "$shared" "$maint" "$(awk -F'\t' -v n="$2" '$1 == n {printf "%s ", $2}' <<< "$steps")"; node_script; } | on_node "$2" 2>/dev/null; }
  while IFS=$'\t' read -r node st; do
    [ -n "$node" ] || continue
    if [ "$st" != online ] || ! out="$(node_do 1 "$node" </dev/null)" || ! grep -q HPX-NODE-DONE <<< "$out"; then
      if [ "$st" = online ]; then
        LEFT+=("node $node is on, but root cannot log in to it from here over SSH, so nothing on it was looked at")
        UNREACHED="Node $node is on, but root cannot log in to it from here. Nothing was changed. Make this work first: ssh $node   (if its SSH is on another port, put that in /root/.ssh/config: Host $node $(node_ip "$node"), then Port N), and run this again."
      else
        LEFT+=("node $node could not be reached, so nothing on it was looked at. Run this again when it is back, before the container is deleted")
        UNREACHED="Not every node answers: node $node is off or out of reach. Nothing was changed. Start that node and run this again. (Only if that machine is gone for good: take it out of the cluster first.)"
      fi
      continue
    fi
    while IFS=$'\t' read -r k v; do case "$k" in DID) PLAN+=("on $node: $v");; KEPT) LEFT+=("on $node: $v");; BAD) LEFT+=("on $node, needs a look: $v");; esac; done <<< "$out"
  done <<< "$list"

  # ---- show it --------------------------------------------------------------
  say ""
  say "${what^}"
  say ""
  say "$([ "$DRY" -eq 1 ] && echo 'Would be removed:' || echo 'Will be removed:')"
  if [ "$made" -eq 1 ]; then say "  - container $CTID with everything in it: settings, history and the password vault"
  elif [ "$CTID" != none ]; then LEFT+=("container $CTID: you made it, not bootstrap.sh. Delete it in Proxmox when you no longer need what is in it"); fi
  [ -z "$wg" ] || say "  - container $wg, its WireGuard server"
  for t in "${tokens[@]}"; do say "  - API token ${t%%$'\t'*}!${t#*$'\t'} and its permissions"; done
  [ "$sched" -eq 0 ] || say "  - Proxmox user $SCHED_USER and role $SCHED_ROLE (scheduled maintenance)"
  [ "$keys_n" -eq 0 ] || say "  - $keys_n SSH key line$([ "$keys_n" -eq 1 ] || echo s) of its own in $KEYS"
  [ ! -e "$PW_DIR/hyperprox-$CTID.txt" ] || say "  - $PW_DIR/hyperprox-$CTID.txt (the container's root password)"
  [ -z "$lock" ] || say "  - $lock (its mark that a node is being restarted)"
  for t in "${PLAN[@]}"; do say "  - $t"; done
  f=0; [ ! -r "$KEYS" ] || f="$(awk '$NF ~ /^hyperprox-(deck|xfer):/ {n++} END {print n + 0}' "$KEYS")"
  [ "$f" -eq 0 ] || LEFT+=("$f SSH key line(s) of a HyperProx elsewhere that manages this server (hyperprox-deck, hyperprox-xfer)")
  [ -z "$other" ] || LEFT+=("what it shares with another HyperProx on this cluster ($other): monitoring and the maintenance gate on the nodes. Removing the last HyperProx here names what is left of them, with the commands")
  [ -n "$other" ] || [ "$bare" -eq 0 ] || LEFT+=("monitoring and the maintenance gate on the nodes: container $dark could be another HyperProx that uses them")
  [ "$made" -eq 0 ] || LEFT+=("the Debian template the container was made from (it can serve other containers; it is under CT Templates on your storage)")
  LEFT+=("backups of the container, and everything you made with HyperProx: guests, DNS records, proxy hosts, firewall rules")
  LEFT+=("servers added under Clusters: remove HyperProx's keys there (lines with hyperprox-deck or hyperprox-xfer in root's authorized_keys)")
  say ""; say "Left as it is:"
  for t in "${LEFT[@]}"; do say "  - $t"; done
  say ""
  if [ "$DRY" -eq 1 ]; then say "Dry run: nothing was changed."; exit 0; fi

  # The container is the proof of what is whose: with a node out of reach it must stay, or that node could never be cleaned.
  [ -z "${UNREACHED:-}" ] || die "$UNREACHED"
  if [ "$YES" -ne 1 ]; then
    local a=""
    { exec 3< "${HPX_TTY:-/dev/tty}"; } 2>/dev/null || die "There is nobody to ask. Nothing was changed. Run it in a terminal, or add -y to go ahead without asking."
    [ "$made" -eq 0 ] || say "This cannot be undone. The vault goes too: export what you still need first."
    local word="$CTID"; [ "$word" != none ] || word="$ip"
    printf 'Type %s to remove this HyperProx, or anything else to stop: ' "$word"
    IFS= read -r a <&3 || a=""
    [ "$a" = "$word" ] || { say ""; say "Stopped. Nothing was changed."; exit 1; }
  fi

  # ---- do it: HyperProx off first, the container last -------------------------
  if [ "$CT_RUNS" -eq 1 ] && [ "$made" -eq 1 ]; then
    if pct shutdown "$CTID" --forceStop 1 --timeout 60 >/dev/null 2>&1; then ok "Container $CTID is off"; else die "Could not switch container $CTID off (is it managed by HA? Remove it there first). Nothing else was changed."; fi
  fi
  while IFS=$'\t' read -r node st; do
    [ -n "$node" ] || continue
    out="$(node_do 0 "$node" </dev/null)"
    grep -q HPX-NODE-DONE <<< "$out" || { bad "$node stopped answering part-way"; continue; }
    if grep -q '^BAD' <<< "$out"; then bad "$node: could not remove $(sed -n 's/^BAD\t//p' <<< "$out" | tr '\n' ' ')"
    elif grep -q '^DID' <<< "$out"; then ok "$node: cleaned"; fi
  done <<< "$list"
  [ -z "$lock" ] || { rm -rf -- "$lock" && ok "Removed $lock"; } || bad "Could not remove $lock"
  if [ "$sched" -eq 1 ]; then
    while IFS=$'\t' read -r u n c; do [ "$u" = "$SCHED_USER" ] && remove_token "$u" "$n"; done <<< "$alltok"
    pveum acl delete / --users "$SCHED_USER" --roles "$SCHED_ROLE" >/dev/null 2>&1
    if pveum user delete "$SCHED_USER" >/dev/null 2>&1; then ok "Removed Proxmox user $SCHED_USER"; else bad "Could not remove Proxmox user $SCHED_USER"; fi
    pveum role delete "$SCHED_ROLE" >/dev/null 2>&1 || true
  fi
  for t in "${tokens[@]}"; do
    if remove_token "${t%%$'\t'*}" "${t#*$'\t'}"; then ok "Removed API token ${t%%$'\t'*}!${t#*$'\t'}"; else bad "Could not remove API token ${t%%$'\t'*}!${t#*$'\t'}"; fi
  done
  # The keys go last, and only when all else is gone: for an older version they are the proof that a second run needs.
  if [ "$keys_n" -gt 0 ] && [ "$FAILED" -eq 0 ]; then
    if drop_keys; then ok "Removed its SSH keys. The file as it was, readable by root only: $KEYS_COPY"
    else bad "Could not change $KEYS; it is as it was"; fi
  fi
  if [ "$FAILED" -ne 0 ]; then
    say ""; die "Something could not be removed (above).$([ "$made" -eq 0 ] || echo " Container $CTID was kept, switched off.") Run this again to finish."
  fi
  if [ -n "$wg" ]; then
    pct shutdown "$wg" --forceStop 1 --timeout 30 >/dev/null 2>&1
    if pct destroy "$wg" --purge >/dev/null 2>&1; then ok "Removed container $wg"; else bad "Could not remove container $wg"; fi
  fi
  if [ "$made" -eq 1 ]; then
    if pct destroy "$CTID" --purge >/dev/null 2>&1; then ok "Removed container $CTID"; rm -f -- "$PW_DIR/hyperprox-$CTID.txt"
    else bad "Could not remove container $CTID (a snapshot, a lock or protection?): pct destroy $CTID --purge says why"; fi
  fi
  say ""
  [ "$FAILED" -eq 0 ] || exit 1
  if [ "$CTID" = none ]; then text="What was proved to be this HyperProx's on the nodes is removed."
  elif [ "$made" -eq 0 ]; then text="What this HyperProx had on the nodes is removed. Container $CTID itself is still there and running or stopped as it was: you made it, so deleting it is up to you."
  elif [ -n "$copies" ]; then text="Container $CTID is removed. Its tokens, keys and maintenance gate are still in use by container $copies, so they stay."
  elif [ "${#STAYS[@]}" -gt 0 ]; then text="Container $CTID is removed."
  else text="HyperProx is removed. To install it again: https://github.com/hyperprox/hyperprox#quick-install"; fi
  say "$text"
  [ "${#STAYS[@]}" -gt 0 ] || return 0
  say ""; say "Still there, and still giving access to this cluster:"
  for t in "${STAYS[@]}"; do say "  - $t"; done
}

main "$@"
