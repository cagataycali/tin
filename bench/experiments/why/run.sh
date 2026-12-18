#!/bin/sh
# The experiments behind the "why" notes on /docs/bench: where native Tin is behind Rust, what explains it.
#   sh bench/experiments/why/run.sh        (needs rustc, cc, and a built tin; writes to a temp dir)
# - spectral-i32.rs: bench/programs/spectral/main.rs with a(i, j) in i32 and -C overflow-checks=on, i.e. Rust with
#   Tin's int semantics (32-bit, every + - * checked). Compare with Rust as benchmarked (usize, release: wrapping).
# - nbody-layout.c: Tin-semantics nbody in C (every index bounds-checked, float[] = {ptr,len}); MODE=0 all arrays in
#   one linear memory as wasm2c sees them, MODE=1 separate restrict buffers: equal speed, so sharing one memory is not
#   the cost. nbody-inline.c: the same arrays inline at constant offsets with their length (5) known, still checked:
#   C/Rust speed. So the gap is that Tin's arrays carry a run-time length, not wasm or bounds checks.
set -e
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../../.." && pwd); t=$(mktemp -d)
rustc -C opt-level=3 -o $t/spectral-rs "$root/bench/programs/spectral/main.rs"
rustc -C opt-level=3 -C overflow-checks=on -o $t/spectral-rs-i32-checked "$here/spectral-i32.rs"
"$root/bin/tin" build --native "$root/bench/programs/spectral/main.tin" -o $t/spectral-tin >/dev/null
rustc -C opt-level=3 -o $t/nbody-rs "$root/bench/programs/nbody/main.rs"
cc -O3 -DMODE=0 -o $t/nbody-c-one-memory "$here/nbody-layout.c" -lm
cc -O3 -DMODE=1 -o $t/nbody-c-restrict "$here/nbody-layout.c" -lm
cc -O3 -o $t/nbody-c-inline "$here/nbody-inline.c" -lm
"$root/bin/tin" build --native "$root/bench/programs/nbody/main.tin" -o $t/nbody-tin >/dev/null
for p in spectral nbody; do for x in $t/$p-*; do printf '%s: ' "$(basename $x)"; $x | tail -1; done; done
node "$here/time.mjs" 11 8 $t/spectral-tin $t/spectral-rs $t/spectral-rs-i32-checked
node "$here/time.mjs" 11 8 $t/nbody-tin $t/nbody-rs $t/nbody-c-one-memory $t/nbody-c-restrict $t/nbody-c-inline
