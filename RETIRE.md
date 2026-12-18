# Retiring Node and TypeScript

The goal: build, test and release Tin with a C compiler and a shell. This file is the inventory: every TypeScript and
JavaScript file group, what replaces it, and its state. Nothing is deleted before its replacement is verified against it,
and deletions are separate commits.

States: **verified** (replacement exists and was checked against the TypeScript today) · **in progress**
· **todo** · **needs JS** (stays JavaScript; the smallest form is given) · **blocked**.

## What the native toolchain is made of

| piece | state |
|---|---|
| `bootstrap.sh`, `bootstrap/w2c.c`, `bootstrap/wasm-rt/`, `bootstrap/seed.wasm.gz` | build `tin` with `cc`, `gzip` and a shell; no Node, no wabt, no download (without Mbed TLS the compiler has no HTTPS) |
| `compiler/*.tin` | the compiler; byte-identical to `src/` on the test corpus (`tests/selfhost-*.test.ts`) |
| `src/native/*.c`, `src/native/*.h` | the C host of native executables (stays; C, not JS) |
| `src/*.wasm`, `wasi-shim/` | the Rust runtime shim, committed builds (stays; rebuilding needs cargo and wasm-tools; the build script is still TypeScript) |
| `tests/golden.sh`, `tests/golden/` | 1165 cases against a native `tin`, 404 of them programs from the safety tests; what the native tin cannot do yet is listed in `tests/golden/native-gaps.tsv` |
| `scripts/gen.tin`, `scripts/gen-check.sh` | the generator of six `compiler/*.tin` files, in Tin, byte for byte (the check also compares `compiler/stdnotes.tin`, still written by `scripts/gen-std-notes.ts`) |
| `web/tinc.js`, `web/node.js` | the compiler as WebAssembly for JavaScript hosts, plain JavaScript |

The seed is the compiler as a wasm module (2.3 MB gzipped). On the day it was made it was byte-identical from three
builders: the TypeScript compiler, the seed compiler built from it, and the compiler that one built. Update it with
`sh bootstrap.sh seed` whenever `compiler/` starts using something the old seed cannot compile, and at every release.

## Before `src/` can go

1. **Done:** the golden runner (native, no Node). **Done:** `serve`, `tests`, `action`, `poison` in the compiler written in Tin.
2. Every user of the TypeScript compiler moves to `web/tinc.js`, one at a time, checked identical:

