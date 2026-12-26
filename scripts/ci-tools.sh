# Sourced by checks that need jq or fakeroot: `. scripts/ci-tools.sh jq fakeroot` puts each one on PATH. The machine's own
# copy is used when there is one. Otherwise a pinned, checksummed copy is downloaded into .ci-tools/ (cached in CI): jq's
# own standalone build, which runs on any distribution, and Debian's packages for fakeroot. Nothing is installed on the
# machine and nothing runs as root.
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
  local dir
  case "$1" in
    jq)
      dir="$_ci_tools_dir/jq-1.8.2"
      if [ ! -e "$dir/ready" ]; then
        mkdir -p "$dir" &&
        curl -fsSL --retry 2 -o "$dir/jq" https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-linux-amd64 &&
        echo "b1c22172dd303f3be49e935aa56aa48a8b7a46e0bc838b4997d3bb451495870f  $dir/jq" | sha256sum -c - >/dev/null &&
        chmod +x "$dir/jq" && touch "$dir/ready" || return 1
      fi
      # A function, exported, so that the scripts a test starts have it too, whatever they do to PATH.
      export _CI_JQ="$dir/jq"
      jq() { "$_CI_JQ" "$@"; }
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
