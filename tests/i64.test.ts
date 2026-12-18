// i64: a 64-bit integer for counters and timestamps that outgrow int. Checked like int:
// overflow panics, narrowing to int panics if it doesn't fit, and literals are range-checked.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, main, runTin } from './helpers.ts'

async function fails(body: string, kind: 'compile' | 'panic', want: RegExp, decls = '') {
  const r = await runTin(main(body, decls))
  assert.equal(r.kind, kind, `${body}\n→ ${r.error ?? r.out}`)
  assert.match(r.error!, want)
}

test('literals, arithmetic and printing', async () => {
  const out = await lines(main(`
let ns: i64 = 1_731_660_000_000_000_000
print(ns + 1)
let big: i64 = 9_000_000_000
print(big * 1000)
print(-big)
print(i64(5) * 3 - 1)
let lo: i64 = -9223372036854775808
print(lo)
let hi: i64 = 9223372036854775807
print(hi)
print(big / 7)
print(big % 7)`))
  assert.deepEqual(out, ['1731660000000000001', '9000000000000', '-9000000000', '14', '-9223372036854775808', '9223372036854775807', '1285714285', '5'])
})

test('conversions are explicit; narrowing checks the range', async () => {
  assert.deepEqual(await lines(main('let b: i64 = 9_000_000_000\nprint(int(b / 1_000_000))\nprint(float(b) / 1e9)\nprint(i64(2.9))\nprint(i64(7) == i64(7))')), ['9000', '9.0', '2', 'true'])
  await fails('let b: i64 = 9_000_000_000\nprint(int(b))', 'panic', /this i64 does not fit in int/)
  await fails('let x = 5\nlet y: i64 = x', 'compile', /expected i64, found int/)
})

test('overflow panics, never wraps', async () => {
  await fails('let m: i64 = 9223372036854775807\nprint(m + 1)', 'panic', /integer overflow/)
  await fails('let m: i64 = -9223372036854775807 - 1\nprint(m * -1)', 'panic', /integer overflow/)
  await fails('let m: i64 = 3037000500\nprint(m * m)', 'panic', /integer overflow/)
  await fails('let m: i64 = -9223372036854775807 - 1\nprint(m - 1)', 'panic', /integer overflow/)
  await fails('let m: i64 = 9223372036854775807\nprint(m + 9223372036854775807)', 'panic', /integer overflow/)
  await fails('print(i64(9223372036854775807) + 1)', 'compile', /does not fit in i64/)
  await fails('let m: i64 = 9223372036854775808', 'compile', /does not fit in i64/)
  await fails('print(9_000_000_000)', 'compile', /does not fit in int \(32-bit\)[\s\S]*give it the type i64/)
})

test('i64 works in structs, arrays, Options, closures, tasks and generics', async () => {
  const decls = 'type Sample = { at: i64, value: float }\nfn later(t: i64): i64 {\n  sleep(1ms)\n  t + 1\n}'
  const out = await lines(main(`
let s = Sample { at: 1_731_660_000_000, value: 0.5 }
var log: Sample[] = [s]
log.push(Sample { at: s.at + 20, value: 0.75 })
print(log[1].at - log[0].at)
let o: Option<i64> = Some(s.at)
print(o.unwrap())
let f = () => s.at * 2
print(f())
let t = spawn later(s.at)
print(await t)
print(max(i64(3), i64(9)))
print([i64(3), 1, 2].sort())
print(log[0] == Sample { at: 1_731_660_000_000, value: 0.5 })`, decls))
  assert.deepEqual(out, ['20', '1731660000000', '3463320000000', '1731660000001', '9', '[1, 2, 3]', 'true'])
})

test('agent boundary: an i64 is a decimal string in the schema, exact past 2^53 both ways', async () => {
  const { compile } = await import('../src/compiler.ts')
  const { instantiate } = await import('../src/runtime.ts')
  const src = `
/// Add an offset to a timestamp.
tool fn later(ns: i64, by: i64): i64 => ns + by
type Stamp = { at: i64, label: string }
agent A { model: "x", tools: [later] }
agent B { model: "x" }
fn main() {
  print(A("go"))
  let s: Stamp = B("stamp")
  print(s.at + 1)
}
`
  const seen: any[] = []
  let n = 0
  const chat = async (req: any) => {
    seen.push(structuredClone({ ...req, onText: undefined }))
    n++
    if (n === 1) return { content: [{ type: 'tool_use', id: 'a', name: 'later', input: { ns: '9007199254740993', by: 2 } }], stop: 'tool_use', inputTokens: 0, outputTokens: 0 }
    if (n === 2) return { content: [{ type: 'text', text: 'done' }], stop: 'end', inputTokens: 0, outputTokens: 0 }
    if (n === 3) return { content: [{ type: 'tool_use', id: 'b', name: 'answer', input: { at: '-9223372036854775807', label: 'x' } }], stop: 'tool_use', inputTokens: 0, outputTokens: 0 }
    return { content: [{ type: 'text', text: 'ok' }], stop: 'end', inputTokens: 0, outputTokens: 0 }
  }
  const out = await lines(src, { models: () => ({ chat: chat as any, model: 'x' }) })
  assert.deepEqual(out, ['done', '-9223372036854775806'])
  const schema = seen[0].tools[0].schema.properties.ns
  assert.equal(schema.type, 'string')
  assert.equal(schema.pattern, '^-?[0-9]+$')
  // the result goes back to the model as an exact decimal string
  const result = seen[1].messages.at(-1).content[0]
  assert.equal(result.text, '9007199254740995')
  const { wasm } = compile(src, 't.tin')
  assert.ok((await instantiate(wasm)).toolSpecs()[0].schema.properties.by.pattern)
})

