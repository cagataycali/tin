#!/bin/sh
# sh bench/experiments/tinc/editrun.sh <tinc> [<tinc>...] : the edit-run loop of native tin. For each compiler: hello
# edited and run 5 times (median wall time, each run a new build with the runtime already cached), the first run with an
# empty cache, a cached run, and the same loop of a larger program (bench/programs/words); then the run time of the
# executables `run` makes for four bench programs next to those `build --native` makes (what the faster build costs).
set -e
root=$(cd "$(dirname "$0")/../../.." && pwd)
now() { perl -MTime::HiRes=time -e 'printf "%.4f", time'; }
timed() { s=$(now); "$@" >/dev/null; e=$(now); echo "$e - $s" | bc; }
median() { sort -n | awk '{ a[NR] = $1 } END { print a[int((NR + 1) / 2)] }'; }
echo "$(uname -m) $(date -u +%Y-%m-%dT%H:%MZ) load $(sysctl -n vm.loadavg) $(pmset -g batt | head -1 | sed 's/.*from //')"
for tinc in "$@"; do
  t=$(mktemp -d); export TIN_CACHE=$t/cache
  echo "== $tinc"
  echo 'fn main() { print("hello 0") }' > $t/h.tin
  printf 'first run, empty cache  %s s\n' "$(timed "$tinc" run $t/h.tin)"
  printf 'edit-run hello          %s s (median of 5)\n' "$(for i in 1 2 3 4 5; do echo "fn main() { print(\"hello $i\") }" > $t/h.tin; timed "$tinc" run $t/h.tin; done | median)"
  printf 'cached run              %s s\n' "$(timed "$tinc" run $t/h.tin)"
  printf 'edit-run words          %s s (median of 3)\n' "$(for i in 1 2 3; do { cat "$root/bench/programs/words/main.tin"; echo "fn unused$i() {}"; } > $t/w.tin; timed "$tinc" run $t/w.tin; done | median)"
  for p in fib spectral nbody words; do
    "$tinc" run "$root/bench/programs/$p/main.tin" >/dev/null
    exe=$(ls -t "$TIN_CACHE"/run/* | head -1)
    "$tinc" build "$root/bench/programs/$p/main.tin" --native -o $t/$p >/dev/null
    $t/$p >/dev/null; "$exe" >/dev/null
    a=$(for i in 1 2 3 4 5 6 7; do timed "$exe"; done | median)
    b=$(for i in 1 2 3 4 5 6 7; do timed $t/$p; done | median)
    printf '%-9s the program tin run made %s s, the one build --native made %s s\n' $p "$a" "$b"
  done
  rm -rf $t
done
