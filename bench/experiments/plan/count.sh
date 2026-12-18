#!/bin/sh
# count.sh label executable : instructions retired and cycles (macOS /usr/bin/time -l), the run with the median cycles of 5.
# Instruction counts barely move with load; cycles do, by a few percent to tens of percent on a busy machine.
t=$(mktemp)
for i in 1 2 3 4 5; do /usr/bin/time -l "$2" >/dev/null 2>"$t"; awk '/instructions retired/{i=$1} /cycles elapsed/{c=$1} END{print i, c}' "$t"; done | sort -k2 -n | sed -n 3p | awk -v l="$1" '{printf "%-32s instr=%.0fM cycles=%.0fM\n", l, $1/1e6, $2/1e6}'
rm -f "$t"
