# Performance backlog

[PLAN.md](PLAN.md) describes where the time goes in each program. The tasks below refer to its
step names (O1, S1, W1 and others). See [the current tables](README.md) and the explanations
used on the benchmark page in [gaps.json](gaps.json).

The remaining server, task and startup baselines use release J unless indicated (Tin `4bf49f0f`, Apple M5 Pro, macOS 27.2, 2026-12-15).
The original results are in `results/2026-12-15T0420Z-darwin-m5-pro.json` (programs),
`results/std-2026-12-15-darwin-m5-pro.json` (standard library), `results/http-2026-12-15T0217Z-darwin-m5-pro.json`
(hello servers) and `features/results/2026-12-15/` (doors, loop, tasks).

## Working on an item

- One worktree and branch per item, from `main`: `git worktree add ~/tin-wt/<item> -b perf/<item> origin/main`, then
  `ln -s ~/tin/node_modules ~/tin-wt/<item>/node_modules` and `sh bootstrap.sh` there.
- Outputs, panics, error messages and every compile-time check (taint, caps, grants) stay exactly as they are; no
  overflow or bounds check is removed to win. Both compilers emit the same bytes: a change to `src/checker.ts`,
  `src/codegen.ts` or `src/opt.ts` is made in `compiler/check.tin` or `compiler/codegen.tin` too; after `src/prelude.ts`
  run `node scripts/gen-std-source.ts`, after `std/*.tin` `node scripts/std.mjs`, after `src/host.ts`
  `node scripts/gen-host-table.ts`.
- Measure A/B: the before and after executables run interleaved, several times, medians reported. On a shared machine
  count instructions or cycles (`/usr/bin/time -l`) rather than trust wall time. Numbers for the README and the site are
  taken on a quiet machine at release.
- Done means: a bench row shows the gain, a test fails without the change, `npm test`, the selfhost tests and
  `sh bootstrap.sh` pass, and the results go in with the code.

## Round 6 on macOS and Linux

These are development measurements. The previous integration was `00a06b69`.
The new checkout was `95fdbd90`. Both compilers built the same workload. Each cell shows the native median before and
after in **nanoseconds per operation**. Seven rounds alternate the order, each process
reports its best of three and a second copy of the new binary measures variation.
The Mac used Apple Clang. Thor ran native Linux ARM64 binaries built with Zig 0.17.1.
The same checks passed for all 51 workloads on both machines.

[Apple M5 Pro](results/round6-std-2026-12-18-darwin-m5-pro.json) ·
[Jetson AGX Thor](results/round6-std-2026-12-18-linux-thor.json) ·
[Thor repeat on one CPU](results/round6-std-pinned-2026-12-18-linux-thor.json)

| Workload | M5 Pro | Thor |
|---|---:|---:|
| map.int | 5.4 → 1.8 | 14.6 → 4.2 |
| encodeUri | 2049.1 → 949.8 | 2712.8 → 2175.7 |
| string.lower | 5674.5 → 2437.9 | 12368.9 → 7974.6 |
| string.slice | 7.5 → 5.0 | 13.1 → 10.1 |
| string.trim | 7.6 → 5.3 | 12.8 → 10.6 |
| string.replace | 5097.9 → 4195.7 | 8272.1 → 7103.5 |
| string.replace.equal | 3395.7 → 2280.9 | 4862.4 → 4589.6 |

The Mac's load average ranged from 3.3 to 3.9. The two copies differed by about 4%
on lowercasing and equal-width replacement. Keep small differences in perspective.
Native `parseFloat` took 10.3 ns against 9.7 ns. Under `tin run`, slicing took 5.2 ns
against 4.7 ns. The raw reports contain all the timings, including losses.

[The original 34 workloads](results/round6-original-2026-12-18-darwin-m5-pro.json)
compare directly with `9ea2a696` on the same Mac. Integer updates went from 3.2 to 1.8 ns,
URI encoding from 1290 to 949 ns, trimming from 6.1 to 5.2 ns and slicing from 5.3 to
4.9 ns. Lowercasing took 2.50 µs against 4.89 µs, with 5% variation between copies.
Replacement took 4.36 µs against 4.90 µs. Array sum, sortBy and chars took about
6%, 4% and 4% longer. The two workload files affect native inlining differently.

