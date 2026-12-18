# Tin benchmarks

Small programs, each written in Tin, Python and JavaScript, and in C, Rust, Zig and Go where the standard
library can do the work. Every version does the same work and prints the same text, and the harness refuses
to record a result if the outputs differ. The numbers below come from `results/latest.json`; nothing in the tables is typed by hand.

The blocks an autonomous system is made of (HTTP, WebSockets, agents and their loop, MCP, x402, mesh, tasks, grants,
builds), each against the stack you would install for it otherwise, are in [features/](features/README.md).

Run it yourself from a clean clone:

```sh
npm install && npm run bench          # needs node ≥ 24, python3, rustc (rustup, user-level, is enough)
# a current Python, user-level:  uv python install 3.15
```

That compiles, runs every program 7 times per language, writes `results/<date>-<host>.json` and
`results/latest.json`, and regenerates the tables in this file. `node bench/run.mjs --n=3 --only=fib,sieve`
runs a subset. `node bench/report.mjs results/<file>.json` rebuilds the tables from an older run.

## The programs

| name | what it measures | Tin source |
|---|---|---|
| hello | process startup only (prints one line); subtract it from the others in your head | [main.tin](programs/hello/main.tin) |
| fib | recursive `fib(36)`: function calls and integer adds | [main.tin](programs/fib/main.tin) |
| sieve | sieve of Eratosthenes below 10 million: array writes in a tight loop | [main.tin](programs/sieve/main.tin) |
| mandelbrot | 800×800 points, up to 200 iterations each: float arithmetic | [main.tin](programs/mandelbrot/main.tin) |
| nbody | 5 planets, 500,000 steps: float arithmetic over small arrays | [main.tin](programs/nbody/main.tin) |
| sort | sort 2 million random ints with the standard library sort, then check the order | [main.tin](programs/sort/main.tin) |
| sortby | sort the same ints with a comparison function passed to the sort (Tin `sortBy`) | [main.tin](programs/sortby/main.tin) |
| fannkuch | fannkuch-redux, n = 10: permutations of a small int array | [main.tin](programs/fannkuch/main.tin) |
| spectral | spectral norm, n = 800: float arithmetic over arrays | [main.tin](programs/spectral/main.tin) |
| json | write 100,000 records, parse them, read fields, serialize again | [main.tin](programs/json/main.tin) |
| regex | find every email and status code in a 1.5 MB log with the standard library's regex | [main.tin](programs/regex/main.tin) |
| trees | binary trees to depth 16: allocate and free millions of small nodes | [main.tin](programs/trees/main.tin) |
| words | build a 7 MB text, split it, count words in a map, write JSON: strings and maps | [main.tin](programs/words/main.tin) |
| agent | 50,000 agent runs, each a model call, a tool call and a second model call, with an offline mock model | [main.tin](programs/agent/main.tin) |

Each directory has `main.tin`, `main.py` and `main.js`, and `main.rs`, `main.c`, `main.go` and `main.zig` where there is one. They use the same algorithm and the same
random numbers (a 32-bit Park–Miller generator, written out in each language), not the fastest trick each
language allows. Where a language has an obvious standard tool, the program uses it: `sorted()` in Python,
`Array.prototype.sort` in JavaScript, `Vec::sort` in Rust, `sort()` in Tin; `[False] * n`, `new Array(n).fill(false)`,
`vec![false; n]` and `filled(n, false)` for the sieve's array; a `dict`, `Map`, `HashMap` and
Tin's `Map` for the word count.

The **agent** program compares Tin's built-in agent loop with a loop written by hand in each other language.
The hand-written loops do the steps Tin's runtime does: keep a message history, ask a mock model that reads
numbers out of the prompt and asks for a tool by name, encode the tool input as JSON and decode it again,
run the tool, send the result back, read the final text. No network is involved, so this measures loop
overhead only. With a real model, the model's own latency (hundreds of milliseconds per call) dwarfs every
number in that row.

## Method

- **Time** is measured two ways from the same runs. *Run time* is the wall time of the whole process,
  startup included, measured by the harness around each spawn. That is what you wait for at a terminal, but
  for Tin it includes a fixed cost, shown by the `hello` row: starting Node (the JavaScript `hello`) plus
  loading Tin's runtime (plain JavaScript stripped once from `src/*.ts` into `dist/js/` by `bin/load.mjs`). *Work only* is timed inside the process
  by small wrappers (`tin-run.mjs`, `js-run.mjs`, `py-run.py`) that load, compile and run the unchanged
  program: no interpreter startup. Rust has nothing to start, so its whole-process time is used there.
- **Compile time is measured apart from run time.** Tin is compiled once with `tin build` to a `.wasm` file
  and the timed runs execute that file with `bench/tin-run.mjs` (the same runtime `tin run` uses). Rust is
  compiled once with `rustc -C opt-level=3`. Python and JavaScript compile as they run, so their compile cost
  is inside their run time.
- **7 runs** per program and language after one warm-up run that is not counted. The tables show the
  median, and the fastest and slowest run under it.
- **Memory** is peak resident set size from `/usr/bin/time` (`-l` on macOS, `-v` on Linux), the largest over
  the runs, in MiB. Tin on Node and JavaScript on Node include Node itself.
- **File sizes** come from [a separate build](results/footprint-2026-12-18-darwin-m5-pro.json)
  on the same machine with the same program outputs. Ten programs had variable timings in that
  run. Only file lengths are used here. Time and peak memory still come from `latest.json`.
- **Python** is the newest `python3.N` on the PATH (or `~/.local/bin`, where `uv python install 3.15` puts it),
  else `python3`; `PYTHON=/path/to/python` overrides. The version is in the table header. Use a current
  CPython: 3.11 and later are much faster at loops and calls than the 3.9 that macOS ships.
- One machine, one run of the harness, with other programs open. Treat differences under ~10% as noise.

## Results

<!-- BENCH:TABLE:START (generated by bench/report.mjs from results/latest.json; do not edit) -->
Measured 2026-12-15 04:20 UTC on Apple M5 Pro (15 cores, 24 GB), macOS 27.2 arm64, load average 1.74 at the start and 1.97 at the end.
Tin 0.1.0 (4bf49f0f) · Node v26.13.0 · Python 3.15.2 · rustc 1.100.0 (0ef1bc386 2026-11-09) · go go1.27.4 darwin/arm64 · zig 0.17.1 · bun 1.4.5 · deno 2.9.8 (long term support, release, aarch64-apple-darwin) · cc Apple clang version 21.0.0 (clang-2100.4.1.1). 7 runs each after 1 warm-up; median, with min–max below it.
Runs are interleaved (run 1 of every language, then run 2, ...). Largest spread (max / min) in any cell: 17%. **Noisy** (spread above 15% after the retries, read with care): trees.

**All languages** (whole process, startup included; median ms, and below it the time relative to C = 1.00; lower is better)

