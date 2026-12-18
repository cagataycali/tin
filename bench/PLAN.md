# Toward Rust: the performance plan

Goal: native Tin as fast as Rust on these programs, with Tin's semantics unchanged (same output and panics on every
host, every overflow and bounds check kept). This file says where the time goes today, what to do about it, and what
this approach cannot reach. It is a working document: gains marked "estimate" are not measurements.

## The gaps

Whole-process medians from `results/2026-11-27T2312Z-darwin-m5-pro.json` (Tin `09f2fb4f`, Apple M5 Pro), in ms.
"Rust, checks on" is the same `main.rs` built with `-C overflow-checks=on`: Rust paying for what Tin always does.

| program | Tin native | Rust | Rust, checks on | Tin / Rust | Tin / Rust, checks on |
|---|--:|--:|--:|--:|--:|
| agent | 407.6 | 31.6 | 31.7 | 12.9 | 12.9 |
| sortby | 159.8 | 34.8 | 36.2 | 4.59 | 4.41 |
| fib | 41.5 | 25.5 | 37.0 | 1.63 | 1.12 |
| nbody | 21.7 | 14.3 | 13.7 | 1.52 | 1.58 |
| spectral | 24.9 | 17.5 | 17.8 | 1.42 | 1.40 |
| words | 53.3 | 45.1 | 45.6 | 1.18 | 1.17 |
| sieve | 23.5 | 20.1 | 20.2 | 1.17 | 1.16 |
| fannkuch | 133.6 | 130.7 | 132.8 | 1.02 | 1.01 |
| mandelbrot | 43.9 | 45.8 | 44.8 | 0.96 | 0.98 |
| hello | 3.6 | 3.9 | 3.5 | 0.92 | 1.03 |
| sort (radix in Tin) | 28.3 | 34.8 | 36.7 | 0.81 | 0.77 |
| trees | 115.9 | 284.2 | 302.5 | 0.41 | 0.38 |

No Rust version (the standard library has neither): json 96.4 against Zig 52.1 and Bun 39.5; regex 50.0 against Go
39.9 and Bun 21.2.

## How it was measured

- Instructions and cycles: `/usr/bin/time -l`, the median-cycle run of 5 (`experiments/plan/count.sh`). Taken on
  2026-11-27 while other builds ran (load 7 to 27): instruction counts are steady, cycles move by up to a quarter, so
  read cycle figures as approximate. No wall-time claim is made from them.
- Where the time is: macOS `sample` on the native executable, self time by Tin function
  (`sh bench/experiments/plan/sample.sh agent`).
- What a check costs: `sh bench/experiments/plan/whatif.sh spectral` edits the C that wasm2c wrote so the C compiler
  may assume a check never fires, or rewrites the check as `__builtin_*_overflow`, and counts again. Those variants
  are not Tin and are never shipped; every one printed the same output.

| program (native) | Tin instr / cycles | Rust instr / cycles | no overflow checks | no bounds checks | neither |
|---|---|---|---|---|---|
| fib | 1029M / 182M | 462M / 106M | 569M / 149M | none to remove | 570M / 152M |
| spectral | 783M / 119M | 298M / 69M | 411M / 73M | 782M / 120M | 373M / 72M |
| nbody | 651M / 92M | 137M / 51M | 649M / 86M | 438M / 82M | 437M / 79M |
| sieve | 439M / 114M | 274M / 86M | 399M / 110M | 381M / 113M | 333M / 107M |
| fannkuch | 2195M / 585M | 1086M / 569M | 2137M / 574M | 1666M / 561M | 1638M / 564M |
| mandelbrot | 369M / 186M | 369M / 187M | 366M / 187M | none to remove | 366M / 182M |

## The compiler itself and the edit-run loop

Native `tinc` on `compiler/tinc.tin`, 2026-11-27 (`sh bench/experiments/tinc/time.sh`; M5 Pro; load and power noted
because they were not quiet):

| | before | after | tin on Node |
|---|--:|--:|--:|
| check, s | 3.33 | 1.46 (battery, load 2.5); 1.60 (AC, load 6.6) | 3.08; 3.40 |
| build, s | 3.71 (load 4–6) | 1.67 (load 6.6) | 3.26 |
| check peak memory, MB | 1357 | 616 | ~820 |
| build peak memory, MB | 1578 | 853 | ~840 |

Causes found: a closure that captured the whole checker (copied per call); the taint passes recomputing per analysis;
whole-context copies to read one flag; a source copy per `{...}` hole; syntax trees kept alive through checking; empty
arrays allocating an item block. Memory is still far from 300 MB: what remains is the tree and IR in small
power-of-two blocks (finer size classes, or moving instead of copying into constructors).