The integer update row writes consecutive keys. From eight such keys on, one word
stores the first key. The position follows from the distance to that key. A gap
switches to a hash table. [For 50,000 keys](results/map-memory-2026-12-18-darwin-m5-pro.json),
WebAssembly linear memory fell from 7 to 2.5 MiB. Strided and shuffled keys still used
7 MiB. This is the size of the instance's linear memory at the end of the program.
It excludes the host. The Linux executable for the full benchmark grew from 479,584
to 481,672 bytes.

### What changes with the input

[Eight extra workloads](std/variants.tin) keep the main benchmark's module size unchanged.
They count events by ID, encode short names and lowercase headers and Unicode labels.
[Mac](results/round6-variants-2026-12-18-darwin-m5-pro.json) ·
[Thor](results/round6-variants-2026-12-18-linux-thor.json) ·
[Thor repeat](results/round6-variants-pinned-2026-12-18-linux-thor.json)

On the Mac the native event counter took 2.9 ns per consecutive key against 8.2 ns,
7.0 ns per strided key against 8.1 ns and 7.1 ns per shuffled key against 7.9 ns.
Under the Node host, consecutive keys improved from 8.7 to 3.3 ns, but strided keys rose
from 8.6 to 9.5 ns and shuffled keys from 8.7 to 9.4 ns.
Native short URI components went from 14.6 to 5.1 ns for plain ASCII
and 22.6 to 15.1 ns for UTF-8. Lowercasing short Unicode labels took 26.6 ns against 25.5 ns.

Thor's first run showed a slowdown in append and interpolation. Individual samples
fell into two groups, including samples of the identical binary. With the runner
bound to CPU 13, neither slowdown repeated and the two copies still differed by
43% on interpolation. Treat both rows as inconclusive. Both runs showed slower
event counting when a gap appeared after 45,000 consecutive keys (5–8% longer).
That case pays to build the whole index partway through. Short UTF-8 URI components
were practically unchanged on Thor.

### The first map changes what V8 optimises

The [order experiment](experiments/map-order.mjs) runs one compiled module per
revision in fresh Node processes. The same counter sees the same four key patterns.
An environment variable swaps just the first two patterns. The control repeats the
original order. Here are the medians in ns per update over 11 rounds on the Mac.

| First pattern | [Previous strided](results/map-order-before-2026-12-18-darwin-m5-pro.json) | [New strided](results/map-order-after-2026-12-18-darwin-m5-pro.json) | Previous shuffled | New shuffled |
|---|---:|---:|---:|---:|
| Consecutive | 8.5 | 9.4 | 8.5 | 9.3 |
| Strided | 8.9 | 8.9 | 8.7 | 8.8 |
| Consecutive again | 8.5 | 9.4 | 8.6 | 9.3 |

Node 26.13.0's inlining trace shows why the first pattern matters. When consecutive
keys come first, V8 sees no calls to `__mix` from `__map_find` while optimising the
loop. With strided keys first it inlines the hash. This explains a difference in
generated code. The timing difference can have other causes too. Keep both orders
in the next comparison, including the consecutive case (3.2–3.3 ns in the new build).

### How to repeat

Use another checkout at `00a06b69` as `../tin-before`. For the original 34 workloads
use `9ea2a696` as `../tin-original`. The first command uses the original workload file.

```sh
node bench/std/compare.mjs ../tin-original 7 original.json before
node bench/std/compare.mjs ../tin-before 7 expanded.json after
node bench/std/compare.mjs ../tin-before 7 variants.json after variants.tin
TRACE=1 node bench/experiments/map-order.mjs ../tin-before 11 > order-before.json
TRACE=1 node bench/experiments/map-order.mjs . 11 > order-after.json
../tin-before/bin/tin build bench/std/main.tin --native --cross linux-arm64 -o before
bin/tin build bench/std/main.tin --native --cross linux-arm64 -o after
```

Copy the two executables with `bench/std/{compare-built,measure,check}.mjs` to the Linux
host. With Node installed, run the following in that directory, substituting the two
revisions and the Zig version used to build the binaries. For the extra workloads use
`variants.tin` throughout.

```sh
node compare-built.mjs before after 00a06b69 95fdbd90 0.17.1 main.tin > linux.json
```

## 0. Round 5 on the integration branch

The six changes are together in `f2c2306f`. The follow-up in `f96d595c` checks nearby matches
before scanning longer runs. It skips the counting pass for equal-width replacements.

### Original 34 workloads

