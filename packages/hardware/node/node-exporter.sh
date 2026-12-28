# node_exporter: CPU, memory, disk and network figures for this node, on port 9100.
if on="$(hp_only_on 9100)"; then hp_result skipped "node_exporter runs here already but answers only on $on: another HyperProx watches this node over a private link, or someone set it that way. It was left as it is"; fi
if hp_answers 9100 '^node_exporter_build_info' 2>/dev/null; then hp_result already "node_exporter already answers on port 9100"; fi
had=1; hp_installed prometheus-node-exporter || had=0
# Another program on the port: node_exporter could never start beside it, so nothing is installed.
if [ "$had" = 0 ] && by="$(hp_port_user 9100)"; then hp_result skipped "port 9100 is used by another program here${by:+ ($by)}, so nothing was installed. Free the port, then add health monitoring from Settings, Setup checklist"; fi
# How it was before, kept on the node: the uninstall takes the package away only if this step brought it, and otherwise puts
# the service back as it was. A second run must not take its own work for the earlier state.
was="$R/etc/hyperprox/node-exporter-was"
yn() { if "$@" >/dev/null 2>&1; then echo yes; else echo no; fi; }
kept=1; [ "$had" = 1 ] && [ -f "$was" ] || { kept=0; mkdir -p "$R/etc/hyperprox" && printf 'installed=%s\nenabled=%s\nactive=%s\n' "$([ "$had" = 1 ] && echo yes || echo no)" \
  "$(yn systemctl is-enabled --quiet prometheus-node-exporter)" "$(yn systemctl is-active --quiet prometheus-node-exporter)" > "$was" || hp_result failed "could not write $was, so nothing was changed"; }
# When it does not work, it goes back to that: a package nobody asked for would stay behind, or a service somebody had off.
nx_undo() {
  if [ "$had" = 0 ]; then apt-get -q -y purge prometheus-node-exporter </dev/null >/dev/null 2>&1 || true
  else
    grep -qx enabled=yes "$was" || systemctl disable prometheus-node-exporter >/dev/null 2>&1 || true
    grep -qx active=yes "$was" || systemctl stop prometheus-node-exporter >/dev/null 2>&1 || true
  fi
  [ "$kept" = 1 ] || { rm -f "$was"; rmdir "$R/etc/hyperprox" 2>/dev/null || true; }
}
hp_has curl || hp_safe_apt_install curl >/dev/null || { nx_undo; hp_result failed "curl is missing and could not be added"; }
if ! why="$(hp_safe_apt_install prometheus-node-exporter)"; then nx_undo; hp_result failed "$why"; fi
systemctl enable --now prometheus-node-exporter >/dev/null 2>&1 || { why="$(journalctl -u prometheus-node-exporter -n 5 -o cat --no-pager 2>/dev/null | grep -m1 -iE 'err|fail')"; nx_undo; hp_result failed "node_exporter would not start${why:+: ${why:0:200}}"; }
hp_answers 9100 '^node_exporter_build_info' || { nx_undo; hp_result failed "node_exporter started, but nothing answers on port 9100"; }
if [ "$had" = 1 ]; then hp_result done "it was installed already, but not running: switched on, and answering on port 9100"; fi
hp_result done "installed and answering on port 9100"