| program | C | Rust | Rust (overflow checks) | Zig | Go | Tin native | Tin WASI | Tin on Node | Bun | Node JS | Deno | Python |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| hello (startup only) | **2.6 ms<br><sub>1.00×</sub>** | 3.4 ms<br><sub>1.31×</sub> | 3.0 ms<br><sub>1.15×</sub> | 3.0 ms<br><sub>1.15×</sub> | 3.3 ms<br><sub>1.27×</sub> | 3.1 ms<br><sub>1.19×</sub> | 6.1 ms<br><sub>2.35×</sub> | 30 ms<br><sub>11×</sub> | 11 ms<br><sub>4.04×</sub> | 24 ms<br><sub>9.08×</sub> | 16 ms<br><sub>6.00×</sub> | 14 ms<br><sub>5.35×</sub> |
| agent | — | **31 ms** | 31 ms | — | — | 159 ms | 245 ms | 242 ms | 40 ms | 72 ms | 61 ms | 186 ms |
| fannkuch | 127 ms<br><sub>1.00×</sub> | 130 ms<br><sub>1.02×</sub> | 132 ms<br><sub>1.04×</sub> | 148 ms<br><sub>1.16×</sub> | **123 ms<br><sub>0.97×</sub>** | 141 ms<br><sub>1.10×</sub> | 174 ms<br><sub>1.37×</sub> | 178 ms<br><sub>1.39×</sub> | 132 ms<br><sub>1.03×</sub> | 162 ms<br><sub>1.27×</sub> | 153 ms<br><sub>1.20×</sub> | 2.10 s<br><sub>16×</sub> |
| fib | **24 ms<br><sub>1.00×</sub>** | 25 ms<br><sub>1.01×</sub> | 37 ms<br><sub>1.52×</sub> | 25 ms<br><sub>1.01×</sub> | 36 ms<br><sub>1.47×</sub> | 41 ms<br><sub>1.68×</sub> | 77 ms<br><sub>3.17×</sub> | 61 ms<br><sub>2.48×</sub> | 61 ms<br><sub>2.50×</sub> | 99 ms<br><sub>4.05×</sub> | 91 ms<br><sub>3.73×</sub> | 670 ms<br><sub>27×</sub> |
| json | — | — | — | 51 ms | 147 ms | 50 ms | 81 ms | 92 ms | **38 ms** | 76 ms | 66 ms | 119 ms |
| mandelbrot | **39 ms<br><sub>1.00×</sub>** | 45 ms<br><sub>1.16×</sub> | 45 ms<br><sub>1.14×</sub> | 45 ms<br><sub>1.16×</sub> | 45 ms<br><sub>1.15×</sub> | 44 ms<br><sub>1.13×</sub> | 53 ms<br><sub>1.35×</sub> | 75 ms<br><sub>1.93×</sub> | 66 ms<br><sub>1.70×</sub> | 69 ms<br><sub>1.77×</sub> | 60 ms<br><sub>1.54×</sub> | 1.22 s<br><sub>31×</sub> |
| nbody | 20 ms<br><sub>1.00×</sub> | 14 ms<br><sub>0.68×</sub> | 13 ms<br><sub>0.66×</sub> | **13 ms<br><sub>0.63×</sub>** | 22 ms<br><sub>1.07×</sub> | 21 ms<br><sub>1.04×</sub> | 39 ms<br><sub>1.95×</sub> | 51 ms<br><sub>2.52×</sub> | 34 ms<br><sub>1.68×</sub> | 46 ms<br><sub>2.29×</sub> | 37 ms<br><sub>1.84×</sub> | 1.13 s<br><sub>56×</sub> |
| regex | 92 ms<br><sub>1.00×</sub> | — | — | — | 40 ms<br><sub>0.44×</sub> | 27 ms<br><sub>0.30×</sub> | 39 ms<br><sub>0.43×</sub> | 66 ms<br><sub>0.71×</sub> | **20 ms<br><sub>0.22×</sub>** | 40 ms<br><sub>0.44×</sub> | 31 ms<br><sub>0.34×</sub> | 44 ms<br><sub>0.48×</sub> |
| sieve | **19 ms<br><sub>1.00×</sub>** | 20 ms<br><sub>1.04×</sub> | 20 ms<br><sub>1.05×</sub> | 20 ms<br><sub>1.05×</sub> | 20 ms<br><sub>1.06×</sub> | 24 ms<br><sub>1.24×</sub> | 47 ms<br><sub>2.45×</sub> | 89 ms<br><sub>4.65×</sub> | 70 ms<br><sub>3.66×</sub> | 93 ms<br><sub>4.87×</sub> | 85 ms<br><sub>4.47×</sub> | 1.59 s<br><sub>83×</sub> |
| sort | 138 ms<br><sub>1.00×</sub> | 35 ms<br><sub>0.25×</sub> | 37 ms<br><sub>0.26×</sub> | 139 ms<br><sub>1.00×</sub> | 122 ms<br><sub>0.88×</sub> | **27 ms<br><sub>0.20×</sub>** | 40 ms<br><sub>0.29×</sub> | 69 ms<br><sub>0.50×</sub> | 281 ms<br><sub>2.03×</sub> | 365 ms<br><sub>2.64×</sub> | 365 ms<br><sub>2.64×</sub> | 830 ms<br><sub>5.99×</sub> |
| sortby | 137 ms<br><sub>1.00×</sub> | **35 ms<br><sub>0.25×</sub>** | 37 ms<br><sub>0.27×</sub> | 138 ms<br><sub>1.01×</sub> | 164 ms<br><sub>1.20×</sub> | 161 ms<br><sub>1.18×</sub> | 236 ms<br><sub>1.72×</sub> | 229 ms<br><sub>1.67×</sub> | 277 ms<br><sub>2.03×</sub> | 365 ms<br><sub>2.67×</sub> | 364 ms<br><sub>2.66×</sub> | 892 ms<br><sub>6.52×</sub> |
| spectral | 21 ms<br><sub>1.00×</sub> | 18 ms<br><sub>0.84×</sub> | 18 ms<br><sub>0.85×</sub> | **18 ms<br><sub>0.83×</sub>** | 23 ms<br><sub>1.10×</sub> | 24 ms<br><sub>1.15×</sub> | 51 ms<br><sub>2.39×</sub> | 61 ms<br><sub>2.86×</sub> | 35 ms<br><sub>1.64×</sub> | 47 ms<br><sub>2.23×</sub> | 40 ms<br><sub>1.90×</sub> | 1.40 s<br><sub>66×</sub> |
| trees ⚠ noisy | 156 ms<br><sub>1.00×</sub> | 277 ms<br><sub>1.77×</sub> | 298 ms<br><sub>1.91×</sub> | 163 ms<br><sub>1.05×</sub> | 139 ms<br><sub>0.89×</sub> | 120 ms<br><sub>0.77×</sub> | 189 ms<br><sub>1.21×</sub> | 154 ms<br><sub>0.99×</sub> | **104 ms<br><sub>0.67×</sub>** | 123 ms<br><sub>0.79×</sub> | 127 ms<br><sub>0.81×</sub> | 762 ms<br><sub>4.88×</sub> |
| words | **18 ms<br><sub>1.00×</sub>** | 46 ms<br><sub>2.57×</sub> | 46 ms<br><sub>2.57×</sub> | 22 ms<br><sub>1.25×</sub> | 52 ms<br><sub>2.95×</sub> | 50 ms<br><sub>2.80×</sub> | 79 ms<br><sub>4.48×</sub> | 94 ms<br><sub>5.31×</sub> | 76 ms<br><sub>4.27×</sub> | 174 ms<br><sub>9.85×</sub> | 171 ms<br><sub>9.64×</sub> | 316 ms<br><sub>18×</sub> |
| **geometric mean** (11 programs: all but sort) | **1.00×** | **1.01×**<br><sub>10 programs</sub> | **1.05×**<br><sub>10 programs</sub> | **1.01×**<br><sub>10 programs</sub> | **1.12×** | **1.10×** | **1.80×** | **2.41×** | **1.64×** | **2.45×** | **2.15×** | **15×** |
| **geometric mean** (10 programs: without sort and hello) | **1.00×** | **0.98×**<br><sub>9 programs</sub> | **1.04×**<br><sub>9 programs</sub> | **1.00×**<br><sub>9 programs</sub> | **1.11×** | **1.09×** | **1.75×** | **2.06×** | **1.50×** | **2.14×** | **1.94×** | **16×** |

The means cover only programs with a C version, so these are in none of them: agent (Tin native takes 5.17× as long as the quickest other, Rust); json (Tin native takes 1.31× as long as the quickest other, Bun). A column with fewer programs says so, and means over different programs do not compare directly.

- Tin native vs C, 11 programs: ahead on regex, sort, trees; within 5% on nbody; behind on fannkuch (1.10×), fib (1.68×), mandelbrot (1.13×), sieve (1.24×), sortby (1.18×), spectral (1.15×), words (2.80×).
- Tin native vs Rust, 10 programs: ahead on sort, trees; within 5% on mandelbrot; behind on fannkuch (1.08×), fib (1.66×), nbody (1.54×), sieve (1.19×), sortby (4.66×), spectral (1.37×), words (1.09×).
- Tin native vs Zig, 10 programs: ahead on sort, trees; within 5% on fannkuch, mandelbrot; behind on fib (1.67×), nbody (1.66×), sieve (1.17×), sortby (1.17×), spectral (1.39×), words (2.24×).
- Tin native vs Go, 11 programs: ahead on regex, sort, trees, words; within 5% on mandelbrot, nbody, sortby, spectral; behind on fannkuch (1.14×), fib (1.14×), sieve (1.17×).