Use [the original suite](results/compare-original-2026-12-18-darwin-m5-pro.json) to compare with
the previous release. Both compilers built the same `bench/std/main.tin` from `9ea2a696`. The new
compiler was `fff75130`. Timings are medians over seven rounds on an Apple M5 Pro with Node
v26.13.0. Each process reports its best of three, and the order of the builds alternates.
The load average ranged from 2.47 to 2.79. A second copy of the new executable came within
3% of the first on every row. All output checks agreed. In section 0, a speedup over 1 means
the new version took less time.

| Workload | Native before | Native after | Native speedup |
|---|---:|---:|---:|
| SHA-256, 64 KiB | 146.32 µs | 19.63 µs | 7.45× |
| HMAC-SHA256, short message | 1.05 µs | 95.9 ns | 10.94× |
| Base64 round trip, 64 KiB | 44.44 µs | 12.31 µs | 3.61× |
| JSON parse | 184.79 µs | 130.80 µs | 1.41× |
| JSON stringify | 90.76 µs | 46.23 µs | 1.96× |
| String map | 14.3 ns | 8.8 ns | 1.63× |
| Float printing | 73.2 ns | 24.4 ns | 3.00× |
| Interpolation | 31.7 ns | 17.5 ns | 1.81× |
| indexOf | 2.33 µs | 1.25 µs | 1.86× |
| URL parse | 237.1 ns | 144.5 ns | 1.64× |
| Regex findAll | 387.91 µs | 88.14 µs | 4.40× |
| CSV parse | 225.00 µs | 93.95 µs | 2.40× |

Under `tin run`, parseFloat went from 90.5 to 11.2 ns (8.08×). Native process counters
showed 27% fewer cycles for JSON parse, 44% fewer for stringify and 38% fewer instructions
for the string map workload. These counters include setup and all iterations.

**Native regressions found in round 5.** Integer map operations took 5.4 ns against 3.2 ns,
encodeUri 2.02 µs against 1.29 µs, string.trim 7.4 ns against 6.0 ns and string.slice
5.9 ns against 5.3 ns. The raw results include all smaller losses too.

### Why the size of the benchmark matters

Native builds split generated C into files above 256 KiB (`src/native.ts` and
`compiler/native.tin`). This lets the C compiler work in parallel and limits inlining.
The original workload produced a 249,397-byte module before and a 286,347-byte one after.
The expanded workload produced 268,723 and 299,241 bytes respectively. Both expanded builds
split. With the expanded benchmark the old SHA-256 took 577 µs instead of 146 µs, while
the new one took about 20 µs on both. **The 29× figure below applies only to the expanded
program.** Do not extrapolate it to a small program.

[Five alternating builds](results/threshold-2026-12-18-darwin-m5-pro.json) of the original
workload compared the default with a 320 KiB threshold (experiment `e3210bff`).
Keeping one C file cut integer map time from 5.3 to 3.6 ns, string.trim from 7.4 to 5.1 ns
and encodeUri from 2.06 to 1.14 µs. Median build time rose from 1.13 to 3.42 seconds.
The default remains 256 KiB. Next, try keeping small helpers in the same file as their
callers and check compile time as well as throughput.

### Expanded 51 workloads

[The expanded run](results/compare-std-2026-12-18-darwin-m5-pro.json) used the same two checkouts
and the new program in both. All 51 output checks agreed. The seven rounds had a load average
of 4.7 to 7.7. To repeat both runs, put the old checkout in `../tin-before`. Commit `bd7854f2`
has the same baseline code as `9ea2a696` plus this backlog.

```sh
node bench/std/compare.mjs ../tin-before 7 original.json before
node bench/std/compare.mjs ../tin-before 7 expanded.json after
```

| Original branch and tip | Changes | Measured result on this Mac |
|---|---|---|
| `p5/hash` 81e132f6 | CPU SHA instructions natively and node:crypto under `tin run` | Native SHA-256 29.25× on 64 KiB. HMAC-SHA256 27.75× on short messages and 29.26× on 64 KiB. |
| `p5/enc` 9125032a | Base64 and hex host implementations and Tin fallback | Native 64 KiB base64 encode 16.94 → 3.20 µs, decode 21.01 → 5.09 µs. Hex encode 62.12 → 2.87 µs, decode 93.12 → 6.07 µs. |
| `p5/json` d6e12898 | Local cursors, shared keys, faster short strings and field reads | Parse 1.62×, stringify 1.92×. Whole-process cycles fell 34.5% and 37.2%. |
| `p5/maps` b18ff2d7 | Stored hashes and reuse of lookup results | Native string map 2.14×, URL keys 6.15×. Whole-process instruction counts fell 36.6% and 59.9%. |
| `p5/text` 9c164958 | Ryu float printing, parsing without copies, interpolation, string and URL search | Native float printing 3.13×, interpolation 1.97×, indexOf 1.90×, url.parse 1.93×. parseFloat 7.90× under `tin run`. |
| `p5/regex` c69af7f2 | Literal prefilter, capture handling and CSV scanning | Native findAll 4.24× and csv.parse 2.76×. |