Edit-run (`sh bench/experiments/tinc/editrun.sh`; AC, load 3.5–8):

| `tinc run`, seconds | before | after |
|---|--:|--:|
| hello edited, run | 1.00 | 0.40 |
| words edited, run | 1.21 | 0.52 |
| first run, empty cache | 1.02 | 0.68 |
| nothing changed | 0.06 | 0.06 |

The cost: the program `tinc run` makes (-O1) takes more cycles than the one `build --native` makes on spectral (+39%),
sieve (+23%), words (+13%) and json (+6%). Under 0.3 s is not reached: what remains is the front end (about 0.1 s),
`cc --version`, `wasm2c`, the slowest part's compile, the link and macOS checking a new executable. Options without a C
compiler at all: `RUN-WITHOUT-CC.md`.

## The work, in order

### 1. agent (12.9×, and slower than `tin run`)

Instructions: Tin 11,294M, Rust 790M (before any change below), so it is work, not stalls.
Self time (`sample`): allocation 28%, freeing Json trees 12% + their tuples 6%, `string.byteAt` 11%,
`__tin_strlen16` 5%, memmove 8%, string compare 6%, string and Json copies 11%. About half of the `byteAt` calls come
from the mock's token count (`__tin_strlen16`, `__tin_jlen16`), which walks messages byte by byte; the rest is JSON
parsing.

| step | change | expected (estimate) | risk |
|---|---|---|---|
| A1 | count the JSON length in the standard library with raw loads instead of `byteAt` per byte | 5–10% | low: the token numbers must stay identical |
| A2 | keep the agent's state as a value between questions instead of writing and parsing it as JSON each time | 15–20% | medium: `save`/`restore`, errors that roll back |
| A3 | typed messages in the loop instead of Json trees | up to 2–3× | high: a rewrite shared with the model providers |

Not reachable by A1–A2: Rust's loop. Its history is enums; ours is the wire format.

### 2. sortby (4.6×)

Instructions: Tin 2,331M, Rust 444M. Replacing the comparator's table call (`call_indirect`, which the C compiler
cannot inline) with a direct call in the generated C: 1,434M instructions (−38%), cycles 748M → 643M (−14%). Tin is
level with C `qsort` and Zig here; Rust is ahead because its comparator is inlined into a sort built from branchless
steps.

| step | change | expected | risk |
|---|---|---|---|
| S1 | when the closure passed to a function is known at compile time, compile that instance with a direct call (every backend gains) | about −14% cycles (measured upper bound of the call alone), more if inlining follows | medium: a new pass in `tin` and `tinc` |
| S2 | branchless merge step in `__raw_msort`: the same comparisons in the same order | unmeasured | low–medium |
| S3 | a different algorithm (small sorting networks, as Rust) | large | not allowed as is: it changes which pairs the comparator sees, which a comparator that prints or panics shows. Only for comparators proved free of effects |

Honest expectation: S1 + S2 will not reach Rust; S3 under a purity proof might.

### 3. words (1.18× Rust, 3.2× C)

`sample` (small, 68 samples): map lookup 19% + string compare 13%, memmove 18%, `main` 13%, allocation 10%,
concatenation 10%, `slice` 9%, substring search 7%. Each word is looked up twice (`get`, then `set`) and allocated at
least twice.

| step | change | expected (estimate) | risk |
|---|---|---|---|
| W1 | `m.set(k, m.get(k).or(d) + x)` becomes one lookup | 10–15% | medium: evaluation order, `tin` and `tinc` |
| W2 | `a + b + c` allocates once | about 5% | low |

C's lead is a hand-written table with no per-word allocation; Tin's `string` owns its bytes.

### 4. fib (1.63×) and nbody (1.52×)

fib: with overflow checks assumed away Tin still takes 149M cycles against Rust's 106M: that remainder is calls (the
backtrace depth argument, wasm2c's instance pointer and memory reloads). Rust itself with checks on takes 37.0 ms
against 25.5, so **fib cannot reach release Rust while `int` arithmetic is checked**; the target is Rust with checks,
and Tin is at 1.12× of it.

| step | change | expected (estimate) | risk |
|---|---|---|---|
| F1 | drop checks that range analysis proves cannot fire (`n - 1` and `n - 2` after `if n < 2`) | 5–10% on fib | medium: the proof must be right in both compilers |