**Run time** (whole process, startup included; lower is better)

| program | Tin | JavaScript | Python | Rust | Tin vs JS | Tin vs Python | Tin vs Rust |
|---|--:|--:|--:|--:|--:|--:|--:|
| hello (startup only) | 30 ms<br><sub>29 ms–35 ms</sub> | 24 ms<br><sub>23 ms–25 ms</sub> | 14 ms<br><sub>14 ms–15 ms</sub> | **3.4 ms<br><sub>3.2 ms–3.5 ms</sub>** | 1.3× slower | 2.1× slower | 8.7× slower |
| agent | 242 ms<br><sub>237 ms–244 ms</sub> | 72 ms<br><sub>70 ms–73 ms</sub> | 186 ms<br><sub>184 ms–188 ms</sub> | **31 ms<br><sub>30 ms–33 ms</sub>** | 3.4× slower | 1.3× slower | 7.8× slower |
| fannkuch | 178 ms<br><sub>176 ms–179 ms</sub> | 162 ms<br><sub>161 ms–163 ms</sub> | 2.10 s<br><sub>2.04 s–2.15 s</sub> | **130 ms<br><sub>130 ms–130 ms</sub>** | 1.1× slower | 12× faster | 1.4× slower |
| fib | 61 ms<br><sub>58 ms–63 ms</sub> | 99 ms<br><sub>98 ms–100 ms</sub> | 670 ms<br><sub>665 ms–680 ms</sub> | **25 ms<br><sub>25 ms–25 ms</sub>** | 1.6× faster | 11× faster | 2.4× slower |
| json | 92 ms<br><sub>91 ms–93 ms</sub> | **76 ms<br><sub>75 ms–77 ms</sub>** | 119 ms<br><sub>118 ms–123 ms</sub> | — | 1.2× slower | 1.3× faster | — |
| mandelbrot | 75 ms<br><sub>74 ms–76 ms</sub> | 69 ms<br><sub>69 ms–70 ms</sub> | 1.22 s<br><sub>1.21 s–1.24 s</sub> | **45 ms<br><sub>45 ms–46 ms</sub>** | 1.1× slower | 16× faster | 1.7× slower |
| nbody | 51 ms<br><sub>49 ms–52 ms</sub> | 46 ms<br><sub>45 ms–47 ms</sub> | 1.13 s<br><sub>1.12 s–1.13 s</sub> | **14 ms<br><sub>14 ms–14 ms</sub>** | 1.1× slower | 22× faster | 3.7× slower |
| regex | 66 ms<br><sub>64 ms–67 ms</sub> | **40 ms<br><sub>39 ms–41 ms</sub>** | 44 ms<br><sub>43 ms–46 ms</sub> | — | 1.6× slower | 1.5× slower | — |
| sieve | 89 ms<br><sub>83 ms–92 ms</sub> | 93 ms<br><sub>91 ms–95 ms</sub> | 1.59 s<br><sub>1.56 s–1.72 s</sub> | **20 ms<br><sub>19 ms–20 ms</sub>** | 1.0× faster | 18× faster | 4.5× slower |
| sort | 69 ms<br><sub>68 ms–70 ms</sub> | 365 ms<br><sub>362 ms–378 ms</sub> | 830 ms<br><sub>826 ms–858 ms</sub> | **35 ms<br><sub>34 ms–35 ms</sub>** | 5.3× faster | 12× faster | 2.0× slower |
| sortby | 229 ms<br><sub>228 ms–231 ms</sub> | 365 ms<br><sub>362 ms–375 ms</sub> | 892 ms<br><sub>882 ms–918 ms</sub> | **35 ms<br><sub>34 ms–35 ms</sub>** | 1.6× faster | 3.9× faster | 6.6× slower |
| spectral | 61 ms<br><sub>60 ms–62 ms</sub> | 47 ms<br><sub>46 ms–50 ms</sub> | 1.40 s<br><sub>1.39 s–1.48 s</sub> | **18 ms<br><sub>18 ms–18 ms</sub>** | 1.3× slower | 23× faster | 3.4× slower |
| trees ⚠ noisy | 154 ms<br><sub>152 ms–161 ms</sub> | **123 ms<br><sub>121 ms–141 ms</sub>** | 762 ms<br><sub>759 ms–772 ms</sub> | 277 ms<br><sub>274 ms–294 ms</sub> | 1.2× slower | 5.0× faster | 1.8× faster |
| words | 94 ms<br><sub>93 ms–95 ms</sub> | 174 ms<br><sub>173 ms–177 ms</sub> | 316 ms<br><sub>309 ms–323 ms</sub> | **46 ms<br><sub>44 ms–47 ms</sub>** | 1.9× faster | 3.4× faster | 2.1× slower |

**Work only** (the same runs timed inside the process: load, compile and run the program, without starting Node or Python; Rust† has no runtime to start, so its column repeats the whole-process time)

| program | Tin | JavaScript | Python | Rust† | Tin vs JS | Tin vs Python | Tin vs Rust |
|---|--:|--:|--:|--:|--:|--:|--:|
| agent | 210 ms<br><sub>207 ms–211 ms</sub> | 47 ms<br><sub>47 ms–48 ms</sub> | 173 ms<br><sub>170 ms–175 ms</sub> | **31 ms<br><sub>30 ms–33 ms</sub>** | 4.5× slower | 1.2× slower | 6.8× slower |
| fannkuch | 151 ms<br><sub>150 ms–151 ms</sub> | 138 ms<br><sub>137 ms–139 ms</sub> | 2.09 s<br><sub>2.03 s–2.13 s</sub> | **130 ms<br><sub>130 ms–130 ms</sub>** | 1.1× slower | 14× faster | 1.2× slower |
| fib | 33 ms<br><sub>31 ms–35 ms</sub> | 76 ms<br><sub>75 ms–76 ms</sub> | 658 ms<br><sub>652 ms–668 ms</sub> | **25 ms<br><sub>25 ms–25 ms</sub>** | 2.3× faster | 20× faster | 1.3× slower |
| json | 64 ms<br><sub>63 ms–65 ms</sub> | **50 ms<br><sub>49 ms–50 ms</sub>** | 106 ms<br><sub>105 ms–110 ms</sub> | — | 1.3× slower | 1.6× faster | — |
| mandelbrot | 48 ms<br><sub>48 ms–49 ms</sub> | 45 ms<br><sub>45 ms–45 ms</sub> | 1.21 s<br><sub>1.20 s–1.22 s</sub> | **45 ms<br><sub>45 ms–46 ms</sub>** | 1.1× slower | 25× faster | 1.1× slower |
| nbody | 23 ms<br><sub>22 ms–24 ms</sub> | 22 ms<br><sub>22 ms–22 ms</sub> | 1.11 s<br><sub>1.10 s–1.12 s</sub> | **14 ms<br><sub>14 ms–14 ms</sub>** | 1.0× slower | 49× faster | 1.7× slower |
| regex | 38 ms<br><sub>38 ms–38 ms</sub> | **16 ms<br><sub>15 ms–16 ms</sub>** | 32 ms<br><sub>30 ms–33 ms</sub> | — | 2.4× slower | 1.2× slower | — |
| sieve | 62 ms<br><sub>57 ms–63 ms</sub> | 68 ms<br><sub>67 ms–70 ms</sub> | 1.58 s<br><sub>1.55 s–1.70 s</sub> | **20 ms<br><sub>19 ms–20 ms</sub>** | 1.1× faster | 26× faster | 3.1× slower |
| sort | 42 ms<br><sub>41 ms–42 ms</sub> | 341 ms<br><sub>338 ms–353 ms</sub> | 747 ms<br><sub>742 ms–772 ms</sub> | **35 ms<br><sub>34 ms–35 ms</sub>** | 8.2× faster | 18× faster | 1.2× slower |
| sortby | 203 ms<br><sub>200 ms–204 ms</sub> | 340 ms<br><sub>337 ms–350 ms</sub> | 810 ms<br><sub>798 ms–834 ms</sub> | **35 ms<br><sub>34 ms–35 ms</sub>** | 1.7× faster | 4.0× faster | 5.9× slower |
| spectral | 33 ms<br><sub>33 ms–34 ms</sub> | 24 ms<br><sub>23 ms–24 ms</sub> | 1.39 s<br><sub>1.37 s–1.47 s</sub> | **18 ms<br><sub>18 ms–18 ms</sub>** | 1.4× slower | 42× faster | 1.9× slower |
| trees ⚠ noisy | 126 ms<br><sub>126 ms–133 ms</sub> | **96 ms<br><sub>95 ms–111 ms</sub>** | 748 ms<br><sub>746 ms–757 ms</sub> | 277 ms<br><sub>274 ms–294 ms</sub> | 1.3× slower | 5.9× faster | 2.2× faster |
| words | 66 ms<br><sub>65 ms–66 ms</sub> | 146 ms<br><sub>146 ms–149 ms</sub> | 297 ms<br><sub>290 ms–305 ms</sub> | **46 ms<br><sub>44 ms–47 ms</sub>** | 2.2× faster | 4.5× faster | 1.4× slower |

