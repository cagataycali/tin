# Contributing to Tin

Bug reports, fixes and small features are welcome. For a larger change, open an issue first.

## Set up

On macOS or Linux you need a C compiler (`cc`), `gzip`, `sha256sum` or `shasum`, and Node 24 or newer
for the full suite (CI uses 26). Install Mbed TLS before building so the native compiler has HTTPS.
The bootstrap itself needs no Node. The full golden suite runs JavaScript and Python examples
through `node` and `python3` on PATH. Its offline replays link Mbed TLS, and the mesh examples
link zenoh-c. The installation scripts use curl, tar, bzip2, make and unzip.

```sh
sh scripts/install-native.sh  # wabt and Mbed TLS into ~/.tin: some tests of native builds fail without them
sh scripts/install-native.sh zenoh   # static zenoh-c for the mesh examples
sh bootstrap.sh               # build/tin, the compiler written in Tin, from the committed seed
npm ci
npm run typecheck             # strict check of the TypeScript compiler and runtime in src/
./bin/tin run examples/01-hello.tin   # the TypeScript tin
build/tin run examples/01-hello.tin   # the native tin
sh scripts/gen-check.sh       # compare the Tin generator's output with the checked-in compiler sources
npm test                      # no keys, no model calls, no real mesh; builds build/tin first if it is missing
sh tests/golden.sh            # compare native output with the recorded examples
```

Some tests are skipped until their tools are installed: `wasmtime` for WASI and
`npm --prefix editors/tree-sitter-tin ci` for the tree-sitter grammar.

For a quick check after bootstrapping, run `sh tests/golden.sh --filter 01-hello`.
The full runner lists expected native differences separately. Each one has a reason in
[`tests/golden/native-gaps.tsv`](tests/golden/native-gaps.tsv).

## The seed

`bootstrap/seed.wasm.gz` is the compiler as a WebAssembly module. `bootstrap.sh` refuses it unless its sha256 is the one
in `bootstrap/seed.txt`, translates it to C with `bootstrap/w2c.c`, and has it build `compiler/` until the output
reproduces itself.

- `sh bootstrap.sh verify-seed` fails unless the sources build exactly the committed seed. The seed takes part in that
  build, so this shows that seed and sources agree.
- To check without running the seed, build the same module with the TypeScript compiler and compare the two sums
  (they were equal when the seed was made; needs `sh scripts/install-native.sh tls` first):

  ```sh
  mkdir -p /tmp/seed/bin /tmp/seed/wasm2c && cp bootstrap/wasm-rt/* /tmp/seed/wasm2c/
  cc -std=gnu11 -O2 -o /tmp/seed/bin/wasm2c bootstrap/w2c.c
  TIN_WASM2C=/tmp/seed/bin/wasm2c TIN_W2C_KEEP=/tmp/seed/tinc.wasm ./bin/tin build compiler/tinc.tin --native -o /tmp/seed/tinc
  shasum -a 256 /tmp/seed/tinc.wasm; grep sha256= bootstrap/seed.txt
  ```

## Where things are

| Path | What |
| --- | --- |
| `src/` | compiler, runtime, agent loop, model providers, CLI (TypeScript) |
| `compiler/` | the same compiler written in Tin |
| `bootstrap/`, `bootstrap.sh` | build `tin` with a C compiler |
| `std/` | standard modules written in Tin |
| `examples/`, `tests/` | every example runs in `npm test` against its expected output |
| `docs/` | docs site and playground (`npm run docs`) |
| `editors/` | grammars and editor support |
| `cloud/`, `site/` | the tin.ad platform and its pages |

`AGENTS.md` has the file map and step-by-step recipes for adding a language feature, a library function, a model
provider or a command. `DESIGN.md` says why Tin is the way it is.

## Before a pull request

- Add a test that fails without your change. Keep tests offline: use `model: "mock"`, a scripted model or a tape.
- `npm test` passes.
- You changed `src/` or `compiler/`: make the matching change in the other compiler and run `npm run parity:tinc`.
- You changed `std/` or `src/` files that are embedded: run `node scripts/std.mjs` and `node scripts/gen-std-source.ts`.
- You changed `docs/`: `npm run docs:build` passes (once: `cd docs && npx playwright install chromium`; without `rustc`,
  set `SKIP_RUST=1`).
- A speed claim comes with before and after numbers (`bench/README.md`).
- Keep one change per commit, with a subject like `area: what changed`.

Do not weaken a capability, taint or approval check to make something pass.

## Reporting bugs

A small `.tin` program and the output of `tin version` get fixed first. If a model is involved, attach a tape
(`tin run file.tin --record out.tape`) after checking it for secrets. Open work for newcomers is in
[`.github/GOOD-FIRST-ISSUES.md`](.github/GOOD-FIRST-ISSUES.md) and under `good first issue` on the issue tracker.

Security problems go through [`SECURITY.md`](SECURITY.md), not public issues. Everyone follows the
[code of conduct](CODE_OF_CONDUCT.md). Contributions are licensed under Apache-2.0.
