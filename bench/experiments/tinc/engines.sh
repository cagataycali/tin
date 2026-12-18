#!/bin/sh
# sh bench/experiments/tinc/engines.sh : how fast a Tin program starts and runs without a C compiler, measured with the
# engines inside wasmtime (its optimising JIT, its baseline JIT Winch, its interpreter Pulley) and wabt's wasm-interp
# (hello only: it is far slower), next to the native executable. Whole-process wall time, compile included; median of 3.
set -e
root=$(cd "$(dirname "$0")/../../.." && pwd); t=$(mktemp -d); W=${WASMTIME:-$HOME/.wasmtime/bin/wasmtime}
now() { perl -MTime::HiRes=time -e 'printf "%.4f", time'; }
med() { for i in 1 2 3; do s=$(now); "$@" >/dev/null 2>&1 || { echo failed; return; }; e=$(now); echo "($e - $s) * 1000" | bc; done | sort -n | sed -n 2p; }
echo "$(uname -m) $(date -u +%Y-%m-%dT%H:%MZ) load $(sysctl -n vm.loadavg) $($W --version)"
echo "ms: program | native | wasmtime (cranelift) | winch | pulley | wasm bytes"
for p in hello fib spectral sieve words json; do
  "$root/bin/tin" build --target wasi "$root/bench/programs/$p/main.tin" -o $t/$p.wasm >/dev/null
  "$root/bin/tin" build --native "$root/bench/programs/$p/main.tin" -o $t/$p >/dev/null
  $t/$p >/dev/null
  echo "$p | $(med $t/$p) | $(med $W run -C cache=n $t/$p.wasm) | $(med $W run -C cache=n -C compiler=winch $t/$p.wasm) | $(med $W run -C cache=n --target pulley64 $t/$p.wasm) | $(wc -c < $t/$p.wasm | tr -d ' ')"
done
if [ -x "$HOME/.tin/wabt-1.0.42/bin/wasm-interp" ]; then echo "wasm bytes of hello under WASI: $(wc -c < $t/hello.wasm | tr -d ' '); wasmtime binary $(wc -c < $W | tr -d ' ') bytes"; fi
rm -rf $t
