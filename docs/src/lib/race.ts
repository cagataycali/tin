// The race on /bench/race/: the same bench programs the benchmark table uses (bench/programs/<name>/main.*),
// run in this browser. Tin is compiled at build time to a .wasm file (served from /race/<name>.wasm),
// JS and Python run from their source. Nothing here is a recorded number: every time is measured live.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { programs } from './bench'

const root = fileURLToPath(new URL('../../../', import.meta.url))
/** Programs that fit a browser race: pure compute, no Node-only APIs. */
export const raceNames = ['fib', 'mandelbrot', 'nbody', 'sieve']
export const race = raceNames.map((name) => {
  const p = programs.find((x) => x.name === name)!
  const read = (ext: string) => readFileSync(`${root}bench/programs/${name}/main.${ext}`, 'utf8')
  return { name, title: p.title, expected: p.output, tin: read('tin'), js: read('js'), py: read('py') }
})
export const pyodideVersion = '0.29.5'
