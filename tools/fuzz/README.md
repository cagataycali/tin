# Differential fuzzer

`gen.mjs` makes a random, terminating Tin program per seed (int/i64/float/bool/string expressions with edge
literals, shifts, bit ops, match with guards, closures, arrays, for/loop/break, top-level fns).
`run.mjs` runs each one four ways and compares status + stdout + the first panic line:

- `tin run` (JS host) — the reference
- `tin build --native` → executable
- `tin build --target wasi` → `wasmtime run`
- `tinc build --target wasi` (self-hosted compiler): must give the same bytes; if not, its output is run too
- `tin check` vs `tinc check` status

    PATH=~/.local/node/bin:$PATH            # Node >= 24
    tin build compiler/tinc.tin --native -o /tmp/tin-fuzz/tinc
    node tools/fuzz/run.mjs 1 100 [--no-native] [--tinc path] [--out /tmp/tin-fuzz/out]

Mismatches land in `<out>/seed-N/{p.tin,legs.json}`. WASI integer traps (division by zero, MIN / -1) are
reported by wasmtime with exit 134 — a documented difference (docs/ref/cli, "Differences from tin run") —
so they are mapped to tin run's words. Minimized findings are pinned in tests/fuzz-diff.test.ts.