test('agent boundary: a bad or out-of-range i64 argument goes back to the model as a failed call', async () => {
  const src = `/// x\ntool fn stamp(t: i64): i64 => t\nagent A { model: "x", tools: [stamp] }\nfn main() { print(A("go")) }`
  for (const bad of ['12.5', '9223372036854775808', 'soon']) {
    let n = 0
    const texts: string[] = []
    const chat = async (req: any) => {
      if (n++ === 0) return { content: [{ type: 'tool_use', id: 'a', name: 'stamp', input: { t: bad } }], stop: 'tool_use', inputTokens: 0, outputTokens: 0 }
      texts.push(req.messages.at(-1).content[0].text)
      return { content: [{ type: 'text', text: 'ok' }], stop: 'end', inputTokens: 0, outputTokens: 0 }
    }
    await lines(src, { models: () => ({ chat: chat as any, model: 'x' }) })
    assert.match(texts[0], /expected a 64-bit integer/, bad)
  }
})

test('agent boundary: a bare i64 typed reply asks for a wrapper type', async () => {
  await fails('let n: i64 = A("n")', 'compile', /cannot be a bare float, i64/, 'agent A { model: "mock" }')
})

test('import js: an i64 crosses as a BigInt; a number or a decimal string comes back exactly', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { execFileSync } = await import('node:child_process')
  const dir = mkdtempSync(join(tmpdir(), 'tin-i64-'))
  writeFileSync(join(dir, 'big.mjs'), 'export const twice = (n) => { if (typeof n !== "bigint") throw new Error(typeof n); return n * 2n }\nexport const asNum = () => 42\nexport const asStr = () => "9223372036854775807"\n')
  writeFileSync(join(dir, 'main.tin'), 'import js "./big.mjs"\nextern fn twice(n: i64): i64\nextern fn asNum(): i64\nextern fn asStr(): i64\nfn main() {\n  print(twice(4611686018427387903))\n  print(asNum())\n  print(asStr())\n}\n')
  const out = execFileSync(process.execPath, ['src/cli.ts', 'run', join(dir, 'main.tin')], { encoding: 'utf8' })
  assert.deepEqual(out.trim().split('\n'), ['9223372036854775806', '42', '9223372036854775807'])
})

test('the smallest int and i64 are literals; negating either one is refused by name', async () => {
  const out = await lines(main(`
let lo: i64 = -9223372036854775808
print(lo)
print(lo + 1)
print(i64(-9223372036854775808) == lo)
let ilo = -2147483648
print(ilo)`))
  assert.deepEqual(out, ['-9223372036854775808', '-9223372036854775807', 'true', '-2147483648'])
  await fails('print(-(-2147483648))', 'compile', /^error: integer overflow: -\(-2147483648\) does not fit in int \(32-bit\)/)
  await fails('let a: i64 = -(-9223372036854775808)\nprint(a)', 'compile', /^error: integer overflow: -\(-9223372036854775808\) does not fit in i64/)
  await fails('let m = -9223372036854775808\nprint(m)', 'compile', /^error: integer literal does not fit in int \(32-bit\)/)
  await fails('let m: i64 = -9223372036854775809\nprint(m)', 'compile', /^error: integer literal does not fit in i64/)
})

test('a top-level let may have a type, which it has wherever it is used', async () => {
  const out = await lines(main(`
print(BIG)
print("{LOWEST} {RATE}")
let x: i64 = N
print(x + BIG)
print(RATE * 2.0)`, `let BIG: i64 = 5_000_000_000
let LOWEST: i64 = -9223372036854775808
let RATE: float = 3
let N = 7`))
  assert.deepEqual(out, ['5000000000', '-9223372036854775808 3.0', '5000000007', '6.0'])
  await fails('print(S)', 'compile', /^error: expected int, found string/, 'let S: int = "x"')
  await fails('print(B)', 'compile', /^error: integer literal does not fit in int \(32-bit\)/, 'let B: int = 5000000000')
})

test('match takes number patterns on an i64, exact past 2^53; each range is checked against the value matched', async () => {
  const out = await lines(main(`
let xs: i64[] = [i64(5), -9223372036854775808, 5_000_000_000, i64(-3), i64(16), i64(9007199254740993), i64(7)]
for x in xs {
  match x {
    5 => print("five")
    -9223372036854775808 => print("min")
    5_000_000_000 => print("five billion")
    -3 => print("minus three")
    0x10 => print("sixteen")
    9007199254740992 => print("2^53")
    9007199254740993 => print("2^53+1")
    _ => print("other {x}")
  }
}
let o: Option<i64> = Some(i64(42))
match o {
  Some(42) => print("answer")
  _ => print("no")
}`))
  assert.deepEqual(out, ['five', 'min', 'five billion', 'minus three', 'sixteen', '2^53+1', 'other 7', 'answer'])
  await fails('let x = 7\nmatch x {\n  5000000000 => print("big")\n  _ => print("other")\n}', 'compile', /^error: integer literal does not fit in int \(32-bit\)/)
  await fails('let x: i64 = i64(7)\nmatch x {\n  9223372036854775808 => print("big")\n  _ => print("other")\n}', 'compile', /^error: integer literal does not fit in i64/)
  await fails('let x: i64 = i64(7)\nmatch x {\n  7 => print("seven")\n}', 'compile', /^error: match on i64 needs a catch-all arm/)
  await fails('let x: i64 = i64(7)\nmatch x {\n  7 => print("a")\n  7 => print("b")\n  _ => print("c")\n}', 'compile', /^error: 7 is already handled by an earlier arm/)
})