| consumer | state |
|---|---|
| landing site `site/build.mjs` | **moved** |
| docs build (`docs/src/**`), `bench/browser/build.mjs` | todo (`docs/src/lib/stdlib.ts` reads the prelude's syntax tree: use `compiler/astjson.tin`) |
| playground `docs/src/lib/play-worker.ts` | `compiler/analysis.tin` has hover and completion now; size: `tinc.wasm` is 752 KB gzipped against about 211 KB of TypeScript |
| tin.ad tenant runtime and `tin run`'s runtime compiles (`code: true`, model bridge) | the compiler can now; the runtime still calls `src/compiler.ts` |
| editor core `src/analysis.ts`, `src/lsp.ts` | ported (`compiler/analysis.tin`, `compiler/lsp.tin`); the playground still runs the TypeScript one |
| commands of the Node `tin` (`src/cli.ts`, deploy, packages, repl, mcp, mesh) | native, except what `cloud/install.sh` names as still needing Node |

3. The tests that import `src/` (175 files use the compiler) run against `web/tinc.js` or become goldens:
   `node --import ./scripts/tinc-tests-hook.mjs --test "tests/**/*.test.ts"` runs the suite with the Tin compiler.
   Second full run (2638 tests, 2026-11-27): no difference in behaviour. Its two failures were a mutated input over
   the fuzz test's one-second limit on a loaded machine (the test passes alone) and a mesh discovery test that also
   fails now and then under TypeScript. Still answered by TypeScript in that run (logged by `TIN_HOOK_LOG`): the WASI
   and native layout options (`dataStart` 772 compiles, `resumable` 36, `extraSource`, `wasiServe`, `typeNames`: the
   Node back end, which `compiler/{wasi,nojs,serve,native}.tin` replace), `library` (74), one heap limit,
   and `Capabilities.whoReaches` (4: `tinc caps --reach` answers it).

Speed through `web/tinc.js` (one warm instance, `compiler/web.tin`), measured on a shared M-series Mac at load about 5,
not a benchmark: a small program 2.4 ms (35 ms with a fresh instance each time; TypeScript 0.4 ms), the first compile in
a process about 60 ms, the 1500 mutated programs of the fuzz test 2.0 s (TypeScript 0.7 s). `build/tinc.wasm` is 2.05 MB,
752 KB gzipped, 521 KB with brotli; the TypeScript compiler's sources are about 211 KB gzipped.

## Inventory

716 tracked JavaScript and TypeScript files, 111,946 lines (2026-11-27).

| group | files | lines | replaced by | state |
|---|---:|---:|---|---|
| compiler front and back end: `src/{lexer,parser,ast,checker,patterns,caps,taint,ir,opt,codegen,compiler,errors,regex-check,server-check,agent-opts,resumable,fmt,modules,dotenv,scaffold}.ts` | 20 | 12,661 | `compiler/*.tin` | verified by `tests/selfhost-*`, `tests/tinc*.test.ts`; delete last: it is the oracle, and the playground and docs build run it |
| data that lives in TS: prelude, serve and robot preludes, std sources, host table, model and robot lists, notes | 15 | 9,694 | non-TS source files + `scripts/gen.tin` | generator verified for six files; at the cut the sources are taken out once (`scripts/extract-sources.mjs`); `compiler/{host,models,robot-assets,unicode,stdnotes}.tin` become hand-kept sources and their network refreshers need Tin ports |
| WASI and native back ends: `src/wasi*.ts`, `src/ws-handlers.ts`, `src/native.ts` | 7 | 3,210 | `compiler/{wasi,nojs,serve,native,resumable}.tin` | verified for what `tests/tinc.test.ts` compares |
| editor and dev tools: analysis, lsp, repl, doc, mcp, mesh CLI, snapshots, toml | 10 | 2,602 | `compiler/{analysis,lsp,repl,doc,mcp,meshcli,fix}.tin` | ported; `repl` runs only entries that stay inside the program |
| packages: `src/pkg*.ts` | 8 | 1,756 | `compiler/{pkg,pkganalyze,semver,ed25519}.tin` | ported (`tests/tinc-pkg.test.ts`) |
| tin.ad and deploy CLI: `src/cloud-cli.ts`, `src/deploy*.ts`, `src/eip8004.ts`, `src/local-secrets.ts` | 8 | 2,326 | `compiler/cloud.tin` | tin.ad commands ported; `requests`, `traces`, `metrics`, `robots`, `register` and `deploy --target <platform>` are not (the adapters emit JavaScript wrappers: see below) |
| command line: `src/cli.ts`, `bin/`, approve policy | 4 | 1,422 | `compiler/tinc.tin` | partly; not native: `--console`, `--mic`, `--speaker`, `code: true` agents |
| voice and audio | 11 | 2,829 | none yet | todo; the browser half needs JS |
| robot hosts: MuJoCo wasm, Python bridge, policies, Feetech, renderer | 18 | 3,553 | `src/native/robot.c`, `compiler/native.tin` | partly: no camera images, hub/remote policies or Feetech natively (`src/nojs-info.ts`) |
| JavaScript runtime: `tin run`, serve, providers, otel, tapes, interop | 48 | 10,683 | the native host + `std/models/*.tin` | partly; the browser and the tin.ad Worker run this code |
| generators and self-host helpers in `scripts/` | 15 | 973 | `scripts/gen.tin`; the oracle helpers go with the oracle | partly |
| release and operator scripts | 31 | 2,699 | shell | todo (publish first) |
| tin.ad Worker: `cloud/` | 17 | 4,254 | see "needs JavaScript" | needs JS |
| tests | 303 | 40,275 | goldens run by native `tin`; the suite against `web/tinc.js` | partly; 74 files (12,150 lines) test JavaScript modules that go only with their subject |
| docs site | 124 | 8,611 | none yet (Astro) | needs Node to build |
| landing site | 7 | 567 | a Tin or shell generator | todo |
| editors: VS Code extension, tree-sitter grammar | 4 | 767 | none | needs JS |
| benchmarks | 51 | 2,353 | the `.js` programs are a compared language; the runner can be shell | todo |
| examples used by `import js` demos and syntax comparisons | 8 | 193 | stay as content, or go with `import js` | owner's call |
| tools: fuzz generators, webmodel | 7 | 518 | todo (fuzz in Tin); webmodel needs a browser | todo |

## What truly needs JavaScript

Plain JavaScript, no TypeScript, in each case.

1. **The tin.ad Worker** (`cloud/*.ts`). Cloudflare Workers start from a JavaScript module. Today the platform logic is
   4,254 lines of TypeScript, and each tenant's wasm is run by the JavaScript runtime. Smallest form now: the same files
   with types removed (mechanical, once). Smaller later: platform logic in Tin compiled to wasm behind a short JavaScript
   entry that passes requests, D1, KV and the Worker Loader through; that is new work, not a port that exists.
2. **The browser** (playground, docs Run buttons, voice and robot canvas). A page needs JavaScript to instantiate wasm
   and reach the DOM, audio and WebGPU. The playground compiles with `src/compiler.ts` today; it can load `tinc` as wasm
   instead, leaving a host (imports, JSPI) in plain JavaScript.
3. **Editors**: a VS Code extension is a JavaScript module (small: it starts `tin lsp`); tree-sitter grammars are written
   in `grammar.js` (its generated C is committed, so users need no Node).
4. **`import js` / `extern fn` to JavaScript**: the feature is calling JavaScript. Without Node it does not exist.
5. **Platform deploy wrappers** for Vercel and other JavaScript hosts: the files written for the platform are JavaScript.
6. **Docs build** (Astro) and its browser checks (Playwright) until replaced.

## The trust chain after the oracle goes

Today two independent compilers agree byte for byte. After `src/` is deleted there is one, built from a binary seed.
Before deleting: record the commit, the seed's sum, and the goldens made from verified outputs; anyone can check out that
commit and rebuild the seed with the TypeScript compiler (the same bytes).
