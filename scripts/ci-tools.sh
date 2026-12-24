# Sourced by checks that need jq or fakeroot: `. scripts/ci-tools.sh jq fakeroot` puts each one on PATH. The machine's own
# copy is used when there is one. Otherwise the Debian packages are downloaded at a pinned, checksummed version and
# unpacked into .ci-tools/ (cached in CI). Nothing is installed on the machine and nothing runs as root.
# Fails, rather than letting a test skip itself, when a tool cannot be had.
_ci_tools_dir="${CI_TOOLS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.ci-tools}"
_ci_snapshot="https://snapshot.debian.org/archive"

_ci_deb() {  # _ci_deb <unpack dir> <pool path> <sha256>
  local dir="$1" pool="$2" sum="$3" tmp url
  tmp="$(mktemp -d)"
  for url in "https://deb.debian.org/debian/$pool" "$_ci_snapshot/debian/20261220T000000Z/$pool" "$_ci_snapshot/debian-security/20261220T000000Z/$pool"; do
    if curl -fsSL --retry 2 -o "$tmp/p.deb" "$url" && echo "$sum  $tmp/p.deb" | sha256sum -c - >/dev/null 2>&1; then
      mkdir -p "$dir" && dpkg-deb -x "$tmp/p.deb" "$dir"
      local rc=$?; rm -rf "$tmp"; return "$rc"
    fi
  done
  rm -rf "$tmp"; echo "could not download $pool with the right checksum" >&2; return 1
}

_ci_tool() {
  command -v "$1" >/dev/null 2>&1 && return 0
  [ "$(uname -m)" = x86_64 ] || { echo "$1 is not installed, and the pinned copy is for x86_64 only" >&2; return 1; }
  local lib=usr/lib/x86_64-linux-gnu dir
  case "$1" in
    jq)
      dir="$_ci_tools_dir/jq-1.7.1-6+deb13u4"
      if [ ! -e "$dir/ready" ]; then
        _ci_deb "$dir" pool/main/j/jq/jq_1.7.1-6+deb13u4_amd64.deb 7350392f700e20e46b7ae174a57f54e4ea106dd559753646d629b4e618bf2bff &&
        _ci_deb "$dir" pool/main/j/jq/libjq1_1.7.1-6+deb13u4_amd64.deb 70bb2cbd66d5ada4349067ae9f61d0560b3b359d4203f2c051ca5773153ae0ba &&
        _ci_deb "$dir" pool/main/libo/libonig/libonig5_6.9.9-1+b1_amd64.deb 3abee130696244050500bcc7870e3b4cb82ddd87149ece3fd55010c3d4e1d18c &&
        touch "$dir/ready" || return 1
      fi
      # A function, so that only jq sees these libraries; exported, so that the scripts a test starts have it too.
      export _CI_JQ="$dir/usr/bin/jq" _CI_JQ_LIB="$dir/$lib"
      jq() { LD_LIBRARY_PATH="$_CI_JQ_LIB" "$_CI_JQ" "$@"; }
      export -f jq ;;
    fakeroot)
      dir="$_ci_tools_dir/fakeroot-1.37.1.1-1"
      if [ ! -e "$dir/ready" ]; then
        _ci_deb "$dir" pool/main/f/fakeroot/fakeroot_1.37.1.1-1_amd64.deb df17a351eaac7168ac56c197abf0d015ae34fc9dbba0c1d507a76409034311de &&
        _ci_deb "$dir" pool/main/f/fakeroot/libfakeroot_1.37.1.1-1_amd64.deb 9fe004890f90884c23c24c4fb7eaf5afd55b0b79f3bc05c498a9f54191098a81 &&
        touch "$dir/ready" || return 1
      fi
      export _CI_FAKEROOT="$dir"
      fakeroot() { "$_CI_FAKEROOT/usr/bin/fakeroot-sysv" -l "$_CI_FAKEROOT/usr/lib/x86_64-linux-gnu/libfakeroot/libfakeroot-sysv.so" -f "$_CI_FAKEROOT/usr/bin/faked-sysv" -- "$@"; }
      export -f fakeroot ;;
    *) echo "ci-tools.sh does not know $1" >&2; return 1 ;;
  esac
}

for _t in "$@"; do
  _ci_tool "$_t" && case "$_t" in fakeroot) fakeroot true;; *) "$_t" --version;; esac >/dev/null 2>&1 || { echo "FAIL  $_t is needed and could not be set up" >&2; exit 1; }
done
unset _t