**Peak memory** (max RSS over the runs in MiB, lower is better)

| program | Tin | JavaScript | Python | Rust |
|---|--:|--:|--:|--:|
| hello | 67.6 | 52.8 | 18.3 | 1.9 |
| agent | 215.8 | 70.7 | 19.5 | 2.4 |
| fannkuch | 70.6 | 57.8 | 18.5 | 1.9 |
| fib | 70.3 | 56.6 | 18.3 | 1.9 |
| json | 165.5 | 212.6 | 104.3 | — |
| mandelbrot | 70.7 | 59.6 | 18.4 | 1.9 |
| nbody | 70.5 | 60.4 | 18.8 | 1.9 |
| regex | 86.5 | 95.0 | 27.3 | — |
| sieve | 80.2 | 133.8 | 94.6 | 11.5 |
| sort | 109.8 | 139.2 | 123.7 | 27.0 |
| sortby | 109.8 | 139.2 | 154.2 | 27.0 |
| spectral | 70.6 | 59.9 | 18.6 | 2.0 |
| trees | 79.2 | 285.9 | 26.2 | 10.1 |
| words | 154.7 | 211.3 | 134.2 | 48.6 |

**Tin without Node** (whole process, startup included, median; peak RSS below; wasmtime 50.0.1 (c307ec81d 2026-10-29) compiles the module on every run; — = the target refuses the program)

| program | Tin on Node | Tin WASI (wasmtime) | Tin native | JavaScript | Rust | native vs JS | native vs Rust |
|---|--:|--:|--:|--:|--:|--:|--:|
| hello | 30 ms<br><sub>67.6 MiB</sub> | 6.1 ms<br><sub>12.5 MiB</sub> | **3.1 ms**<br><sub>1.8 MiB</sub> | 24 ms<br><sub>52.8 MiB</sub> | 3.4 ms<br><sub>1.9 MiB</sub> | 7.6× faster | 1.1× faster |
| agent | 242 ms<br><sub>215.8 MiB</sub> | 245 ms<br><sub>13.5 MiB</sub> | 159 ms<br><sub>2.2 MiB</sub> | 72 ms<br><sub>70.7 MiB</sub> | **31 ms**<br><sub>2.4 MiB</sub> | 2.2× slower | 5.2× slower |
| fannkuch | 178 ms<br><sub>70.6 MiB</sub> | 174 ms<br><sub>12.5 MiB</sub> | 141 ms<br><sub>1.9 MiB</sub> | 162 ms<br><sub>57.8 MiB</sub> | **130 ms**<br><sub>1.9 MiB</sub> | 1.2× faster | 1.1× slower |
| fib | 61 ms<br><sub>70.3 MiB</sub> | 77 ms<br><sub>12.5 MiB</sub> | 41 ms<br><sub>1.9 MiB</sub> | 99 ms<br><sub>56.6 MiB</sub> | **25 ms**<br><sub>1.9 MiB</sub> | 2.4× faster | 1.7× slower |
| json | 92 ms<br><sub>165.5 MiB</sub> | 81 ms<br><sub>104.8 MiB</sub> | **50 ms**<br><sub>93.9 MiB</sub> | 76 ms<br><sub>212.6 MiB</sub> | — | 1.5× faster | — |
| mandelbrot | 75 ms<br><sub>70.7 MiB</sub> | 53 ms<br><sub>12.5 MiB</sub> | **44 ms**<br><sub>1.9 MiB</sub> | 69 ms<br><sub>59.6 MiB</sub> | 45 ms<br><sub>1.9 MiB</sub> | 1.6× faster | 1.0× faster |
| nbody | 51 ms<br><sub>70.5 MiB</sub> | 39 ms<br><sub>12.5 MiB</sub> | 21 ms<br><sub>1.9 MiB</sub> | 46 ms<br><sub>60.4 MiB</sub> | **14 ms**<br><sub>1.9 MiB</sub> | 2.2× faster | 1.5× slower |
| regex | 66 ms<br><sub>86.5 MiB</sub> | 39 ms<br><sub>26.9 MiB</sub> | **27 ms**<br><sub>15.7 MiB</sub> | 40 ms<br><sub>95.0 MiB</sub> | — | 1.5× faster | — |
| sieve | 89 ms<br><sub>80.2 MiB</sub> | 47 ms<br><sub>22.1 MiB</sub> | 24 ms<br><sub>11.4 MiB</sub> | 93 ms<br><sub>133.8 MiB</sub> | **20 ms**<br><sub>11.5 MiB</sub> | 3.9× faster | 1.2× slower |
| sort | 69 ms<br><sub>109.8 MiB</sub> | 40 ms<br><sub>51.4 MiB</sub> | **27 ms**<br><sub>40.8 MiB</sub> | 365 ms<br><sub>139.2 MiB</sub> | 35 ms<br><sub>27.0 MiB</sub> | 13× faster | 1.3× faster |
| sortby | 229 ms<br><sub>109.8 MiB</sub> | 236 ms<br><sub>51.4 MiB</sub> | 161 ms<br><sub>40.8 MiB</sub> | 365 ms<br><sub>139.2 MiB</sub> | **35 ms**<br><sub>27.0 MiB</sub> | 2.3× faster | 4.7× slower |
| spectral | 61 ms<br><sub>70.6 MiB</sub> | 51 ms<br><sub>12.5 MiB</sub> | 24 ms<br><sub>1.9 MiB</sub> | 47 ms<br><sub>59.9 MiB</sub> | **18 ms**<br><sub>2.0 MiB</sub> | 1.9× faster | 1.4× slower |
| trees | 154 ms<br><sub>79.2 MiB</sub> | 189 ms<br><sub>20.5 MiB</sub> | **120 ms**<br><sub>9.9 MiB</sub> | 123 ms<br><sub>285.9 MiB</sub> | 277 ms<br><sub>10.1 MiB</sub> | 1.0× faster | 2.3× faster |
| words | 94 ms<br><sub>154.7 MiB</sub> | 79 ms<br><sub>96.1 MiB</sub> | 50 ms<br><sub>85.3 MiB</sub> | 174 ms<br><sub>211.3 MiB</sub> | **46 ms**<br><sub>48.6 MiB</sub> | 3.5× faster | 1.1× slower |

**File size in KiB** (built 2026-12-18, Tin 0.1.0 (cb9c71b5))

The first five columns are native executables. The Tin modules in the last two need a separate host. No extra stripping or compression. Shared libraries and hosts are excluded. A dash means no comparable file was built.

