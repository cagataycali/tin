# Running a Tin program right after install, without a C compiler: a design note (nothing here is implemented)

Today native `tin run` turns the program into C with wabt's `wasm2c` and compiles it with the system C compiler. On a
machine with neither, nothing runs. `tinc` itself already produces a complete WASI module (`--target wasi`, byte for byte
as `tin build`) in about 0.1 s for a small program, so the question is only what executes that module.

## Measured: engines that could execute the module

`sh bench/experiments/tinc/engines.sh`, 2026-11-28 01:26Z, M5 Pro, **on battery at load 7–8: indicative only**, whole
process including the engine compiling the module, median of 3, milliseconds; every run exited successfully (outputs
were not compared). "wasmtime" is Cranelift (its optimising JIT); Winch is its baseline JIT; Pulley its interpreter.

| program | native (cc -O3) | wasmtime | Winch | Pulley |
|---|--:|--:|--:|--:|
| hello | 13 | 26 | 20 | 26 |
| fib | 54 | 105 | 167 | 1161 |
| spectral | 40 | 79 | 350 | 1462 |
| sieve | 46 | 62 | 148 | 518 |
| words | 79 | 129 | 357 | 2271 |
| json | 132 | 196 | 484 | 3757 |

So an optimising JIT runs these within 1.35× to 2× of the native executable, compile time included; the baseline JIT
within 1.5× to 9×; the interpreter 2× to 36×. Sizes on disk: wasmtime 56.8 MB, `tinc` 8.5 MB, wabt `wasm2c` 1.7 MB,
`wasm-interp` 1.5 MB. Apple's command line tools, which a C compiler needs on macOS, take over 1 GB (Xcode here).

## Options

| option | speed | size added | platforms | safety: same traps and capabilities | effort |
|---|---|---|---|---|---|
| A. Run the WASI module with a downloaded, pinned `wasmtime` | measured above (1.35–2×) | 57 MB download | macOS, Linux, Windows; arm64, x64 | the sandbox the WASI target already has; panics print as under `wasmtime` today (the tests compare them) | days: installer fetches it by checksum; `tin run` falls back to it |
| B. Link Wasmtime's C library into `tin`, with the Host ABI as host functions | as A | tens of MB (not measured) | as A | as A, plus the host code `--native` uses | weeks: bind about 60 imports, build and ship per platform |
| C. An interpreter inside `tin` (Pulley, wasm3, WAMR, or one written in Tin) | Pulley 2–36× slower (measured); others not measured | small for the C ones (not measured here) | anywhere C runs | an interpreter must trap exactly as the compiled forms do: a second engine to keep honest | weeks for an embedded C one; months for one in Tin |
| D. Our own native code generator (Tin IR → arm64/x64) | unknown; a first one is usually in Winch's class | none | each instruction set and object format by hand; macOS needs signed executable memory | a miscompile is a safety bug: overflow, bounds and trap behaviour must be re-proved on our own backend | many months |
| E. Ship TinyCC to compile the C | not measured; unoptimised C (our -O0 builds recurse less deeply) | small | its arm64 macOS support is the open question (not verified) | wasm2c's output needs compiler features TinyCC may lack (not verified); still needs `wasm2c` | weeks, with unknowns first |

## What is missing under WASI

A WASI module cannot do what the native Host ABI does: network (`fetch`, `http`, servers, WebSockets, TCP, UDP),
SQLite, the mesh, voice and audio, real robot worlds. `tinc` already says which at build time (`src/wasi-imports.ts`).
Option A therefore runs programs that compute, print, read and write files and use the offline mock model; agents with
real models and servers still need a C compiler (or option B).

## Recommendation

**A first, B when it matters.** A is days of work, adds no engine of our own to keep correct, and gives most newcomers a
working `tin run` with nothing else installed: first programs and the tutorials use the mock model. `tin run` should
use the C compiler when one is there (faster programs, every feature) and otherwise run the module with the pinned
`wasmtime`, saying once which of the two it did and what the fallback cannot do. If real-model agents must also work out
of the box, move to B, which keeps the same engine and adds the host functions.

Not recommended: D (a second safety-critical backend) and an interpreter in Tin (the slowest path with the most work).

Before building A: confirm the same output and panic text on every learn chapter under `wasmtime`, and measure first-run
time on a quiet machine on Linux x64 as well.
