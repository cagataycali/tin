#!/bin/sh
# sh bench/experiments/plan/whatif.sh fib spectral ... : instructions and cycles of each program's native build as it
# is, with the overflow checks assumed away, the bounds checks, both, and with the checks rewritten as C builtins.
# Only for finding where time goes: the variants are not Tin (they drop safety) and nothing here is shipped.
set -e
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../../.." && pwd); t=$(mktemp -d)
for p in "$@"; do
  src=$root/bench/programs/$p/main.tin
  CC=$here/cc.sh KEEP=$t "$root/bin/tin" build --native "$src" -o $t/$p >/dev/null
  node "$here/names.mjs" "$src" $t/tin.wasm > $t/names
  ix() { for n in "$@"; do awk -v n="$n" '$2 == n { printf "%s ", $1 }' $t/names; done; }
  ovf=$(ix __overflow __overflow_at); oob=$(ix __oob __oob_at)
  sh "$here/count.sh" "$p as built" $t/$p
  for v in no-overflow no-bounds neither builtins; do
    case $v in no-overflow) s="$ovf"; e=strip-checks.py;; no-bounds) s="$oob"; e=strip-checks.py;; neither) s="$ovf $oob"; e=strip-checks.py;; builtins) s=""; e=builtin-overflow.py;; esac
    STRIP="$s" STRIPLOG=$t/n CC=$here/cc.sh EDIT=$here/$e "$root/bin/tin" build --native "$src" -o $t/$p-$v >/dev/null
    [ "$($t/$p-$v)" = "$($t/$p)" ] || echo "OUTPUT DIFFERS: $p $v"
    sh "$here/count.sh" "$p $v ($(cat $t/n) sites)" $t/$p-$v
  done
  if [ -f "$root/bench/programs/$p/main.rs" ]; then rustc -C opt-level=3 -o $t/$p-rs "$root/bench/programs/$p/main.rs"; sh "$here/count.sh" "$p rust" $t/$p-rs; fi
done
rm -rf $t
