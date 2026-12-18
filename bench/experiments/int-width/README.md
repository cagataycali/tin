# Should `int` be 64-bit?

Each program is here twice: `*32.tin` uses `int` (32-bit, today's default) and `*64.tin` uses `i64`, which is
what a 64-bit `int` would compile to. Same algorithm, same output (the script checks). Run:

```sh
node bench/experiments/int-width/run.mjs --n=7
```

Result on the dev machine (Apple M-series, Node 26, 2026-11-15, n=7, in-process median, peak RSS; load 2.6):

| program | int (32-bit) | i64 | time | peak RSS |
|---|---|---|---|---|
| fib (calls + adds) | 31.3 ms, 59.9 MB | 32.5 ms, 60.0 MB | +3.9% | +0.2% |
| sort (2M-element int array) | 222.4 ms, 92.2 MB | 236.9 ms, 123.4 MB | +6.5% | **+33.8%** |
| loop (50M mul/add/mod) | 165.9 ms, 60.5 MB | 158.8 ms, 60.4 MB | −4.3% | −0.2% |

Arithmetic costs about the same at either width (wasm has both). Arrays of ints cost twice the memory, and the
sort row shows it: +34% peak RSS and +6.5% time from moving twice the bytes. That is above the 5% budget, so
`int` stays 32-bit and `i64` is there when a value outgrows it (DESIGN.md, "Types").
