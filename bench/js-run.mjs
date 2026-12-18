// Runs a JavaScript bench program and writes `__inproc_ms=<ms>` to stderr: the time to load,
// parse and run it, without Node's own startup. The program itself is unchanged.
//   node bench/js-run.mjs main.js
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const t0 = performance.now()
await import(pathToFileURL(resolve(process.argv[2])).href)
process.stderr.write(`\n__inproc_ms=${performance.now() - t0}\n`)