nbody: bounds checks are 213M of 651M instructions but only about 11% of cycles. The same program in C with Tin's
heap arrays and checks: 416M / 72M; with the five-element arrays stored inline, still checked: 141M / 53M, which is
Rust (`experiments/why/`). 

| step | change | expected | risk |
|---|---|---|---|
| N1 | arrays whose length is fixed at compile time get an inline layout (or at least a length the C compiler can see) | up to Rust's speed (C measurement above) | high: a layout the IR does not have; escape analysis or a `float[5]` type |
| N2 | share one bounds check across the field reads of one index | unmeasured | medium |

### 5. spectral (1.42×)

The overflow checks cost 39% of cycles (119M → 73M, Rust 69M). Rust with checks on pays almost nothing for its own
(17.8 against 17.5 ms; its indices are `usize`). Tin writes `+ - *` checks as 64-bit widen-and-compare, which the C
compiler evidently optimises less well than a builtin: rewriting 7 of those sites into builtins in the generated C
gave 783M → 655M instructions, and cycles −20% and −28% in two measurements (117M → 94M, 106M → 76M; Rust 68M in the
second).

| step | change | expected | risk |
|---|---|---|---|
| O1 | native builds emit overflow checks the C compiler sees as such: either a rewrite of wasm2c's output in `src/native.ts` (wasm2c is pinned at 1.0.42), or a form from `codegen` that clang canonicalises, constant operands included | −20% or more on spectral (measured on 7 sites); fib's and sieve's sites have other shapes, unmeasured | medium: a text rewrite is brittle, so it must count its sites and fail loudly; panics identical |

This is the cheapest measured lever, and it applies to every program with integer arithmetic.

### 6. json (no Rust; 1.85× Zig) and regex (1.25× Go)

json `sample`: appending to the output string 28%, memmove 24%, allocation 21%, freeing 12%.
J1: write `stringify` into one buffer with the small pieces stored inline. J2: parse numbers without a temporary
string. Estimate 15–20%, low risk (standard library only).
regex: next would be a DFA that also finds the match end for patterns without ambiguity. Not planned before the above.

## What wasm2c + C can reach, and what needs a native backend

Measured here:

- mandelbrot and fannkuch already run at Rust's cycle counts. The wasm memory model is not a tax on them.
- spectral without its overflow checks is within 6% of Rust's cycles: the loss is the shape of our checks.
- nbody: C with Tin's layout and checks takes 72M cycles, Tin 92M: the pipeline costs about 1.3× there. The larger
  step (72M → 53M) is array layout, which no backend fixes by itself.
- Closure calls through the wasm table are not inlined; a direct call must come from the Tin compiler.
- fib without checks is 1.4× Rust's cycles: call overhead of the wasm2c form. This is the clearest cost of the
  pipeline.

Options, cheapest first:

1. **Keep wasm2c; give clang better input** (O1, S1, F1, W1). Weeks. Covers spectral, part of sortby and fib.
2. **Emit C from Tin's IR, without wasm.** Keeps clang, removes the instance pointer, memory reloads and table calls,
   and lets checks be builtins directly. Costs a second emitter in `tin` and in `tinc` (`src/codegen.ts` is 668
   lines, `compiler/codegen.tin` 1,355) and a new way to link the host shim, which today is joined to the program as
   wasm. Not measured. Before committing to it: hand-write the C it would emit for fib and sortby and count it.
3. **A machine-code backend of our own.** Not recommended: Rust, C and Zig are fast because of LLVM's optimiser; a
   new register allocator would start far behind clang on exactly these loops. "As fast as Rust" means giving LLVM
   code as good as rustc gives it.

## What will not be reached, on today's evidence

- fib at release-Rust speed, while integer overflow panics (Rust with checks: 1.45× release Rust).
- agent near Rust without replacing the Json message model.
- sortby at Rust's speed without an algorithm that may only be used for comparators proved free of effects.
- "Fastest language": no table here shows it. The pages and the README claim only what they measure.

## Not yet timed

Three changes are written and tested but have no wall-clock timing, so they are not in: the overflow check of
`int + - *` without JavaScript as one range test, a faster token count in the mock model, and `std/json` `stringify`
without temporaries. A change goes in when it beats its base by clearly more than an A/A control differs from it, with
no other program slower, timed on AC power at a 1-minute load below 4 (`node bench/experiments/plan/ab.mjs`).

## Rules for every step

Semantics and safety checks unchanged; `tin` and `tinc` byte-identical; before/after with an A/A control, on AC power
at a 1-minute load below 4, nothing else running; one commit per verified win; numbers only from recorded runs.
