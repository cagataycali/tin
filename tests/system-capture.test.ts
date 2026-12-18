// A `system:` may read a `var`, whose value it captures where the agent is made, but it cannot change it. The compiler
// written in Tin looked a name up without capturing it when the first use was a change (`system: { stats.built += 1 }`),
// found the outer variable and compiled the program, which then changed a private copy and printed 0; `tin` refused it.
// Found by the integration review. Both compilers give the same answer, and the refusals are the same.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LIBS, tinDumps } from './selfhost-helpers.ts'
import { tsCheckDump } from './selfhost-ir.ts'

const HEAD = `type T = { a: string }
type S = { text: string, n: int, items: string[], t: T }
fn bump(s: inout S) { s.n += 1 }
fn S.bump2(s: inout S) { s.n += 1 }
fn main() {
  var k = S { text: "a" + "b", n: 0, items: ["q" + "r"], t: T { a: "t" + "u" } }
  k.n = 0
  var m: Map<string, string[]> = newMap()
  m["a"] = ["x"]
  var xs = [1]
  xs.push(2)
`
const inSystem = (change: string) => `${HEAD}  let a = agent { model: "mock", system: { ${change}
    "x" } }
  print(a("x"))
  print("{k} {m} {xs}")
}
`
const CHANGES = [
  'k.n = 5', 'k.text = "z"', 'k.items = ["x"]', 'k.items[0] = "x"', 'k.t.a = "x"', 'k.n += 1', 'k.text += "z"',
  'k = S { text: "", n: 0, items: [], t: T { a: "" } }', 'k.t = T { a: "x" }', 'k.items.push("x")', 'bump(&k)',
  'bump(k)', 'k.bump2()', 'm["a"] = ["y"]', 'm["a"].push("y")', 'm["a"][0] = "y"', 'xs[0] = 5', 'xs[0] += 5',
  'xs.push(3)', 'let _ = xs.pop()', 'bump(&k.t)',
]
// the same changes in an ordinary closure and in a handler, which may not even read a var
const PROGRAMS: [string, string][] = [
  ...CHANGES.map((c): [string, string] => [`system: ${c}`, inSystem(c)]),
  ...CHANGES.map((c): [string, string] => [`a closure: ${c}`, `${HEAD}  let f = () => { ${c} }\n  f()\n  print("{k} {m} {xs}")\n}\n`]),
  ...CHANGES.map((c): [string, string] => [`on text: ${c}`, `${HEAD}  let a = agent { model: "mock", on text(t) => { ${c} } }\n  print(a("x"))\n}\n`]),
]
// reading stays allowed, whatever is read first
const READS = ['let a = k.n', 'let a = m["a"][0]', 'let a = "{k.text} {xs[0]}"', 'for x in xs { print(x) }']

test('a change to a captured var is refused by both compilers, with the same error', async () => {
  const mine = await tinDumps('compiler/check-main.tin', [...LIBS, ...PROGRAMS.map(([, s]) => s)])
  for (const [i, [name, src]] of PROGRAMS.entries()) {
    const want = tsCheckDump(src)
    assert.ok(want.startsWith('E '), `${name}: tin accepts it`)
    assert.equal(mine[i].replace(/\n$/, ''), want.replace(/\n$/, ''), name)
  }
})

test('a system: that only reads a var is compiled the same by both', async () => {
  const sources = READS.map(inSystem)
  const mine = await tinDumps('compiler/check-main.tin', [...LIBS, ...sources])
  for (const [i, src] of sources.entries()) {
    const want = tsCheckDump(src)
    assert.ok(!want.startsWith('E '), `${READS[i]}: ${want}`)
    assert.equal(mine[i].replace(/\n$/, ''), want.replace(/\n$/, ''), READS[i])
  }
})
