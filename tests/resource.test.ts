// `resource type X = { ... }`: a value with identity. A copy shares it (one more holder, counted in the block's first
// word); the last holder frees it. Parts read out of a resource are copies, because any holder may change it meanwhile.
// Robots are resources (src/robot-prelude.ts), so a robot lent to a task, a closure or an agent's verbs is the robot.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { lines, onInstance } from './helpers.ts'

const COUNTER = 'resource type Counter = { name: string, n: int, log: string[] }\n'

test('every holder sees the one resource: a let, a parameter, an array, a closure, a struct field and a task', async () => {
  const out = await lines(COUNTER + `type Box = { c: Counter, label: string }
fn bump(c: Counter) {
  c.n += 1
  c.log.push("bump {c.n}")
}
fn later(c: Counter): int {
  sleep(1ms)
  c.n += 100
  c.n
}
fn main() {
  let a = Counter { name: "a", n: 0, log: [] }
  let b = a
  bump(b)
  bump(a)
  print("{a.n} {b.n} {a.log}")
  let keep = [a]
  keep[0].n += 10
  let f = () => a.n * 2
  a.n = 7
  print("{f()} {keep[0].n}")
  let box = Box { c: a, label: "x" }
  let copy = box
  copy.c.n = 9
  print(a.n)
  let t = spawn later(a)
  print(await t)
  print(a.n)
}`)
  assert.deepEqual(out, ['2 2 ["bump 1", "bump 2"]', '14 7', '9', '109', '109'])
})

test('a part read out of a resource is a copy: changing the resource later never changes or frees it', async () => {
  const src = COUNTER + `fn main() {
  let a = Counter { name: "a", n: 1, log: ["one", "two"] }
  let first = a.log[0]
  let all = a.log
  a.log = []
  a.name = "renamed"
  for x in all { print(x) }
  print("{first} {a.log.len} {a.name}")
  for x in a.log { a.log.push(x) }
  match a.log.len { 0 => print("empty"), _ => print("not") }
}`
  // and with every freed block poisoned, so a read of freed memory would print garbage
  for (const poison of [false, true]) {
    let out = ''
    const instance = await instantiate(compile(src, 'copy.tin', { poison }).wasm, { write: (t) => (out += t) })
    await instance.run()
    assert.equal(out, 'one\ntwo\none 0 renamed\nempty\n', `poison ${poison}`)
  }
})

// the runtime keeps a module's memory to itself, so its exports are taken as it is instantiated
let exported: any
onInstance((ex) => (exported = ex))

/** The blocks still allocated when the program ends (every block starts with its size class; free lists subtract). */
async function liveBlocks(src: string, args: string[]): Promise<number> {
  const instance = await instantiate(compile(src, 'leak.tin').wasm, { write: () => {}, args })
  const ex = exported
  const p = ex.__alloc(1)
  const base = p - 8
  ex.__free(p)
  await instance.run()
  const memory = new DataView(ex.memory.buffer)
  let blocks = 0
  for (let q = base; q + 8 <= memory.byteLength; ) {
    const c = memory.getUint32(q, true)
    if (c < 4 || c > 30) break
    blocks++
    q += 2 ** c
  }
  for (let c = 0; c < 32; c++) for (let q = memory.getUint32(base - 128 + c * 4, true); q; q = memory.getUint32(q + 4, true)) blocks--
  return blocks
}

test('the last holder frees a resource and what it owns: as many live blocks after 200 rounds as after 1', async () => {
  const src = COUNTER + `type Box = { c: Counter }
fn size(s: string, xs: string[], c: Counter): int {
  c.log = ["z"]
  s.len + xs.len
}
fn round(i: int): int {
  let a = Counter { name: "r{i}", n: i, log: ["x{i}"] }
  let k = size(a.name, a.log, a) + size(a.log[0], a.log, a)
  let b = a
  let box = Box { c: b }
  let xs = [a, b, box.c]
  let f = () => a.n + xs.len
  b.log.push("y")
  f() + box.c.log.len + k
}
fn main() {
  let n = parseInt(args()[0]).or(1)
  var total = 0
  for i in 0..n { total += round(i) }
  print(total)
}`
  assert.equal(await liveBlocks(src, ['200']), await liveBlocks(src, ['1']))
})

test('a resource is not a value to compare, send to a model, replace through a parameter, or make from a sum type', () => {
  const err = (src: string) => {
    try { compile(src) } catch (e: any) { return e.diagnostic.message as string }
    throw new Error('compiled')
  }
  assert.equal(err(COUNTER + 'fn main() { let a = Counter { name: "a", n: 0, log: [] }\n print(a == a) }'), "'==' is not defined for Counter: it contains a resource (Counter), which has no equality")
  assert.equal(err(COUNTER + '/// T.\ntool fn t(c: Counter): int => c.n\nagent A { model: "mock", tools: [t] }\nfn main() { print(A("t")) }'), 'a Counter is a resource, which cannot cross the agent boundary — tool parameters, tool results and typed agent replies must be plain data')
  assert.equal(err(COUNTER + 'fn swap(c: inout Counter) { c = Counter { name: "b", n: 0, log: [] } }\nfn main() { var a = Counter { name: "a", n: 0, log: [] }\n swap(&a) }'), "'c' is a resource the caller holds too; it cannot be replaced here")
  assert.equal(err('resource type E = A | B\nfn main() {}'), 'a resource is a struct: `resource type Conn = { fd: int }`; a sum type is a value')
  assert.equal(err(COUNTER + 'fn main() { let a = Counter { name: "a", n: 0, log: [] }\n a = Counter { name: "b", n: 0, log: [] } }'), "'a' is immutable")
  assert.equal(err('robot Arm = so101\n/// T.\ntool fn t(r: Robot<Arm>): int => 1\nagent A { model: "mock", tools: [t] }\nfn main() { print(A("t")) }'), 'a robot (Robot<Arm>) cannot cross the agent boundary: a model would get a copy')
})

test('`resource` stays an ordinary name outside `resource type`', async () => {
  assert.deepEqual(await lines('fn main() {\n  let resource = 3\n  print(resource + 1)\n}'), ['4'])
})