The counters cover the entire process, including setup and all iterations. They cannot establish
an instruction count for a single lookup. For a noise check, the runner times a second copy
of the new executable. Only `array.mapFilter` differed by more than 3% between the two copies
(3.4%). Treat small differences as noise. The raw files include all samples and losses.

### Replacing short strings

[The first run](results/compare-std-2026-12-18T0308Z-darwin-m5-pro.json) found a 26% increase in
native time for replacing `cat` with `lion` in repeated text. [The repeat](results/compare-std-2026-12-18T0309Z-darwin-m5-pro.json)
confirmed the slowdown. [Five rounds against the first integration](results/compare-search-2026-12-18-darwin-m5-pro.json)
show the effect of the search fix. The new version took 5.18 µs against 6.33 µs in `9d518823`.
Equal-width replacements were 1.88× faster and split.join was 1.20× faster. In this comparison
`string.lower` took 14% longer, a difference of less than 1% in the seven rounds against the original.

In the expanded suite the largest remaining native slowdown was `string.replace`.
It took 5.22 µs against 4.93 µs, about 6% longer. Under `tin run` the same workload improved
from 7.60 to 6.84 µs. Round 6 measured the new counting pass on this workload.

## 1. Standard library (`bench/std`)

[The Node and Bun comparison](results/std-2026-12-18-darwin-m5-pro.json) is a single run on the same Mac.
The table lists all 27 rows out of 51 where Tin native took longer than the faster of the two.
Ratios here divide Tin's time by the best JavaScript time. Differences below 10% can change between runs.
All rows, including `tin run`, are in [the benchmark tables](README.md).

| Workload | Tin native | Node | Bun | Ratio | Next experiment |
|---|---:|---:|---:|---:|---|
| regex.replace | 222.4 µs | 158.4 µs | 63.0 µs | 3.53× | Try byte classes, a smaller DFA table and a literal-set prefilter. |
| string.slice | 7.4 ns | 3.5 ns | 2.4 ns | 3.08× | Share bytes with the parent until a write, maintaining value semantics. |
| json.field | 3.6 µs | 2.3 µs | 1.3 µs | 2.82× | Index small objects read repeatedly or decode into a struct. |
| regex.icase | 72.5 µs | 39.9 µs | 27.9 µs | 2.60× | Try byte classes, a smaller DFA table and a literal-set prefilter. |
| regex.validate | 21.7 ns | 27.5 ns | 8.9 ns | 2.44× | Try byte classes, a smaller DFA table and a literal-set prefilter. |
| string.lower | 6.5 µs | 2.9 µs | 18.2 µs | 2.25× | Process runs of ASCII 16 bytes at a time. |
| set.string | 7.8 ns | 7.6 ns | 3.8 ns | 2.05× | Use the same control bytes as map.string. |
| map.urls | 11.5 ns | 14.8 ns | 5.7 ns | 2.02× | Compare control bytes eight at a time. |
| regex.literal | 53.2 µs | 38.1 µs | 26.5 µs | 2.01× | Try byte classes, a smaller DFA table and a literal-set prefilter. |
| parseInt | 7.1 ns | 9.9 ns | 4.0 ns | 1.77× | Avoid allocating scalar Options. |
| hex | 15.2 µs | 45.7 µs | 9.3 µs | 1.63× | Measure AVX2 on x86. |
| map.string | 8.8 ns | 13.5 ns | 5.6 ns | 1.57× | Compare control bytes eight at a time. |
| json.parse | 130.3 µs | 158.0 µs | 84.1 µs | 1.55× | Parse numbers without a temporary string (PLAN J2). |
| url.parse | 153.2 ns | 192.4 ns | 101.3 ns | 1.51× | Measure the cost of copying host and path slices. |
| string.trim | 7.4 ns | 4.9 ns | 5.0 ns | 1.51× | Measure common ASCII inputs with no leading or trailing space. |
| encodeUri | 1.9 µs | 2.0 µs | 1.3 µs | 1.47× | Copy runs of safe ASCII bytes together. |
| string.interpolate | 18.9 ns | 13.6 ns | 26.7 ns | 1.39× | Measure the temporary strings used for integer fields. |
| base64 | 12.6 µs | 12.5 µs | 9.9 µs | 1.28× | Measure AVX2 on x86. |
| string.indexOf | 1.2 µs | 993.8 ns | 1.9 µs | 1.25× | Compare the short and long scans on a range of needle lengths. |
| hex.encode | 2.9 µs | 10.4 µs | 2.3 µs | 1.24× | Measure AVX2 on x86. |
| date.addDays | 108.0 ns | 354.9 ns | 89.5 ns | 1.21× | Try civil-date arithmetic and in-place formatting. |
| split.join | 13.7 µs | 22.7 µs | 12.2 µs | 1.12× | Pre-size the list of pieces. |
| json.stringify | 46.5 µs | 51.3 µs | 41.8 µs | 1.11× | Profile escaping and number formatting separately. |
| float.toString | 24.4 ns | 27.1 ns | 22.2 ns | 1.10× | Measure the cost of locating the decimal point. |
| base64.decode | 5.0 µs | 4.7 µs | 4.7 µs | 1.07× | Measure AVX2 on x86. |
| sha1 | 21.1 µs | 20.5 µs | 19.8 µs | 1.07× | Measure x86 SHA-NI on Linux. |
| parseFloat | 9.5 ns | 16.2 ns | 9.0 ns | 1.06× | Avoid allocating scalar Options. |

