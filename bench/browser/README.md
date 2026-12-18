# The browser subset

`fib`, `sieve`, `mandelbrot` and `nbody` from `bench/programs`, built so a browser can race Tin
(WebAssembly) against JavaScript. Same sources, same sizes, same expected output as the native table.

```sh
npm run bench:browser                       # builds bench/browser/dist (git-ignored, like every dist/)
cd bench/browser/dist && python3 -m http.server 8000
# open http://localhost:8000 and press Run
```

`dist/` has no build step of its own and no dependencies: plain ES modules, `.wasm` files and a JSON
manifest. The Tin runtime in `dist/runtime/` is `src/runtime.ts` and its imports with the types stripped
by Node's own `stripTypeScriptTypes`, so it is the same code the CLI runs. `npm run bench` rebuilds `dist/`
after every run, so `expected` always matches `results/latest.json`.

The race on /bench/race/ (`docs/src/components/Race.astro`) reads the same
`bench/programs` sources and compiles them while the site is built. This folder is the framework-free
version of the same thing and the reference for the interface below.

## Files in `dist/`

| file | what it is |
|---|---|
| `manifest.json` | `{ built, programs: [{ name, title, wasm, js, tin, expected }] }`; `expected` is the native run's exact stdout |
| `<name>.wasm` | the Tin program, compiled by `src/compiler.ts` |
| `<name>.js` | the JavaScript version, unchanged from `bench/programs/<name>/main.js` |
| `<name>.tin` | the Tin source, for showing next to the result |
| `runtime/*.js` | the Tin runtime (`instantiate`, `describeError`, …) as plain JavaScript |
| `worker.mjs` | runs one program once in one language |
| `race.mjs` | runs the whole race and checks every output |
| `index.html` | a minimal page that uses `race.mjs` |

## Interface

**Worker** (`worker.mjs`, a module worker; a fresh one per run so no JIT state carries over):

```js
// in
{ lang: 'tin', wasm: 'fib.wasm' }     // or
{ lang: 'js', src: 'fib.js' }
// out
{ ok: true, ms: 24.5, out: 'fib(36) = 14930352\n' }
{ ok: false, error: 'index 5 out of bounds (length 3)' }
```

`ms` is `performance.now()` around the run only. Fetching the file, and for Tin compiling the `.wasm`
(`WebAssembly.compile`) and instantiating it, happen before the clock starts. JavaScript's parse and JIT
are inside its time, because a JS engine cannot separate them.

**Race** (`race.mjs`):

```js
import { loadManifest, runOnce, race } from './race.mjs'
const programs = await loadManifest()                 // the manifest's programs
const one = await runOnce(programs[0], 'tin')         // worker result + { matches: out === expected }
const rows = await race({ runs: 3, names: ['fib', 'nbody'], onResult: (row) => console.log(row) })
// row = { name, title, tin: { median, min, max, runs }, js: { median, min, max, runs } }
```

`race` runs one program at a time, Tin then JavaScript, so the two never compete for a core, and throws
if any output differs from the native run.

## Reading browser numbers

They are not the native numbers: no process start-up, a different JS engine per browser, and whatever
else the machine is doing. Tin needs WebAssembly with bulk memory and saturating conversions (every
current browser has them); these four programs don't use agents, so they don't need JSPI.
