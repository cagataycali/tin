// Review of v6-stream-fixes, blockers B1 and B2 and the walkers around them. Each program runs as src/checker.ts
// compiles it (freed memory poisoned) and as compiler/*.tin compiles it, and the two compilers must emit the same bytes.
//  B1: a computed index bound to a hidden local keeps the type an index has, so a typed reply can still be one.
//  B2: compiler/check.tin walks agent options (leavesE, mentionsE, children) as src/checker.ts walks every node.
//  and a change made inside an agent option, which runs there and then, is a change (changedPaths, both compilers).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { LIBS, tinDumps } from './selfhost-helpers.ts'

const LONG = 'fn long(): string => "0123456789012345678901234567890123456789012345678901234567890123456789"\n'
// an option value that changes \`target\` while the agent is made
const changing = (change: string) => `agent { model: "mock", headers: { "x-h": if true {\n ${change}\n "v" } else { "" } } }`

const PROGRAMS: [string, string, string][] = [
  ['a typed reply as a computed index', `type R = { hits: int }
agent Picker { model: "mock" }
fn pick(): Option<int> {
  var grid = [[0, 0], [0, 0]]
  grid[0][Picker.ask("col?")] += 1
  Some(grid[0][0])
}
fn main() {
  var scores = [0, 0, 0]
  scores[Picker.ask("which?")] += 1
  var rs = [R { hits: 0 }, R { hits: 0 }]
  rs[Picker.ask("which?")].hits += 1
  var grid = [[0, 0], [0, 0]]
  grid[0][Picker.ask("col?")] += 1
  print("{scores} {rs} {grid} {pick()}")
}`, '[1, 0, 0] [R { hits: 1 }, R { hits: 0 }] [[1, 0], [0, 0]] Some(1)\n'],
  ['`?` inside an agent option leaves an append', `fn f(m: Option<string>): Option<string> {
  var x = "x" + "x"
  x = x + "0123456789012345678901234567890123456789" + (agent { model: "mock", headers: { "x-h": m? } }).ask("q")
  Some(x)
}
fn two(s: string): string => s + s
fn main() {
  print(f(None))
  let a = two("a")
  let b = two("b")
  let c = two("c")
  let d = two("dddddd")
  let e = two("eeeeee")
  print("{a} {b} {c} {d} {e}")
}`, 'None\naa bb cc dddddddddddd eeeeeeeeeeee\n'],
  ['an agent option that reads the appended variable', `fn main() {
  var x = "x".repeat(150)
  x = x + "y".repeat(300) + (agent { model: "mock", headers: { "x-h": x } }).ask("q")
  let a = "a".repeat(150)
  print("{x.len} {x.slice(0, 5)} {a.slice(0, 5)}")
}`, '457 xxxxx aaaaa\n'],
  ['an agent option that changes the map key', `${LONG}fn main() {
  var m: Map<string, string> = newMap()
  var k = "ke" + "y"
  m[k] = (${changing('k = k + long()')}).ask("q")
  var out: string[] = []
  for i in 0..8 { out.push("z".repeat(4 + i * 8)) }
  print("{m} {k.len}")
}`, '{"key": "mock: q"} 73\n'],
  ['an agent option that changes what a match reads', `${LONG}type S = { f: string }
fn main() {
  var s = S { f: "ke" + "y" }
  match s.f {
    k => {
      let a = ${changing('s.f = "new" + long()')}
      var out: string[] = []
      for i in 0..8 { out.push("z".repeat(4 + i * 8)) }
      print("{k} {s.f.len} {a.ask("q")}")
    }
  }
}`, 'key 73 mock: q\n'],
  ['an agent option that changes the array a loop walks', `${LONG}fn main() {
  var xs = ["a" + "a", "b" + "b"]
  for x in xs {
    let a = ${changing('xs[1] = "new" + long()\n xs[0] = "new" + long()')}
    var out: string[] = []
    for i in 0..8 { out.push("z".repeat(4 + i * 8)) }
    print("{x} {a.ask("q")}")
  }
}`, 'aa mock: q\nbb mock: q\n'],
]

async function run(wasm: Uint8Array): Promise<string> {
  let out = ''
  const instance = await instantiate(wasm, { write: (t) => (out += t), compile })
  await instance.run()
  return out
}

let built: Promise<string[]> | undefined
const byTin = () => (built ??= tinDumps('compiler/build-main.tin', [...LIBS, ...PROGRAMS.map(([, src]) => src)]))

for (const [i, [name, src, want]] of PROGRAMS.entries()) {
  test(`${name}: src/checker.ts`, async () => {
    assert.equal(await run(compile(src, 'main.tin', { poison: true }).wasm), want)
  })
  test(`${name}: compiler/*.tin, byte for byte`, async () => {
    const hex = ((await byTin())[i] ?? '').split('\n').join('')
    assert.match(hex, /^0061736d/, hex.slice(0, 300))
    const wasm = Uint8Array.from(Buffer.from(hex, 'hex'))
    assert.equal(await run(wasm), want)
    assert.ok(Buffer.from(compile(src, 'main.tin').wasm).toString('hex') === hex, 'the two compilers emit different modules')
  })
}