## 2. Servers and sockets

| item | now | best other | what to do |
|---|--:|--:|---|
| Hello server, requests a second | 161,812 (9.4 MB) | Deno 190,924, Bun 189,635 | requests that wait share one native worker: stackful coroutines or the resumable lowering in route handlers, so a worker serves other connections while one request waits. Agent servers today: 34,568 a second on the doors app, 38k measured with prefork |
| `tin serve` (the Node host) | 50,757 a second, 1,068 MB peak | Node's own http 141,580 at 92 MB | the WHATWG adapter costs the most (an 81k floor measured without it); find what holds a gigabyte |
| Tin on `wasmtime serve` | 38,135 a second | | look at instance reuse with wasmtime's pooling allocator; mostly outside Tin |
| WebSocket round trip | 16 µs | Bun 14.5 µs | profile the hub's path for one connection |
| WebSocket agent chat | 4,163 runs a second | Bun-compiled Node app 4,855 | as the round trip, plus the agent loop (section 3) |
| WebSocket throughput, 64 connections | 346,692 messages a second | Node 348,360 | level; keep |
| Server start, until it answers | 234 ms (doors) | Node 193 ms | find whether this is the harness's polling or the worker start |

Doors where Tin native already leads (GET routes, agent POST, MCP calls: 1.6× to 8.5× the Node app) stay in the
benchmark so a regression shows.

## 3. Tasks and the agent loop

- 4,000 tasks that sleep 1 ms: 6.29 ms against Node's 2.25 ms (`features/results/2026-12-15/tasks.json`). Look at the
  scheduler's timer heap and how many wake-ups one sleep costs.
- The agent program took 138.3 ms natively and 30.2 ms in Rust in the round 5 run (section 4).
  Profile JSON lengths, retaining agent state between questions and using typed messages (PLAN A1–A3).
- The agent loop under `tin run`: 0.242 ms a run against 0.115 natively (`features/results/2026-12-15/loop.json`).

## 4. The language suite (`bench/programs`)

[All 14 programs](results/round5-programs-2026-12-18T0348Z-darwin-m5-pro.json) produced identical output across the participating
runtimes on the Apple M5 Pro. These are whole-process median times in milliseconds, including
startup, for seven interleaved runs of `fff75130`. A dash means the suite has no result for that language.

