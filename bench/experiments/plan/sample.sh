#!/bin/sh
# sh bench/experiments/plan/sample.sh agent [runs] : macOS `sample` of the native build, self time by Tin function.
set -e
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../../.." && pwd); t=$(mktemp -d)
src=$root/bench/programs/$1/main.tin
CC=$here/cc.sh KEEP=$t "$root/bin/tin" build --native "$src" -o $t/bin >/dev/null
node "$here/names.mjs" "$src" $t/tin.wasm > $t/names
i=0; while [ $i -lt ${2:-6} ]; do $t/bin >/dev/null & p=$!; sample $p 1 1 -mayDie -file $t/s >/dev/null 2>&1; wait $p; sed -n '/Sort by top of stack/,/Binary Images/p' $t/s >> $t/all; i=$((i+1)); done
awk 'NR==FNR { name["w2c_tin_f" $1] = $2 " " $3; next }
  $NF ~ /^[0-9]+$/ && !/ulock|dyld|mach_msg|workq|pthread_join/ { k = ($1 in name) ? name[$1] : $1; c[k] += $NF; sum += $NF }
  END { for (k in c) printf "%5.1f%% %s\n", 100 * c[k] / sum, k; printf "samples %d\n", sum > "/dev/stderr" }' $t/names $t/all | sort -rn | head -24
rm -rf $t