| program | Tin | C | Rust | Zig | Go | Tin Wasm | Tin WASI |
|---|--:|--:|--:|--:|--:|--:|--:|
| hello | 105.3 | 32.6 | 460.7 | 387.4 | 2372.8 | 1.1 | 106.1 |
| agent | 406.4 | — | 522.4 | — | — | 7.5 | 217.1 |
| fannkuch | 122.3 | 32.9 | 461.0 | 387.6 | 2372.9 | 7.8 | 114.1 |
| fib | 122.2 | 32.7 | 460.7 | 387.6 | 2373.0 | 4.9 | 110.2 |
| json | 172.7 | — | — | 462.9 | 3679.1 | 41.5 | 147.2 |
| mandelbrot | 122.2 | 32.7 | 460.7 | 387.7 | 2373.0 | 5.6 | 110.7 |
| nbody | 139.2 | 48.8 | 497.7 | 403.8 | 2374.3 | 10.0 | 116.7 |
| regex | 271.3 | 33.3 | — | — | 2784.6 | 75.6 | 195.9 |
| sieve | 122.3 | 32.7 | 460.7 | 387.4 | 2372.9 | 6.0 | 111.0 |
| sort | 122.6 | 33.0 | 477.9 | 404.2 | 2390.7 | 9.4 | 114.8 |
| sortby | 122.6 | 33.0 | 478.1 | 404.2 | 2390.6 | 8.7 | 114.1 |
| spectral | 123.1 | 32.8 | 497.6 | 403.7 | 2373.0 | 7.8 | 113.5 |
| trees | 122.4 | 32.8 | 461.1 | 387.9 | 2373.0 | 6.2 | 112.1 |
| words | 139.7 | 49.3 | 482.2 | 404.7 | 2423.6 | 16.7 | 122.6 |

**Compile time** (median wall time; Python and JavaScript have no separate compile step)

| program | `tin build` | `rustc -C opt-level=3` | `cc -O2` | `go build` | `zig build-exe -O ReleaseFast` |
|---|--:|--:|--:|--:|--:|
| hello | 68 ms | 72 ms | 36 ms | 38 ms | 3.39 s |
| agent | 77 ms | 206 ms | — | — | — |
| fannkuch | 76 ms | 103 ms | 46 ms | 39 ms | 3.45 s |
| fib | 72 ms | 74 ms | 37 ms | 39 ms | 3.45 s |
| json | 92 ms | — | — | 42 ms | 4.22 s |
| mandelbrot | 75 ms | 76 ms | 39 ms | 41 ms | 3.48 s |
| nbody | 78 ms | 110 ms | 49 ms | 38 ms | 3.57 s |
| regex | 123 ms | — | 48 ms | 39 ms | — |
| sieve | 75 ms | 83 ms | 42 ms | 39 ms | 3.51 s |
| sort | 78 ms | 151 ms | 44 ms | 39 ms | 3.77 s |
| sortby | 77 ms | 152 ms | 44 ms | 39 ms | 3.77 s |
| spectral | 75 ms | 97 ms | 48 ms | 39 ms | 3.61 s |
| trees | 77 ms | 83 ms | 42 ms | 39 ms | 3.52 s |
| words | 83 ms | 167 ms | 55 ms | 39 ms | 3.88 s |

**Tin over time** (median run time of every recorded run on Apple M5 Pro; the other languages did not change, so the Tin vs JS ratio is in brackets)

