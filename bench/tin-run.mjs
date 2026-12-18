// Runs a compiled Tin module (.wasm) the way `tin run` does, minus the compile step.
// Used by bench/run.mjs so compile time and run time are measured separately.
//   node bench/tin-run.mjs program.wasm
// On exit it writes `__inproc_ms=<ms>` to stderr: the time from loading the .wasm bytes
// (WebAssembly compile + instantiate + run), without Node's own startup.
const { readFileSync } = process.getBuiltinModule('node:fs') // not `import`: see bin/load.mjs
import { bundleUrl, load } from '../bin/load.mjs' // src/*.ts as plain JS, the way bin/tin loads them

// the runtime and providers as one bundled file when it is current (less memory), else module by module
const run = bundleUrl('run')
const { instantiate, describeError } = run ? await import(run) : await load('runtime')
const { nodeModels } = run ? await import(run) : await load('providers')

const wasm = readFileSync(process.argv[2])
const t0 = performance.now()
const instance = await instantiate(wasm, {
  write: (text) => process.stdout.write(text),
  env: (name) => process.env[name],
  models: nodeModels((name) => process.env[name]),
  approve: async () => false,
})
try {
  await instance.run()
  process.stderr.write(`\n__inproc_ms=${performance.now() - t0}\n`)
} catch (e) {
  console.error(`\npanic: ${describeError(e)}`)
  process.exit(1)
}
