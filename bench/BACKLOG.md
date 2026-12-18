# Performance backlog

Every performance change still to make, one item at a time, with the numbers it starts from, where the code is and when
it counts as done. `PLAN.md` beside this file is the language-level analysis (where the time goes in each program, what
wasm2c + C can reach); its step names (O1, S1, W1, ...) are used here. Current tables: `README.md`. Reasons shown on
the bench page: `gaps.json`.

Numbers below are release J unless said otherwise (Tin `4bf49f0f`, Apple M5 Pro, macOS 27.2, 2026-12-15):
`results/latest.json` and `results/2026-12-15T0420Z-darwin-m5-pro.json` (programs), `results/std-2026-12-15-darwin-m5-pro.json`
(standard library), `results/http-2026-12-15T0217Z-darwin-m5-pro.json` (hello servers), `features/results/2026-12-15/`
(doors, loop, tasks). "×" is Tin native's time over the best other's: under 1 is ahead.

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

## 0. Land round 5 (written, not yet on main)

Six branches from `main` 9ea2a696, each in `~/tin-wt/p5-<lane>`. Their agents measured on a machine at load average up
to 170, so every number here is to be measured again before it is quoted.

| branch | head | what it does | its own measurement (native unless said) |
|---|---|---|---|
| `p5/hash` | 81e132f6 | SHA-1, SHA-256, SHA-512 and their HMACs on the CPU's SHA instructions in the native host, node:crypto under `tin run`; bench rows for sha512, sha1, hmacSha512 | sha256 64 KiB 11× faster, hmacSha256 14× |
| `p5/enc` | 9125032a | base64 and hex in the host (NEON, SSSE3; the engine's own under `tin run`), table-driven Tin fallback; `url.decode` in one pass; a hex bench row | base64 encode 78 → 9 µs, decode 231 → 34 µs; hex 355 → 7 µs, hexBytes 784 → 63 µs |
| `p5/json` | d6e12898 | parse keeps its place in locals and shares repeated keys; stringify writes short strings as two words; field reads compare length then two loads; a server's JSON reply written in one block | parse −34% cycles, stringify −50%, field −8% instructions |
| `p5/maps` | b18ff2d7 | string hash and `==` eight bytes at a time, stored hashes, a lookup hint for set; `m.get(k).or(lit)` checked as `getOr`; bench rows map.words, map.urls | map.string 452 → 236 instructions per operation; 50–60 byte keys 1054 → 385 |
| `p5/text` | 9c164958 | floats printed by Ryu in Tin on every host; parseFloat, parseInt and trim read in place; interpolation sized once; `__find` 32 bytes a step; url.parse cuts each part once | float.toString 3.3×; parseFloat 9× (tin run), 1.7×; interpolation 1.9×; indexOf 2.3×; url.parse 1.8× |
| `p5/regex` | c69af7f2 | skip to a required literal, `^R$` read from its end, groups by backtracking; CSV fields cut 8 bytes a step without row copies; bench rows for common web patterns | findAll 3.8×, csv.parse 2.7× |

Open on these branches: each agent was stopped before its full `npm test` finished. `p5/maps` saw `agent-exits`,
`ws-fanout-native` and `mesh-native-server` fail at load 170 (rerun not finished); `p5/enc` had 1,865 passed and none
failed when stopped.

To land them:
1. Review each branch's diff; rerun its focused tests alone.
2. Merge the six into one branch (they share `src/prelude.ts`, `src/host.ts`, `bench/std/main.tin` and
   `bench/std/main.mjs`); regenerate `compiler/std.tin`, `compiler/host.tin` and `src/std-sources.ts`.
3. On a quiet machine: `node scripts/selfhost-collect.mjs`, `sh bootstrap.sh seed`, `sh bootstrap.sh` (fixpoint),
   `npm test`, `sh tests/golden.sh`, `npm run docs:build`, `--cross linux-arm64` and `linux-x64` builds of a program that
   hashes and encodes.
4. `node bench/std/run.mjs` and `npm run bench`; commit the results with the code; update the "Where Tin stands"
   report and the site's numbers from them.

## 1. Standard library (`bench/std`)

Release J rows where Tin native is behind the faster of Node and Bun, and what round 5 did about each. After round 5
lands, rerun and delete the rows that reached 1×.

| workload | Tin native | Node | Bun | × | round 5 | next if still behind |
|---|--:|--:|--:|--:|---|---|
| sha256 (64 KiB) | 139.6 µs | 19.2 µs | 19.2 µs | 7.28 | `p5/hash` | x86 SHA-NI path measured on Linux |
| base64 (64 KiB both ways) | 43.8 µs | 10.8 µs | 9.0 µs | 4.88 | `p5/enc` | AVX2 path on x86 |
| json.field | 4.3 µs | 2.0 µs | 1.2 µs | 3.71 | `p5/json` | an index for small objects read many times; typed decode into a struct |
| hmacSha256 (short) | 1.0 µs | 868 ns | 283 ns | 3.59 | `p5/hash` | key-pad reuse across calls with the same key |
| float.toString | 72 ns | 27 ns | 22 ns | 3.24 | `p5/text` | |
| regex.findAll | 368.7 µs | 236.3 µs | 118.4 µs | 3.11 | `p5/regex` | byte classes and a smaller DFA table; a literal-set prefilter |
| string.interpolate | 38 ns | 13 ns | 28 ns | 2.88 | `p5/text` | |
| map.string | 14 ns | 14 ns | 5.6 ns | 2.43 | `p5/maps` | control bytes compared eight at a time (Swiss-table style) |
| string.indexOf (64 KiB) | 2.3 µs | 995 ns | 1.9 µs | 2.31 | `p5/text` | |
| url.parse | 228 ns | 182 ns | 102 ns | 2.25 | `p5/text` | |
| string.slice | 5.3 ns | 3.6 ns | 2.4 ns | 2.21 | none | a slice that shares its parent's bytes until written (a representation change: both compilers, value semantics kept) |
| json.parse | 181.0 µs | 159.7 µs | 83.6 µs | 2.16 | `p5/json` | numbers without a temporary string (PLAN J2) |
| set.string | 8.3 ns | 6.5 ns | 4.0 ns | 2.08 | `p5/maps` | as map.string |
| json.stringify | 86.4 µs | 49.5 µs | 42.2 µs | 2.05 | `p5/json` | |
| parseInt | 8.3 ns | 10 ns | 4.1 ns | 2.02 | `p5/text` | `Option<int>` without allocation (section 6) |
| csv.parse | 221.8 µs | 219.2 µs | 122.7 µs | 1.81 | `p5/regex` | |
| parseFloat | 16 ns | 16 ns | 9.3 ns | 1.75 | `p5/text` | |
| string.lower (60 KB) | 4.6 µs | 2.9 µs | 14.5 µs | 1.59 | none | 16 bytes a step for ASCII runs (two i64 words), one allocation |
| string.trim | 5.9 ns | 4.9 ns | 4.8 ns | 1.23 | `p5/text` | |
| date.addDays + format | 108 ns | 349 ns | 89 ns | 1.22 | none | civil-date arithmetic without a loop over months; format written in place |
| split.join | 12.6 µs | 21.6 µs | 11.6 µs | 1.09 | none | split sized by a first count of separators; join sized once |

`tin run` (Tin on Node) has gaps of its own, largest at parseFloat (88 ns against 16 natively) and sha256 (171.8 µs):
check each row's `tin run` column too.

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
- The agent program, whole process: Tin native 159 ms; Rust 31, Bun 40, Deno 61, Node 72, Python 186. Steps A1–A3 in
  `PLAN.md` section 1 (count JSON lengths with raw loads; keep the agent's state as a value between questions; typed
  messages instead of Json trees).
- The agent loop under `tin run`: 0.242 ms a run against 0.115 natively (`features/results/2026-12-15/loop.json`).

## 4. The language suite (`bench/programs`, against C)

| program | Tin native | × C | × Rust | steps |
|---|--:|--:|--:|---|
| words | 50 ms | 2.80 | 1.09 | W1 (one lookup for get then set: `p5/maps` makes `get(k).or(lit)` one call), W2 (`a + b + c` allocates once) |
| fib | 41 ms | 1.68 | 1.66 | O1, F1 (drop checks range analysis proves cannot fire); release Rust is out of reach while `int` overflow panics |
| sieve | 24 ms | 1.24 | 1.19 | O1 |
| sortby | 161 ms | 1.18 | 4.66 | S1 (a direct call when the comparator is known), S2 (branchless merge step) |
| spectral | 24 ms | 1.15 | 1.37 | O1: the cheapest measured lever (−20% to −28% cycles in the generated C) |
| mandelbrot | 44 ms | 1.13 | 0.98 | |
| fannkuch | 141 ms | 1.10 | 1.08 | not investigated |
| nbody | 21 ms | 1.04 | 1.54 | N1 (arrays of a length known at compile time stored inline), N2 |
| json (no C) | 50 ms | | | 1.31× Bun: round 5 `p5/json` first |

Geometric means against C, 10 programs: Tin native 1.09×, Tin WASI 1.75×, Tin on Node 2.06×. WASI and `tin run` are
behind native on every program: their shims and the JavaScript host are worth profiling on their own.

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
- **`Option<scalar>` without allocation**: `get(k).or(lit)` is handled in `p5/maps`; parseInt, `asInt()` and other
  scalar Options still allocate.
- **N1, fixed-length arrays** with an inline layout. Not started; the IR has no such layout.
- **SIMD**: wasm SIMD needs simde in the native build and support in `bootstrap/w2c.c`. Round 5 took the other road for
  hashing and encodings (C in the native host with run-time CPU detection); decide per workload.
- **C from Tin's IR without wasm** (`PLAN.md`, option 2): hand-write the C it would emit for fib and sortby and count it
  before committing to it.

## 7. Measurement debt

- `tests/ws-fanout.test.ts` fails its flat-memory check under full-suite load and passes alone; `agent-exits`,
  `ws-fanout-native` and `mesh-native-server` failed at load 170. Make them load-tolerant or mark them heavy.
- Every number is from one Apple M5 Pro. Run `bench/std`, `bench/http.mjs` and the language suite on Linux x64 and arm64
  (the `--cross` builds) before saying anything about Linux.
- The Strands lane of the agent-loop bench is skipped without a Python virtualenv in the checkout.