| Program | Tin native | Tin WASI | Tin on Node | C | Rust | Next experiment or comparison |
|---|---:|---:|---:|---:|---:|---|
| hello | 3.3 | 6.5 | 31.8 | 2.9 | 3.4 | Measure launch cost separately from the work. |
| agent | 138.3 | 230.3 | 241.2 | — | 30.2 | A1–A3. Compare the loops with the same mock provider. |
| fannkuch | 144.2 | 174.9 | 179.6 | 128.8 | 130.9 | Profile the array access in the flip loop. |
| fib | 41.3 | 77.9 | 59.4 | 24.9 | 25.4 | O1 and F1. Keep the overflow panic unless a range proof rules it out. |
| json | 32.9 | 53.3 | 74.2 | — | — | Profile numeric parsing and field lookup independently. |
| mandelbrot | 43.7 | 52.5 | 75.5 | 38.7 | 45.1 | Check how many bounds checks survive native compilation. |
| nbody | 20.8 | 39.5 | 49.8 | 20.1 | 13.5 | N1 and N2. Try inline storage for fixed-length arrays. |
| regex | 10.7 | 18.3 | 47.9 | 89.9 | — | Compare pattern classes. C uses POSIX extended regular expressions. |
| sieve | 23.5 | 46.3 | 87.1 | 18.4 | 19.5 | O1. Keep the checked arithmetic. |
| sort | 27.1 | 40.2 | 68.6 | 141.8 | 35.3 | Tin uses radix sort for int arrays. See sortby for comparator costs. |
| sortby | 160.8 | 236.4 | 229.5 | 139.4 | 34.5 | S1 and S2. Try a direct call to a known comparator and a branchless merge. |
| spectral | 24.1 | 50.6 | 60.4 | 20.9 | 17.7 | O1. Measure the effect of inlining the overflow checks. |
| trees | 119.3 | 189.0 | 153.9 | 158.0 | 279.4 | Compare the cost of allocating and freeing nodes. |
| words | 37.8 | 60.6 | 80.9 | 17.6 | 45.0 | W1 and W2. Profile repeated lookups and concatenation. |

The runner repeated agent and sort. The spread still exceeded 15% in checked Rust for agent
and Python for sort. The second copy of the same Tin native binary differed by more than 3%
for hello (12.1%) and regex (3.7%). The load average went from 3.56 to 2.43. Keep these results
separate from `latest.json` until a release run clears those checks.

To repeat, run `npm run bench -- --n=7 --retries=1 --max-load=18 --out=/tmp/tin-programs.json`.
The JSON contains the other languages, individual samples, peak memory and compiler versions.

## 5. Start, build and memory

- `tin run` hello, whole process: 30 ms against Node's 24 and native Tin's 3.1. Not profiled yet: split it into Node's
  start, loading the runtime, compiling (or reading the cache) and running.
- `tin build --native` of the doors app: 17.4 s (`features/results/2026-12-13-evening/footprint.json`, before split
  builds landed: measure again), and `tinc` checking itself 1.46 s at 616 MB peak (`PLAN.md`, 2026-11-27).
- `tin serve` peak memory, 1 GB under load (section 2).

## 6. Compiler work that several rows wait on

- **O1, overflow checks the C compiler understands**: native builds emit `__builtin_*_overflow` (a rewrite of wasm2c's
  output in `src/native.ts` and `compiler/native.tin`, or a codegen form clang recognises). Not started. Helps fib,
  sieve, spectral and every loop with integer arithmetic.
- **S1, direct calls for a closure known at compile time**: sortBy, map, filter and every higher-order std function.
  Not started; measured upper bound −38% instructions on sortby.
- **`Option<scalar>` without allocation**: `get(k).or(lit)` is handled in round 5; parseInt, `asInt()` and other
  scalar Options still allocate.
- **N1, fixed-length arrays** with an inline layout. Not started; the IR has no such layout.
- **SIMD**: wasm SIMD needs simde in the native build and support in `bootstrap/w2c.c`. Round 5 took the other road for
  hashing and encodings (C in the native host with run-time CPU detection); decide per workload.
- **C from Tin's IR without wasm** (`PLAN.md`, option 2): hand-write the C it would emit for fib and sortby and count it
  before committing to it.

## 7. Measurement debt

- `tests/ws-fanout.test.ts` fails its flat-memory check under full-suite load and passes alone; `agent-exits`,
  `ws-fanout-native` and `mesh-native-server` failed at load 170. Make them load-tolerant or mark them heavy.
- Native standard-library runs now cover an Apple M5 Pro and Linux ARM64 on a Jetson AGX Thor.
  Measure Linux x64 as well, and run the language and HTTP suites on both Linux architectures.
  Repeat the Thor measurements on an idle device, particularly append, interpolation and the late gap.
- The Strands lane of the agent-loop bench is skipped without a Python virtualenv in the checkout.
