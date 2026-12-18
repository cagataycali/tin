#!/bin/sh
# sh bench/experiments/tinc/time.sh [tinc] : the native compiler on its own source, next to tin on Node: wall time and
# peak memory of check, build (wasm) and fmt --check, 3 runs each (macOS /usr/bin/time -l). Without an argument it
# builds tinc from this checkout first (about 40 s).
set -e
root=$(cd "$(dirname "$0")/../../.." && pwd); t=$(mktemp -d)
tinc=$1
if [ -z "$tinc" ]; then tinc=$t/tinc; "$root/bin/tin" build --native "$root/compiler/tinc.tin" -o "$tinc" >/dev/null; "$tinc" version >/dev/null; fi
cd "$root"
one() {
  label=$1; shift
  for i in 1 2 3; do /usr/bin/time -l "$@" >/dev/null 2>"$t/time" || true; awk '/ real/ { r = $1 } /maximum resident/ { m = $1 } END { printf "%s %s\n", r, m }' "$t/time"; done | sort -n | sed -n 2p | awk -v l="$label" '{ printf "%-18s %6.2f s  %6.0f MB\n", l, $1, $2 / 1048576 }'
}
echo "$(uname -m) $(date -u +%Y-%m-%dT%H:%MZ) load $(sysctl -n vm.loadavg) $(pmset -g batt | head -1 | sed 's/.*from //')"
one "tinc check" "$tinc" check compiler/tinc.tin
one "tin check (Node)" ./bin/tin check compiler/tinc.tin
one "tinc build" "$tinc" build compiler/tinc.tin -o "$t/a.wasm"
one "tin build (Node)" ./bin/tin build compiler/tinc.tin -o "$t/b.wasm"
cmp "$t/a.wasm" "$t/b.wasm" && echo "tinc and tin built the same bytes"
one "tinc fmt --check" "$tinc" fmt --check compiler/check.tin
one "tin fmt (Node)" ./bin/tin fmt --check compiler/check.tin
rm -rf "$t"
