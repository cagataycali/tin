// Use-after-free guard for the compiler's frees (owned locals, temporary strings, loop
// snapshots). Every example, and the value-semantics programs, run again with poisoned
// memory: a freed block is filled with 0xAB and never reused, and a double free traps.
// If the compiler ever frees something still in use, the output here changes or traps.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { describeError, instantiate } from '../src/runtime.ts'
import { scriptedVoice } from './helpers.ts'
import { nodeFs } from '../src/fs-node.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

async function runPoisoned(src: string, replay?: unknown, files = false): Promise<string> {
  let out = ''
  const { wasm } = compile(src, 'test.tin', { poison: true })
  const inst = await instantiate(wasm, { write: (t) => (out += t), replay: replay as any, voice: /\bmic\(\)/.test(src) ? scriptedVoice() : undefined, fs: files ? nodeFs : undefined, compile: (s: string, f?: string, o?: any) => compile(s, f, { ...o, poison: true }) })
  try {
    await inst.run()
  } catch (e) {
    out += `\n<${describeError(e)}>`
  }
  return out
}

/** Examples that read files of the repository (tests/fixtures), as in tests/examples.test.ts. */
const FILES = new Set(['agents/openai-media.tin'])

const files = [
  ...readdirSync(join(root, 'examples')).filter((f) => f.endsWith('.tin')),
  ...readdirSync(join(root, 'examples/agents')).filter((f) => f.endsWith('.tin')).map((f) => 'agents/' + f),
  ...readdirSync(join(root, 'examples/robots')).filter((f) => f.endsWith('.tin')).map((f) => 'robots/' + f),
]

test('every example prints the same with poisoned frees', async () => {
  for (const file of files) {
    const name = file.replace('/', '-').replace(/\.tin$/, '')
    const tape = join(root, 'tests/tapes', name + '.json')
    const expected = join(root, 'tests/expected', name + '.out')
    if (!existsSync(expected)) continue
    // examples whose output depends on timing (now(), within) are checked by examples.test; under
    // poison they run slower and a busy machine could flip their verdicts
    const source = readFileSync(join(root, 'examples', file), 'utf8')
    if (/now\(\)|within\(/.test(source)) continue
    const replay = existsSync(tape) ? JSON.parse(readFileSync(tape, 'utf8')) : undefined
    const out = await runPoisoned(readFileSync(join(root, 'examples', file), 'utf8'), replay, FILES.has(file))
    assert.equal(out, readFileSync(expected, 'utf8'), file)
  }
})

const PROGRAMS: [string, string][] = [
  ['nested copies', 'var g = [[1], [2]]\nlet snap = g\ng[0].push(5)\nprint("{snap[0].len} {g[0].len}")'],
  ['block results', 'let r = { let a = [1, 2]\n let b = a\n b }\nlet s = { let c = [[5]]\n c[0] }\nprint(r)\nprint(s)'],
  ['callee keeps and returns', 'type Bag = { items: int[] }\nfn wrap(xs: int[]): Bag => Bag { items: xs }\nfn same(xs: int[]): int[] => xs\nfn main2(): string {\n  var v = [1]\n  let b = wrap(v)\n  let s = same(v)\n  v.push(2)\n  "{b.items.len} {s.len} {v.len}"\n}\nprint(main2())'],
  ['reassign and replace', 'var rows: int[][] = []\nfor i in 0..50 { rows.push([i, i]) }\nfor i in 0..50 { rows[i] = [i] }\nvar xs = [1]\nfor i in 0..50 { xs = [i, i, i] }\nprint("{rows[49]} {xs}")'],
  ['loop snapshot', 'var rows = [[1], [2]]\nvar n = 0\nfor row in rows { rows[0] = [9, 9]\n n += row.len }\nprint("{n} {rows[0]}")'],
  ['strings', 'var names: string[] = []\nfor i in 0..20 { names.push("n{i}") }\nvar m: Map<string, int> = newMap()\nfor i in 0..20 { m.set("k{i}", i) }\nlet joined = "{names[3]}-{names[19]}"\nprint("{joined} {m.get("k7").unwrap()} {"tick {1}".len}")'],
  ['? on a borrowed Result', 'fn main2(): string {\n  var out = ""\n  for i in 0..3 {\n    let a: Result<string, string> = Err("bad {i}")\n    let b = pass(a)\n    let c: Result<string, string> = Ok("good {i}")\n    out = out + "{b} {pass(c)} "\n  }\n  out\n}\nfn pass(r: Result<string, string>): Result<string, string> {\n  let v = r?\n  Ok(v + "!")\n}\nprint(main2())'],
  ['payloads out of matches, unwrap and maps', 'var m: Map<string, string[]> = newMap()\nm.set("a", ["x", "y"])\nlet got = m.get("a").unwrap()\nlet first = match m.get("a") { Some(xs) => xs[0], None => "" }\nvar o: Option<string> = Some("kept {got.len}")\nlet inner = o.unwrap()\no = None\nprint("{got} {first} {inner}")'],
  ['string appends in place', 'var acc = ""\nfor i in 0..300 { acc = acc + "x{i}" }\nvar t = "ab"\nt = t + t\nt += t\nvar keep = "k"\nlet before = keep\nkeep += "-more"\nvar r = ""\nfor i in 0..5 {\n  if i == 3 { r = "" }\n  r += "{i}" + str(i)\n}\nvar parts: string[] = []\nvar line = ""\nfor w in ["a", "b", "c"] {\n  line += w\n  parts.push(line)\n}\nprint("{acc.len} {t} {before} {keep} {r} {parts}")'],
  ['owned lets in loops', 'var p = P { j: [1.0, 2.0] }\nvar t = 0.0\nfor i in 0..100 { let q = p\n p.j[0] = float(i)\n t += q.j[0] }\nprint(t)'],
]

for (const [name, body] of PROGRAMS) {
  test(`poisoned: ${name}`, async () => {
    const types = 'type P = { j: float[] }\n'
    const src0 = body.includes('fn main2') ? body.replace(/\nprint\(main2\(\)\)$/, '\nfn main() { print(main2()) }') : `fn main() {\n${body}\n}`
    const src = types + src0
    const normal = await runPoisoned(src.replace(/^/, ''), undefined) // poisoned
    const { wasm } = compile(src, 'plain.tin')
    let plain = ''
    await (await instantiate(wasm, { write: (t) => (plain += t) })).run()
    assert.equal(normal, plain)
    assert.doesNotMatch(normal, /</)
  })
}

// Programs written to attack ownership (tests/poison/*.tin): same output poisoned and plain.
for (const f of readdirSync(join(root, 'tests/poison')).filter((x) => x.endsWith('.tin'))) {
  test(`poisoned: tests/poison/${f}`, async () => {
    const src = readFileSync(join(root, 'tests/poison', f), 'utf8')
    const poisoned = await runPoisoned(src)
    let plain = ''
    await (await instantiate(compile(src, 'plain.tin').wasm, { write: (t) => (plain += t) })).run()
    assert.equal(poisoned, plain)
    assert.doesNotMatch(poisoned, /</)
  })
}