| run | Tin commit | hello | agent | fannkuch | fib | json | mandelbrot | nbody | regex | sieve | sort | sortby | spectral | trees | words |
|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| 2026-11-15 17:15 | 0f521ef | 51 ms <sub>(1.94×)</sub> | 266 ms <sub>(3.74×)</sub> | — | 79 ms <sub>(0.79×)</sub> | — | 98 ms <sub>(1.45×)</sub> | 92 ms <sub>(1.95×)</sub> | — | 178 ms <sub>(1.96×)</sub> | 254 ms <sub>(0.69×)</sub> | — | — | 180 ms <sub>(1.25×)</sub> | 1.12 s <sub>(6.14×)</sub> |
| 2026-11-15 17:27 | 8a29679 | 51 ms <sub>(2.11×)</sub> | 303 ms <sub>(4.26×)</sub> | — | 81 ms <sub>(0.82×)</sub> | — | 95 ms <sub>(1.40×)</sub> | 94 ms <sub>(2.09×)</sub> | — | 141 ms <sub>(1.54×)</sub> | 241 ms <sub>(0.64×)</sub> | — | — | 177 ms <sub>(1.21×)</sub> | 1.04 s <sub>(5.89×)</sub> |
| 2026-11-15 17:34 | b9a41a8 | 51 ms <sub>(2.04×)</sub> | 320 ms <sub>(4.50×)</sub> | — | 77 ms <sub>(0.75×)</sub> | — | 100 ms <sub>(1.45×)</sub> | 141 ms <sub>(3.11×)</sub> | — | 141 ms <sub>(1.58×)</sub> | 239 ms <sub>(0.66×)</sub> | — | — | 175 ms <sub>(1.24×)</sub> | 1.04 s <sub>(5.92×)</sub> |
| 2026-11-15 17:36 | b9a41a8 | 50 ms <sub>(2.00×)</sub> | 301 ms <sub>(3.83×)</sub> | — | 84 ms <sub>(0.86×)</sub> | — | 103 ms <sub>(1.51×)</sub> | 91 ms <sub>(1.92×)</sub> | — | 151 ms <sub>(1.58×)</sub> | 244 ms <sub>(0.64×)</sub> | — | — | 181 ms <sub>(1.26×)</sub> | 1.07 s <sub>(4.85×)</sub> |
| 2026-11-15 20:13 | e63f049 | 40 ms <sub>(1.26×)</sub> | 307 ms <sub>(2.64×)</sub> | — | 79 ms <sub>(0.80×)</sub> | — | 73 ms <sub>(1.08×)</sub> | 109 ms <sub>(2.39×)</sub> | — | 127 ms <sub>(0.98×)</sub> | 228 ms <sub>(0.62×)</sub> | — | — | 157 ms <sub>(0.37×)</sub> | 1.03 s <sub>(5.90×)</sub> |
| 2026-11-15 20:20 | 2581fde | 29 ms <sub>(1.17×)</sub> | 291 ms <sub>(3.95×)</sub> | — | 56 ms <sub>(0.56×)</sub> | — | 76 ms <sub>(1.09×)</sub> | 74 ms <sub>(1.46×)</sub> | — | 128 ms <sub>(1.27×)</sub> | 220 ms <sub>(0.60×)</sub> | — | — | 216 ms <sub>(1.74×)</sub> | 1.01 s <sub>(5.76×)</sub> |
| 2026-11-15 20:26 | 87baf1a | 28 ms <sub>(1.12×)</sub> | 315 ms <sub>(4.42×)</sub> | — | 55 ms <sub>(0.56×)</sub> | — | 72 ms <sub>(1.06×)</sub> | 69 ms <sub>(1.51×)</sub> | — | 119 ms <sub>(1.30×)</sub> | 220 ms <sub>(0.60×)</sub> | — | — | 215 ms <sub>(1.76×)</sub> | 114 ms <sub>(0.65×)</sub> |
| 2026-11-15 20:33 | ee15f9f | 29 ms <sub>(1.20×)</sub> | 218 ms <sub>(3.02×)</sub> | — | 55 ms <sub>(0.48×)</sub> | — | 74 ms <sub>(1.08×)</sub> | 69 ms <sub>(1.53×)</sub> | — | 133 ms <sub>(1.37×)</sub> | 232 ms <sub>(0.59×)</sub> | — | — | 232 ms <sub>(1.85×)</sub> | 119 ms <sub>(0.66×)</sub> |
| 2026-11-15 20:44 | 94c5281 | 43 ms <sub>(1.10×)</sub> | 301 ms <sub>(4.20×)</sub> | — | 56 ms <sub>(0.45×)</sub> | — | 82 ms <sub>(1.02×)</sub> | 84 ms <sub>(1.65×)</sub> | — | 110 ms <sub>(1.07×)</sub> | 236 ms <sub>(0.52×)</sub> | — | — | 287 ms <sub>(1.87×)</sub> | 125 ms <sub>(0.68×)</sub> |
| 2026-11-15 20:49 | 7290c40 | 28 ms <sub>(1.15×)</sub> | 241 ms <sub>(2.38×)</sub> | — | 63 ms <sub>(0.64×)</sub> | — | 73 ms <sub>(1.06×)</sub> | 70 ms <sub>(1.41×)</sub> | — | 108 ms <sub>(0.93×)</sub> | 278 ms <sub>(0.76×)</sub> | — | — | 133 ms <sub>(1.07×)</sub> | 115 ms <sub>(0.65×)</sub> |
| 2026-11-15 20:51 | 9ddb702 | 28 ms <sub>(1.11×)</sub> | 184 ms <sub>(2.57×)</sub> | — | 55 ms <sub>(0.56×)</sub> | — | 73 ms <sub>(1.05×)</sub> | 69 ms <sub>(1.51×)</sub> | — | 103 ms <sub>(1.06×)</sub> | 224 ms <sub>(0.61×)</sub> | — | — | 130 ms <sub>(1.02×)</sub> | 116 ms <sub>(0.64×)</sub> |
| 2026-11-15 20:56 | 4d4344e | 38 ms <sub>(1.08×)</sub> | 260 ms <sub>(3.67×)</sub> | — | 54 ms <sub>(0.55×)</sub> | — | 73 ms <sub>(1.06×)</sub> | 61 ms <sub>(0.90×)</sub> | — | 103 ms <sub>(0.88×)</sub> | 264 ms <sub>(0.72×)</sub> | — | — | 130 ms <sub>(0.94×)</sub> | 111 ms <sub>(0.46×)</sub> |
| 2026-11-15 21:02 | aa743b2 | 28 ms <sub>(1.12×)</sub> | 190 ms <sub>(2.68×)</sub> | — | 56 ms <sub>(0.57×)</sub> | — | 73 ms <sub>(1.06×)</sub> | 60 ms <sub>(1.31×)</sub> | — | 101 ms <sub>(0.98×)</sub> | 247 ms <sub>(0.68×)</sub> | — | — | 130 ms <sub>(1.07×)</sub> | 112 ms <sub>(0.64×)</sub> |
| 2026-11-15 21:34 | d071bd5 | 42 ms <sub>(1.21×)</sub> | 213 ms <sub>(2.99×)</sub> | — | 55 ms <sub>(0.55×)</sub> | — | 72 ms <sub>(1.04×)</sub> | 55 ms <sub>(0.85×)</sub> | — | 89 ms <sub>(0.57×)</sub> | 248 ms <sub>(0.68×)</sub> | — | — | 130 ms <sub>(1.02×)</sub> | 110 ms <sub>(0.63×)</sub> |
| 2026-11-15 21:40 | 0f26728 | 41 ms <sub>(1.14×)</sub> | 217 ms <sub>(2.32×)</sub> | — | 56 ms <sub>(0.57×)</sub> | — | 73 ms <sub>(1.06×)</sub> | 55 ms <sub>(0.88×)</sub> | — | 128 ms <sub>(1.39×)</sub> | 240 ms <sub>(0.66×)</sub> | — | — | 130 ms <sub>(1.06×)</sub> | 111 ms <sub>(0.64×)</sub> |
| 2026-11-15 21:45 | c43c135 | 27 ms <sub>(1.18×)</sub> | 146 ms <sub>(2.05×)</sub> | — | 53 ms <sub>(0.54×)</sub> | — | 71 ms <sub>(1.04×)</sub> | 56 ms <sub>(1.23×)</sub> | — | 86 ms <sub>(0.95×)</sub> | 238 ms <sub>(0.66×)</sub> | — | — | 128 ms <sub>(1.06×)</sub> | 111 ms <sub>(0.64×)</sub> |
| 2026-11-15 21:54 | 88160f4 | 25 ms <sub>(1.09×)</sub> | 145 ms <sub>(2.00×)</sub> | — | 53 ms <sub>(0.53×)</sub> | — | 71 ms <sub>(1.02×)</sub> | 54 ms <sub>(1.18×)</sub> | — | 85 ms <sub>(0.92×)</sub> | 237 ms <sub>(0.65×)</sub> | — | — | 128 ms <sub>(1.05×)</sub> | 109 ms <sub>(0.62×)</sub> |
| 2026-11-15 22:00 | 4670874 | 25 ms <sub>(1.06×)</sub> | 109 ms <sub>(1.55×)</sub> | — | 52 ms <sub>(0.53×)</sub> | — | 69 ms <sub>(1.03×)</sub> | 54 ms <sub>(1.19×)</sub> | — | 84 ms <sub>(0.94×)</sub> | 234 ms <sub>(0.65×)</sub> | — | — | 126 ms <sub>(1.05×)</sub> | 109 ms <sub>(0.63×)</sub> |
| 2026-11-15 22:10 | 00e28c0 | 25 ms <sub>(1.06×)</sub> | 110 ms <sub>(1.54×)</sub> | — | 52 ms <sub>(0.53×)</sub> | — | 69 ms <sub>(1.03×)</sub> | 54 ms <sub>(1.18×)</sub> | — | 84 ms <sub>(0.91×)</sub> | 234 ms <sub>(0.65×)</sub> | — | — | 127 ms <sub>(1.06×)</sub> | 109 ms <sub>(0.62×)</sub> |
| 2026-11-15 22:14 | 660a827 | 26 ms <sub>(1.06×)</sub> | 111 ms <sub>(1.54×)</sub> | — | 53 ms <sub>(0.53×)</sub> | — | 71 ms <sub>(1.04×)</sub> | 54 ms <sub>(1.20×)</sub> | — | 86 ms <sub>(0.93×)</sub> | 73 ms <sub>(0.20×)</sub> | — | — | 127 ms <sub>(1.03×)</sub> | 109 ms <sub>(0.63×)</sub> |
| 2026-11-15 22:21 | b9a1376 | 26 ms <sub>(1.09×)</sub> | 112 ms <sub>(1.55×)</sub> | — | 53 ms <sub>(0.54×)</sub> | — | 72 ms <sub>(1.05×)</sub> | 55 ms <sub>(1.17×)</sub> | — | 78 ms <sub>(0.81×)</sub> | 74 ms <sub>(0.20×)</sub> | — | — | 128 ms <sub>(1.05×)</sub> | 109 ms <sub>(0.62×)</sub> |
| 2026-11-27 23:12 | 09f2fb4f | 29 ms <sub>(1.18×)</sub> | 127 ms <sub>(1.76×)</sub> | 177 ms <sub>(1.09×)</sub> | 57 ms <sub>(0.57×)</sub> | 162 ms <sub>(2.08×)</sub> | 73 ms <sub>(1.05×)</sub> | 49 ms <sub>(1.04×)</sub> | 84 ms <sub>(2.09×)</sub> | 73 ms <sub>(0.78×)</sub> | 68 ms <sub>(0.19×)</sub> | 228 ms <sub>(0.63×)</sub> | 58 ms <sub>(1.25×)</sub> | 135 ms <sub>(1.12×)</sub> | 97 ms <sub>(0.56×)</sub> |
| 2026-11-28 07:46 | a3aedb52 | 28 ms <sub>(1.17×)</sub> | 123 ms <sub>(1.77×)</sub> | 171 ms <sub>(1.09×)</sub> | 54 ms <sub>(0.55×)</sub> | 144 ms <sub>(1.94×)</sub> | 71 ms <sub>(1.06×)</sub> | 46 ms <sub>(1.02×)</sub> | 82 ms <sub>(2.11×)</sub> | 71 ms <sub>(0.80×)</sub> | 65 ms <sub>(0.18×)</sub> | 223 ms <sub>(0.62×)</sub> | 57 ms <sub>(1.23×)</sub> | 146 ms <sub>(1.23×)</sub> | 96 ms <sub>(0.56×)</sub> |
| 2026-12-13 19:54 | be5f86b4 | 30 ms <sub>(1.24×)</sub> | 236 ms <sub>(3.31×)</sub> | 176 ms <sub>(1.08×)</sub> | 56 ms <sub>(0.57×)</sub> | 148 ms <sub>(1.99×)</sub> | 73 ms <sub>(1.08×)</sub> | 48 ms <sub>(1.07×)</sub> | 84 ms <sub>(2.10×)</sub> | 73 ms <sub>(0.80×)</sub> | 68 ms <sub>(0.19×)</sub> | 227 ms <sub>(0.63×)</sub> | 59 ms <sub>(1.26×)</sub> | 150 ms <sub>(1.23×)</sub> | 98 ms <sub>(0.56×)</sub> |
| 2026-12-14 19:38 | 6674783d | 31 ms <sub>(1.24×)</sub> | 245 ms <sub>(3.40×)</sub> | 179 ms <sub>(1.10×)</sub> | 59 ms <sub>(0.59×)</sub> | 133 ms <sub>(1.73×)</sub> | 75 ms <sub>(1.09×)</sub> | 50 ms <sub>(1.07×)</sub> | 86 ms <sub>(2.12×)</sub> | 88 ms <sub>(0.96×)</sub> | 70 ms <sub>(0.19×)</sub> | 229 ms <sub>(0.63×)</sub> | 60 ms <sub>(1.27×)</sub> | 153 ms <sub>(1.25×)</sub> | 102 ms <sub>(0.58×)</sub> |
| 2026-12-15 02:38 | 24021928 | 31 ms <sub>(1.27×)</sub> | 240 ms <sub>(3.36×)</sub> | 177 ms <sub>(1.10×)</sub> | 58 ms <sub>(0.58×)</sub> | 105 ms <sub>(1.40×)</sub> | 73 ms <sub>(1.07×)</sub> | 49 ms <sub>(1.09×)</sub> | 65 ms <sub>(1.60×)</sub> | 84 ms <sub>(0.92×)</sub> | 68 ms <sub>(0.19×)</sub> | 227 ms <sub>(0.63×)</sub> | 60 ms <sub>(1.28×)</sub> | 152 ms <sub>(1.08×)</sub> | 93 ms <sub>(0.53×)</sub> |
| 2026-12-15 04:20 | 4bf49f0f | 30 ms <sub>(1.26×)</sub> | 242 ms <sub>(3.36×)</sub> | 178 ms <sub>(1.10×)</sub> | 61 ms <sub>(0.61×)</sub> | 92 ms <sub>(1.20×)</sub> | 75 ms <sub>(1.09×)</sub> | 51 ms <sub>(1.10×)</sub> | 66 ms <sub>(1.64×)</sub> | 89 ms <sub>(0.95×)</sub> | 69 ms <sub>(0.19×)</sub> | 229 ms <sub>(0.63×)</sub> | 61 ms <sub>(1.28×)</sub> | 154 ms <sub>(1.25×)</sub> | 94 ms <sub>(0.54×)</sub> |
<!-- BENCH:TABLE:END -->

