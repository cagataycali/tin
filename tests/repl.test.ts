// `tin repl`: every entry is compiled; bindings and declarations persist.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Repl } from '../src/repl.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

async function session(entries: string[]): Promise<string[]> {
  const r = new Repl()
  const out: string[] = []
  for (const e of entries) {
    const res = await r.eval(e)
    out.push((res.out + (res.error ? 'ERR ' + res.error.split('\n')[0] : '')).trimEnd())
  }
  return out
}

test('expressions print their value; statements do not', async () => {
  assert.deepEqual(await session(['1 + 2', 'let xs = [1, 2, 3]', 'xs.map(x => x * 10)', 'print("hi")', '"text"']), ['3', '', '[10, 20, 30]', 'hi', 'text'])
})

test('bindings persist, and earlier output is not repeated', async () => {
  assert.deepEqual(await session(['var n = 1', 'print("once")', 'n += 41', 'n']), ['', 'once', '', '42'])
})

test('declarations persist and can be redefined', async () => {
  assert.deepEqual(await session(['fn sq(x: int): int => x * x', 'sq(7)', 'fn sq(x: int): int => x + 1', 'sq(7)', 'type P = { x: int }', 'P { x: 3 }']),
    ['defined sq', '49', 'defined sq', '8', 'defined P', 'P { x: 3 }'])
})

test('a failing entry is reported and forgotten', async () => {
  assert.deepEqual(await session(['let a = 1', 'nope + a', '[1][5]', 'a + 1']),
    ['', "ERR error: unknown name 'nope'", 'ERR panic: index 5 is out of bounds for an array of length 1', '2'])
})

test('an open bracket or string means the entry continues on the next line', () => {
  assert.equal(Repl.incomplete('fn f() {'), true)
  assert.equal(Repl.incomplete('let s = "abc'), true)
  assert.equal(Repl.incomplete('let xs = [1,'), true)
  assert.equal(Repl.incomplete('1 + 2'), false)
  assert.equal(Repl.incomplete('}'), false)
})

test('agents work in the repl (mock model)', async () => {
  const out = await session(['/// Adds.\ntool fn add(a: int, b: int): int => a + b', 'agent Calc { model: "mock"\n tools: [add] }', 'Calc("add 2 and 3")'])
  assert.equal(out[2], 'mock: 5')
})

test('the example session runs through `tin repl` piped', () => {
  const out = execFileSync(join(root, 'bin/tin'), ['repl'], { input: readFileSync(join(root, 'examples/repl/session.txt')), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  assert.deepEqual(out.trimEnd().split('\n'), ['7', '[3, 4, 6]', 'defined shout', 'TIN!', 'defined Joint', '2', 'base at 0.0', 'elbow at 1.5', 'defined shout', 'REDEFINED!!!'])
})

test('earlier entries are replayed: a model, input, random or approval is asked once', async () => {
  let modelCalls = 0
  let inputs = 0
  let approvals = 0
  const chat = async () => {
    modelCalls++
    return { content: [{ type: 'text' as const, text: `answer ${modelCalls}` }], stop: 'end' as const, inputTokens: 1, outputTokens: 1 }
  }
  const r = new Repl({
    models: () => ({ chat, model: 'x' }),
    input: async () => `line ${++inputs}`,
    approve: async () => (++approvals, true),
  })
  const out: string[] = []
  for (const e of [
    'agent A { model: "claude-opus-5-5" }',
    '/// Remove a file.\nguarded tool fn rm(path: string): string => "removed {path}"',
    'let a = A("hi")',
    'let name = input("name? ")',
    'let n = random()',
    'let gone = approve rm("x")',
    'a',
    'name',
    'gone',
    'n == n',
    'A.turns()',
  ]) {
    const res = await r.eval(e)
    out.push((res.out + (res.error ?? '')).trimEnd())
  }
  assert.deepEqual(out.slice(6), ['answer 1', 'line 1', 'Ok("removed x")', 'true', '1'])
  assert.equal(modelCalls, 1)
  assert.equal(inputs, 1)
  assert.equal(approvals, 1)
  // a failed entry is forgotten, and what it took is not kept either
  await r.eval('let b = A("again")\n[1][3]')
  assert.equal((await r.eval('A("third")')).out.trim(), 'answer 3')
  r.reset()
  assert.equal(r.tape.model.length, 0)
})

test('import "./x.tin" in the repl, when the host can read files', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { bundle } = await import('../src/modules.ts')
  const dir = mkdtempSync(join(tmpdir(), 'tin-repl-'))
  writeFileSync(join(dir, 'geo.tin'), 'type P = { x: int }\nfn twice(p: P): int => p.x * 2\n')
  const r = new Repl({ bundle: (src) => bundle(join(dir, '<repl>.tin'), src) })
  assert.equal((await r.eval('import "./geo.tin" as geo')).out, 'imported ./geo.tin\n')
  assert.equal((await r.eval('geo.twice(geo.P { x: 21 })')).out, '42\n')
  const missing = await r.eval('import "./nope.tin"')
  assert.match(missing.error!, /cannot import "\.\/nope\.tin"/)
  assert.equal((await r.eval('geo.twice(geo.P { x: 1 })')).out, '2\n')
  // without a host that reads files, an import is a clear error
  const plain = await new Repl().eval('import "./geo.tin"')
  assert.match(plain.error!, /importing Tin files needs the tin command line/)
})

test('a compile error points into the entry just typed, not into the session program (QA repro)', async () => {
  // repro: the 8th entry `"a" + 1` was reported at <repl>:10:3, a line the user never saw
  const r = new Repl()
  for (const e of ['let x = 2', 'fn sq(n: int): int => n * n', 'var xs = [1]']) assert.equal((await r.eval(e)).error, undefined)
  const bad = await r.eval('"a" + 1')
  assert.match(bad.error!, /--> <repl>:1:1\n  \|\n1 \| "a" \+ 1\n  \| \^\^\^\^\^\^\^/)
  const decl = await r.eval('fn bad(): int => "s"')
  assert.match(decl.error!, /--> <repl>:1:18/)
  const multi = await r.eval('for i in 0..2 {\n  let s: string = i\n}')
  assert.match(multi.error!, /--> <repl>:2:19\n/)
})
