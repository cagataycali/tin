// Fuzz the front end: mutate the examples and feed them to the compiler and the
// formatter. Every input must either compile or fail with a CompileError (or,
// for the formatter, a TinError), never crash, and never take more than a second.
//
//   node scripts/fuzz.ts [count] [seed]          default: 5000 inputs, seed 1
//   node scripts/fuzz.ts --run [count] [seed]    also run what compiles (fuel-limited,
//                                                poisoned frees): only panics are allowed,
//                                                never a trap such as out-of-bounds memory
//
// tests/fuzz.test.ts runs a small fixed slice of this on every `npm test`.

import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile, CompileError } from '../src/compiler.ts'
import { describeError, instantiate, TinPanic } from '../src/runtime.ts'
import { format } from '../src/fmt.ts'
import { TinError } from '../src/errors.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

export function corpus(): string[] {
  const dir = join(root, 'examples')
  return [
    ...readdirSync(dir).filter((f) => f.endsWith('.tin')).map((f) => readFileSync(join(dir, f), 'utf8')),
    ...readdirSync(join(dir, 'agents')).filter((f) => f.endsWith('.tin')).map((f) => readFileSync(join(dir, 'agents', f), 'utf8')),
  ]
}

const SNIPPETS = ['{', '}', '(', ')', '[', ']', '"', '\\', '&', '&&', '|>', '=>', '?', '..', '-2147483648', '2147483648', '0x', '1e309', '135Hz', '0ms', 'inout', '&x', 'spawn', 'await', 'agent', 'tool', 'guarded', 'fn', 'let', 'var', 'match', 'return', '_', '{x}', '"{', '/*', '*/', '///', '\n', ' ', 'Option<', '>', 'T[]', '[]', 'stop()', 'test "t"']

/** One random edit: delete, duplicate, swap or insert a span. */
export function mutate(src: string, rand: () => number): string {
  const pos = () => Math.floor(rand() * (src.length + 1))
  const n = 1 + Math.floor(rand() * 3)
  for (let k = 0; k < n; k++) {
    const a = pos()
    const b = Math.min(src.length, a + 1 + Math.floor(rand() * 12))
    switch (Math.floor(rand() * 4)) {
      case 0:
        src = src.slice(0, a) + src.slice(b)
        break
      case 1:
        src = src.slice(0, b) + src.slice(a, b) + src.slice(b)
        break
      case 2: {
        const c = pos()
        const piece = src.slice(a, b)
        const rest = src.slice(0, a) + src.slice(b)
        src = rest.slice(0, c) + piece + rest.slice(c)
        break
      }
      default:
        src = src.slice(0, a) + SNIPPETS[Math.floor(rand() * SNIPPETS.length)] + src.slice(a)
    }
  }
  return src
}

export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1
  return () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 0x100000000)
}

export interface Finding {
  input: string
  problem: string
}

/** Run `count` mutated inputs; return the ones that crashed or were slow. */
export function fuzz(count: number, seed: number): Finding[] {
  const files = corpus()
  const rand = rng(seed)
  const found: Finding[] = []
  for (let i = 0; i < count; i++) {
    const input = mutate(files[Math.floor(rand() * files.length)], rand)
    const t0 = performance.now()
    try {
      compile(input, 'fuzz.tin')
    } catch (e) {
      if (!(e instanceof CompileError)) found.push({ input, problem: `compile crashed: ${(e as Error)?.stack ?? e}` })
    }
    try {
      const out = format(input)
      if (format(out) !== out) found.push({ input, problem: 'fmt is not idempotent' })
    } catch (e) {
      if (!(e instanceof TinError)) found.push({ input, problem: `fmt crashed: ${(e as Error)?.message ?? e}` })
    }
    const ms = performance.now() - t0
    if (ms > 1000) found.push({ input, problem: `slow: ${ms.toFixed(0)} ms` })
  }
  return found
}

/**
 * Run mutated examples that compile, with fuel and poisoned frees. A panic is fine (the
 * program did something wrong and was stopped); a wasm trap means the compiler emitted bad
 * code or freed something still in use.
 */
export async function runFuzz(count: number, seed: number): Promise<Finding[]> {
  const files = corpus().filter((f) => !f.includes('model: "claude') && !f.includes('input('))
  const rand = rng(seed)
  const found: Finding[] = []
  for (let i = 0; i < count; i++) {
    const input = mutate(files[Math.floor(rand() * files.length)], rand)
    let wasm: Uint8Array
    try {
      wasm = compile(input, 'fuzz.tin', { action: true, poison: true }).wasm
    } catch {
      continue
    }
    try {
      const inst = await instantiate(wasm, { write: () => {}, fuel: 200_000, approve: async () => false, input: async () => '' })
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([inst.run(), new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), 2000)))]).finally(() => clearTimeout(timer))
    } catch (e) {
      if (e instanceof TinPanic) continue
      const msg = describeError(e)
      if (/timeout|fuel|out of memory|stack overflow/.test(msg)) continue
      found.push({ input, problem: `run trapped: ${msg}` })
    }
  }
  return found
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2)
  const run = args[0] === '--run'
  if (run) args.shift()
  const count = Number(args[0] ?? (run ? 2000 : 5000))
  const seed = Number(args[1] ?? 1)
  const t0 = performance.now()
  const found = run ? await runFuzz(count, seed) : fuzz(count, seed)
  for (const f of found.slice(0, 10)) console.log(`--- ${f.problem}\n${f.input}\n`)
  console.log(`${count} inputs, seed ${seed}: ${found.length} problem(s) in ${((performance.now() - t0) / 1000).toFixed(1)} s`)
  process.exit(found.length ? 1 : 0)
}