## What these numbers changed in the compiler

The "Tin over time" table above shows each change. Both are performance-only: the same programs print
the same output and panic in the same places.

1. **Cheaper overflow checks** (commit `23a863d`, `src/checker.ts` `arith`). Tin checks every `int`
   `+ - *` for overflow. When one side is a constant (`i + 1`, `n * 8`), the check is now one or two
   comparisons against a bound computed at compile time, done before the operation. A general multiply
   uses the exact 64-bit product instead of two float conversions. `tests/int-overflow.test.ts` checks
   every pair of edge values against BigInt arithmetic. Small gain: a few percent where integer math is hot.
2. **Optimized code for loops in `main`** (commit `8a29679`, `src/opt.ts`). V8 first compiles WebAssembly
   with a fast baseline compiler and later re-compiles hot functions with its optimizing compiler, but a
   function that is already running keeps its baseline code: WebAssembly has no on-stack replacement. A
   loop written straight in `main` runs once, so it stayed in baseline code until the end. The compiler
   now moves each outermost loop of `main` and of `test` blocks into its own function that runs 16,384
   passes per call and is called again until the loop ends; V8 optimizes it after a few calls. This is the
   biggest change in the `sieve` row. A loop with a `return` inside is left alone.
   `TIN_NO_OUTLINE=1` turns it off, and `tests/outline.test.ts` checks both ways give the same output.
   The first chunk still runs in baseline code, so the `sieve` row does not reach what V8 gives with
   `--no-liftoff`.

The `agent` row got slower between these two runs because of other runtime changes that landed in
between. Building the program with `TIN_NO_OUTLINE=1` gives the same time, so the loop outlining is not
the cause.

What the numbers point at next:

- **`words`** (fixed since): Tin's `Map` looked keys up with a linear scan. It is a hash map now
  (open addressing over insertion-ordered keys, FNV-1a for strings): `words` 1005 ms → about 90 ms.
- **`trees` memory** (fixed since): a tree passed straight into a call (`check(make(d))`) was not freed
  after the call. The compiler now frees a new array, struct or enum value passed to a call once the call
  returns (781 MB → 73 MB). Freeing every node one by one costs time: `trees` went from 156 ms to 216 ms,
  slower than JavaScript's garbage collector, which frees young objects in bulk.
- **startup** (fixed since): `tin-run.mjs` and `bin/tin` used to load the runtime from TypeScript source,
  and Node's type stripping on every start cost about 40 MB and 25 ms (`hello` 93 MB → 57 MB). They now
  import a stripped plain-JavaScript copy that `bin/load.mjs` writes to `dist/js/` and refreshes when a
  source changes.
- **`agent`** (mostly fixed since; 248 → ~85 ms): the loop now runs synchronously until
  something has to wait, plain tool calls skip the generic path, and the mock model allocates far less.
  What is left is the model, not the loop: Tin's built-in `mock` also estimates tokens and fills tool input
  from its JSON Schema, which the hand-written JavaScript loop's model doesn't do. `node bench/agent-parts.mjs`
  measures both parts, and `npm run bench` records them in `latest.json` as `agentParts`: Tin's mock
  model alone, and the agent program in Tin's runtime with the JavaScript loop's model plugged in as a
  provider (about the JavaScript loop's own time).
- **`nbody`**: per simulation step Tin takes about 25 ns and JavaScript about 19 ns in steady state (time a
  longer run to see it). Each `b.x[i]` keeps its bounds check, and V8 removes more repeated loads from
  JavaScript than from WebAssembly. Lengths and data pointers are already read once per loop.
- **`trees`**: Tin frees each node when it dies (deterministic memory, no pauses); JavaScript's collector
  frees young objects in bulk and keeps about 4× the memory to do it.
- **`hello` memory**: about 2 MB above a plain JavaScript file: Tin's runtime (one bundled file) and the
  wasm module have to be loaded into Node. Without Node, `tin-wasi` and `tin-native` use 11 MB and 2 MB.

## Rule for performance commits

A commit that changes performance ships with its numbers: the code commit first (so
`results/latest.json` names it, with no `+dirty`), then `npm run bench` on that commit and a
second commit with `results/`, in the same push. The site is built from `latest.json`, so it never
shows numbers for code that is not on `main`, or old numbers for new code.

## Reading the table honestly

- **Every program stays**, whether Tin wins it or loses it.
- **`sort` is not like-for-like.** Tin's `sort()` on `int[]` is a radix sort; the other languages compare
  elements. `sortby` is the like-for-like row: each language orders the same numbers with a function you pass
  (Python orders by a key function, which is how Python does that).
- **Integer arithmetic differs.** Tin's `+ - *` panic on overflow and every array index is checked. The
  `Rust (overflow checks)` column is the same `main.rs` built with `-C overflow-checks=on`.
- **`agent`** compares Tin's built-in agent loop with a loop written by hand in each other language, each with
  its own offline stand-in model. No network is involved.
- **Run time includes startup.** The work-only table separates it out for the scripting runtimes.

## Files

- `programs/<name>/main.{tin,py,js,rs,c,go,zig}`: the programs (not every program has every language)
- `run.mjs`: the harness (`npm run bench`)
- `report.mjs`: turns a results file into the tables above (`npm run bench:report`)
- `tin-run.mjs`: runs a compiled `.wasm` like `tin run`, without compiling, and reports its in-process time
- `js-run.mjs`, `py-run.py`: run a JS or Python program unchanged and report its in-process time
- `results/`: every recorded run (`<date>T<time>Z-<host>.json`), plus `latest.json`
- `browser/`: the in-browser race for the website (see `browser/README.md`)
- `std/`: the standard library workload by workload, Tin and JavaScript (`std/run.mjs`)

## The standard library

[Round 6 on macOS and Linux](BACKLOG.md#round-6-on-macos-and-linux) measures integer maps,
URI encoding and string operations. It includes a separate test of consecutive, sparse and
shuffled event IDs and instructions for running prebuilt binaries on Linux.

[Round 5 comparisons](BACKLOG.md#0-round-5-on-the-integration-branch) cover both the original
34 workloads and the expanded 51. The linked measurements include regressions and the effect
of splitting the native build into multiple C files.

`node bench/std/run.mjs` (`--only=json` for one group). Each workload of [std/main.tin](std/main.tin) (strings, numbers,
arrays, maps, JSON, hashing, encodings, regex, URLs, dates, closures) runs natively and under `tin run`, and the same work
in [std/main.mjs](std/main.mjs) runs on Node and Bun with JavaScript's own standard library (node:crypto for hashing,
which is native code there). Every lane prints a check of the work it did; a row whose checks differ is refused. CSV is
not like-for-like: JavaScript has no CSV reader, so its row splits on commas only.

<!-- BENCH:STD:START (generated by bench/std/run.mjs; do not edit) -->
Measured 2026-12-18 03:42 UTC on Apple M5 Pro (15 cores), load 3.56; Tin fff75130, Node v26.13.0, Bun 1.4.5. Time per operation, best of 3 runs inside each process (no startup); lower is better.

| workload | Tin native | tin run | Node | Bun | native vs best JS |
| --- | --- | --- | --- | --- | --- |
| string.append | 2.1 ns | 2.2 ns | 6.4 ns | 6.4 ns | 0.33× |
| string.interpolate | 19 ns | 18 ns | 14 ns | 27 ns | 1.39× |
| int.toString | 6.6 ns | 7.5 ns | 11 ns | 12 ns | 0.62× |
| parseInt | 7.1 ns | 7.7 ns | 9.9 ns | 4.0 ns | 1.77× |
| float.toString | 24 ns | 28 ns | 27 ns | 22 ns | 1.10× |
| float.fixed | 16 ns | 15 ns | 36 ns | 31 ns | 0.51× |
| parseFloat | 9.5 ns | 11 ns | 16 ns | 9.0 ns | 1.06× |
| split.join | 13.7 µs | 13.1 µs | 22.7 µs | 12.2 µs | 1.12× |
| string.replace | 5.3 µs | 6.9 µs | 5.3 µs | 5.9 µs | 0.99× |
| string.replace.equal | 3.2 µs | 4.8 µs | 8.6 µs | 5.6 µs | 0.57× |
| string.indexOf | 1.2 µs | 1.7 µs | 994 ns | 1.9 µs | 1.25× |
| string.lower | 6.5 µs | 6.0 µs | 2.9 µs | 18.2 µs | 2.25× |
| string.slice | 7.4 ns | 4.6 ns | 3.5 ns | 2.4 ns | 3.08× |
| string.chars | 10.8 µs | 20.8 µs | 18.4 µs | 36.1 µs | 0.59× |
| string.trim | 7.4 ns | 6.1 ns | 4.9 ns | 5.0 ns | 1.51× |
| escapeHtml | 9.1 µs | 10.1 µs | 23.5 µs | 19.1 µs | 0.48× |
| encodeUri | 1.9 µs | 2.1 µs | 2.0 µs | 1.3 µs | 1.47× |
| array.push | 0.6 ns | 1.7 ns | 2.7 ns | 2.2 ns | 0.27× |
| array.mapFilter | 2.9 ns | 7.0 ns | 26 ns | 4.2 ns | 0.69× |
| array.sum | 3.5 ns | 4.6 ns | 21 ns | 4.2 ns | 0.83× |
| sort.int | 8.8 ns | 13 ns | 187 ns | 173 ns | 0.05× |
| sortBy | 67 ns | 76 ns | 156 ns | 174 ns | 0.43× |
| map.string | 8.8 ns | 13 ns | 14 ns | 5.6 ns | 1.57× |
| map.int | 5.5 ns | 5.5 ns | 14 ns | 5.6 ns | 0.98× |
| set.string | 7.8 ns | 8.0 ns | 7.6 ns | 3.8 ns | 2.05× |
| map.words | 17 ns | 20 ns | 21 ns | 18 ns | 0.93× |
| map.urls | 12 ns | 15 ns | 15 ns | 5.7 ns | 2.02× |
| json.parse | 130.3 µs | 167.9 µs | 158.0 µs | 84.1 µs | 1.55× |
| json.stringify | 46.5 µs | 55.1 µs | 51.3 µs | 41.8 µs | 1.11× |
| json.field | 3.6 µs | 4.3 µs | 2.3 µs | 1.3 µs | 2.82× |
| sha256 | 19.4 µs | 20.4 µs | 20.8 µs | 19.8 µs | 0.98× |
| hmacSha256 | 97 ns | 854 ns | 925 ns | 320 ns | 0.30× |
| hmacSha256.64KiB | 18.5 µs | 21.1 µs | 20.9 µs | 19.9 µs | 0.93× |
| sha512 | 35.0 µs | 36.4 µs | 35.5 µs | 35.0 µs | 1.00× |
| sha1 | 21.1 µs | 20.5 µs | 20.5 µs | 19.8 µs | 1.07× |
| hmacSha512 | 274 ns | 1.2 µs | 1.0 µs | 496 ns | 0.55× |
| base64 | 12.6 µs | 16.3 µs | 12.5 µs | 9.9 µs | 1.28× |
| hex | 15.2 µs | 41.5 µs | 45.7 µs | 9.3 µs | 1.63× |
| base64.encode | 3.2 µs | 5.4 µs | 4.4 µs | 3.9 µs | 0.80× |
| base64.decode | 5.0 µs | 8.3 µs | 4.7 µs | 4.7 µs | 1.07× |
| hex.encode | 2.9 µs | 12.8 µs | 10.4 µs | 2.3 µs | 1.24× |
| hex.decode | 6.2 µs | 14.3 µs | 30.6 µs | 6.7 µs | 0.92× |
| regex.findAll | 90.9 µs | 114.8 µs | 232.9 µs | 121.0 µs | 0.75× |
| regex.validate | 22 ns | 31 ns | 28 ns | 8.9 ns | 2.44× |
| regex.replace | 222.4 µs | 249.4 µs | 158.4 µs | 63.0 µs | 3.53× |
| regex.icase | 72.5 µs | 102.0 µs | 39.9 µs | 27.9 µs | 2.60× |
| regex.literal | 53.2 µs | 70.0 µs | 38.1 µs | 26.5 µs | 2.01× |
| url.parse | 153 ns | 191 ns | 192 ns | 101 ns | 1.51× |
| csv.parse | 99.3 µs | 108.1 µs | 217.1 µs | 124.7 µs | 0.80× |
| date.addDays | 108 ns | 112 ns | 355 ns | 90 ns | 1.21× |
| closure.call | 3.3 ns | 3.5 ns | 3.6 ns | 4.0 ns | 0.92× |
<!-- BENCH:STD:END -->

## HTTP hello server

`node bench/http.mjs` (needs oha). GET / → "hello" on every server in a standard library or runtime; see the header of bench/http.mjs for the method.

<!-- BENCH:HTTP:START (generated by bench/report-http.mjs; do not edit) -->
Measured 2026-12-15 02:17 UTC on Apple M5 Pro (15 cores), macOS 27.2, load average 3.04 → 10.44. oha -z 8s -c 64, keep-alive, on the same machine; 3 interleaved rounds of 8 s after a warm-up, median shown. Client and server share the machine: compare the rows, don't read them as capacity.

| server | requests/s | vs best | p50 | p99 | peak RSS | non-200 / errors |
|---|--:|--:|--:|--:|--:|--:|
| Deno.serve | 190,924 | 1.00× | 0.332 ms | 0.389 ms | 46.8 MiB | 0 / 0 |
| Bun.serve | 189,635 | 0.99× | 0.288 ms | 0.626 ms | 42.3 MiB | 0 / 0 |
| Tin native | 161,812 | 0.85× | 0.392 ms | 0.483 ms | 9.4 MiB | 0 / 0 |
| Node node:http | 141,580 | 0.74× | 0.389 ms | 0.85 ms | 91.9 MiB | 0 / 0 |
| Go net/http | 127,610 | 0.67× | 0.485 ms | 1.173 ms | 24.1 MiB | 0 / 0 |
| tin serve (Node) | 50,757 | 0.27× | 1.107 ms | 2.399 ms | 1068.2 MiB | 0 / 0 |
| Tin WASI (wasmtime serve) | 38,135 | 0.20× | 1.669 ms | 2.972 ms | 52.7 MiB | 0 / 0 |
| Python http.server | 33,268 | 0.17× | 1.641 ms | 6.433 ms | 31.7 MiB | 0 / 0 |
<!-- BENCH:HTTP:END -->
