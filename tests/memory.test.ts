// Memory: a `var` frees what it owns when its block ends or it is reassigned,
// and running out of memory is a clear panic.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, main, runTin } from './helpers.ts'


// These tests run out of memory unless freed blocks are reused. TIN_POISON=1 never reuses a
// block (that is how it catches a use after free), so under poison they are skipped, not failed.
const REUSE = { skip: process.env.TIN_POISON === '1' ? 'measures memory reuse, which TIN_POISON=1 turns off' : false }

test('a control loop that copies a pose every tick runs in constant memory', REUSE, async () => {
  // 40M copies of a 6-joint pose: ~4.5 GB if nothing were freed, more than a wasm32 module can hold
  const src = `type Pose = { j: float[] }
fn main() {
  var p = Pose { j: [0.0, 0.0, 0.0, 0.0, 0.0, 0.0] }
  var k = 0
  for i in 0..40000000 { var q = p; q.j[0] = 1.0; k += q.j.len }
  print(k)
}`
  assert.deepEqual(await lines(src), ['240000000'])
})

test('reassigning a var frees the old value', REUSE, async () => {
  // 70k reassignments of a 10k-int array (each a 64 KiB block: 4.6 GB if leaked)
  assert.deepEqual(await lines(main('var xs: int[] = []\nfor i in 0..10000 { xs.push(i) }\nvar ys = xs\nfor r in 0..70000 { ys = xs }\nprint(ys.len)')), ['10000'])
})

test('freed memory is reused safely: values survive their neighbours being freed', async () => {
  const out = await lines(main(`
let keep = [1, 2, 3]
var rows: int[][] = []
for i in 0..200 {
  var tmp = [i, i, i]
  rows.push(tmp)
  tmp[0] = -1
}
for i in 0..100 { rows[i] = [0] }
var sum = 0
for r in rows { sum += r[r.len - 1] }
print(sum)
print(keep)
print(rows[150])`))
  // rows 0..99 are [0]; rows 100..199 end with i
  assert.deepEqual(out, [String([...Array(100).keys()].map((i) => i + 100).reduce((a, b) => a + b)), '[1, 2, 3]', '[150, 150, 150]'])
})

test('a block result that reads a var keeps it alive', async () => {
  assert.deepEqual(await lines(main('let xs = { var t = [1, 2]\n t.push(3)\n t }\nlet n = if xs.len > 2 { var u = [9]\n u[0] } else { 0 }\nprint(xs)\nprint(n)')), ['[1, 2, 3]', '9'])
})

test('spawn cannot take an inout argument (the task could outlive the var)', async () => {
  const r = await runTin('fn grow(xs: inout int[]) { xs.push(1) }\nfn main() { var xs = [0]\n let t = spawn grow(&xs)\n await t }')
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /cannot be spawned/)
})

test('running out of memory is a panic that says so', async () => {
  const r = await runTin(main('var s = "0123456789abcdef"\nwhile true { s = s + s }'))
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /^out of memory/)
})

// ── borrowed params and lets ─────────────────────────────────────

test('a read-only call in a control loop runs in constant memory (params are borrowed, not copied)', async () => {
  // 30M calls; each used to leak a 112-byte copy of the pose (3.4 GB)
  const src = `type Pose = { j: float[] }
fn norm(p: Pose): int => p.j.len
fn main() {
  var p = Pose { j: [0.0, 0.0, 0.0, 0.0, 0.0, 0.0] }
  var k = 0
  for i in 0..30000000 { k += norm(p) }
  print(k)
}`
  assert.deepEqual(await lines(src), ['180000000'])
})

test('a let copied out of a var is freed at the end of its block', REUSE, async () => {
  // 70k copies of a 10k-int array into a let (64 KiB blocks: 4.6 GB if leaked)
  assert.deepEqual(await lines(main('var xs: int[] = []\nfor i in 0..10000 { xs.push(i) }\nvar t = 0\nfor r in 0..70000 { let ys = xs\n t = ys.len }\nprint(t)')), ['10000'])
})

test('what a callee keeps or returns is its own copy, not the borrowed argument', async () => {
  const fns = 'type Bag = { items: int[] }\nfn wrap(xs: int[]): Bag => Bag { items: xs }\nfn same(xs: int[]): int[] => xs\nfn later(xs: int[]): () => int => () => xs.len\nfn head(xs: int[][]): int[] { xs[0] }'
  const out = await lines(main('var v = [1]\nlet b = wrap(v)\nlet s = same(v)\nlet f = later(v)\nvar g = [[7]]\nlet h = head(g)\nv.push(2)\ng[0].push(8)\nprint("{b.items.len} {s.len} {f()} {h.len} {v.len} {g[0].len}")', fns))
  assert.deepEqual(out, ['1 1 1 1 2 2'])
})

test('a block result that aliases one of its lets survives the block', async () => {
  assert.deepEqual(await lines(main('let r = { let a = [1, 2]\n let b = a\n b }\nlet s = { let c = [[5]]\n c[0] }\nprint(r)\nprint(s)')), ['[1, 2]', '[5]'])
})

test('an inout argument cannot also be passed borrowed', async () => {
  const r = await runTin('fn f(xs: inout int[], n: int[]) { xs.push(n.len) }\nfn main() { var xs = [0]\n f(&xs, xs) }')
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /passed `inout` and also as another argument/)
})

test('a loop over a var it changes iterates a snapshot, and frees it after', REUSE, async () => {
  // 20k loops over a 1k-element nested array that the body changes: ~5 GB if the snapshots leaked
  const out = await lines(main('var rows: int[][] = []\nfor i in 0..1000 { rows.push([i]) }\nvar n = 0\nfor r in 0..20000 {\n  for row in rows { n += row.len\n    rows[0] = [r] }\n}\nprint(n)'))
  assert.deepEqual(out, ['20000000'])
})

test('dividing a Duration or Frequency by zero panics instead of making Infinity', async () => {
  for (const body of ['print(1 / 0Hz)', 'let z = 0\nsleep(1s / z)', 'let d = 0ms\nprint(1 / d)', 'print(10Hz / 0Hz)']) {
    const r = await runTin(main(body))
    assert.equal(r.kind, 'panic', body)
    assert.match(r.error!, /^division by zero/)
  }
})

// ── strings ───────────────────────────────────────────────────────────────

const BIG = 'var big = ""\nfor i in 0..1000 { big = big + "x" }'

test('the pieces of an interpolated string are freed once joined, and a temporary used by .len is freed', REUSE, async () => {
  // 3M 1 KiB strings, each built from a 1 KiB intermediate: ~12 GB if leaked
  assert.deepEqual(await lines(main(`${BIG}\nvar n = 0\nfor i in 0..3000000 { if "{big}{i}".len > 1000 { n += 1 } }\nprint(n)`)), ['3000000'])
})

test('a message built only to be printed is freed after printing', REUSE, async () => {
  let printed = 0
  const r = await runTin(main(`${BIG}\nfor i in 0..3000000 { print("{big} tick {i}") }`), { write: () => void printed++ })
  assert.equal(r.error, undefined)
  assert.equal(printed, 3000000)
})

test('strings that are kept stay intact', async () => {
  const out = await lines(main('var m: Map<string, int> = newMap()\nfor i in 0..1000 { m.set("key {i}", i) }\nvar names: string[] = []\nfor i in 0..3 { names.push("n{i}") }\nlet s = "{names.len} names"\nprint(m.get("key 999").unwrap())\nprint(names)\nprint(s)\nprint("{"a"}" + "")'))
  assert.deepEqual(out, ['999', '["n0", "n1", "n2"]', '3 names', 'a'])
})

test('strings that are kept (in vars, structs and arrays) are freed with their owner', REUSE, async () => {
  // 800k iterations, each keeping a 2 KiB message and a longer copy: ~6 GB if leaked
  const src = `type Log = { lines: string[], last: string }
fn main() {
  var big = ""
  for i in 0..2000 { big = big + "x" }
  var n = 0
  for i in 0..800000 {
    var log = Log { lines: [], last: "" }
    let msg = "{big} {i}"
    log.lines.push(msg)
    log.last = msg
    var s = msg
    s = s + "!"
    if log.lines.len + s.len > 0 { n += 1 }
  }
  print(n)
}`
  assert.deepEqual(await lines(src), ['800000'])
})

test('enum payloads are freed with their owner', REUSE, async () => {
  // 300k Option values each holding a copy of a 2000-int array (16 KiB blocks): ~4.9 GB if leaked
  const src = `type Event = | Tick | Batch(int[]) | Note { text: string, data: int[] }
fn main() {
  var xs: int[] = []
  for i in 0..2000 { xs.push(i) }
  var n = 0
  for i in 0..300000 {
    var o: Option<int[]> = Some(xs)
    var e = if i % 2 == 0 { Batch(xs) } else { Note { text: "n{i}", data: xs } }
    n += match o { Some(ys) => ys.len - 1999, None => 0 }
    e = Tick
  }
  print(n)
}`
  assert.deepEqual(await lines(src), ['300000'])
})

test('return, break, continue and ? free what the blocks they leave own', REUSE, async () => {
  // each pass copies a 2000-int array then leaves early: ~5 GB in 16 KiB blocks if leaked
  const src = `fn find(xs: int[], k: int): int {
  var copy = xs
  for x in copy {
    let mine = copy
    if x == k { return x }
  }
  0 - 1
}
fn parse(s: string, xs: int[]): Result<int, string> {
  var keep = xs
  let r: Result<int, string> = match parseInt(s) { Some(v) => Ok(v), None => Err("bad") }
  let n = r?
  Ok(n + keep.len)
}
fn main() {
  var xs: int[] = []
  for i in 0..2000 { xs.push(i) }
  var n = 0
  for i in 0..100000 {
    var c = xs
    if i % 2 == 0 { continue }
    n += 1
  }
  for i in 0..100000 {
    loop {
      var d = xs
      break
    }
  }
  for i in 0..50000 { n += find(xs, 3) }
  for i in 0..50000 {
    if parse("x", xs).isErr() { n += 1 }
  }
  print(n)
}`
  assert.deepEqual(await lines(src), [String(50000 + 50000 * 3 + 50000)])
})

test('a spawned call frees the argument copies it was given', REUSE, async () => {
  // 300k spawns, each copying a 2000-int array for its task: ~4.9 GB if leaked
  const src = 'fn total(xs: int[]): int => xs.len\nfn main() {\n  var xs: int[] = []\n  for i in 0..2000 { xs.push(i) }\n  var n = 0\n  for i in 0..300000 {\n    let t = spawn total(xs)\n    n += await t\n  }\n  print(n)\n}'
  assert.deepEqual(await lines(src), ['600000000'])
})

test('closures are freed with their last reference, and what they captured with them', REUSE, async () => {
  // 300k closures each capturing a copy of a 2000-int array: ~4.9 GB if leaked
  const src = 'fn main() {\n  var xs: int[] = []\n  for i in 0..2000 { xs.push(i) }\n  var n = 0\n  var keep: (() => int)[] = []\n  for i in 0..300000 {\n    let snap = xs\n    let f = () => snap.len\n    let g = f\n    if i % 100000 == 0 { keep.push(g) }\n    n += g() - 1999\n  }\n  print(n + keep.len)\n}'
  assert.deepEqual(await lines(src), ['300003'])
})

test('agent-written code has a heap limit: past 64 MiB is out of memory', async () => {
  const { compile } = await import('../src/compiler.ts')
  const { instantiate, describeError } = await import('../src/runtime.ts')
  const { wasm } = compile('fn main() {\n  var xs: int[] = []\n  loop { xs.push(1) }\n}', 'agent.tin', { action: true })
  const inst = await instantiate(wasm, { fuel: 1e9 })
  await assert.rejects(inst.run(), (e) => /^out of memory/.test(describeError(e)))
})

test('a new value passed straight into a call is freed after the call (bench trees)', REUSE, async () => {
  // 80k trees of 2047 nodes passed to check() without a let: ~5 GB if the temporaries leaked, more than wasm32 holds
  const src = `type Tree =
  | Empty
  | Node { left: Tree, right: Tree }
fn make(d: int): Tree => if d == 0 { Node { left: Empty, right: Empty } } else { Node { left: make(d - 1), right: make(d - 1) } }
fn check(t: Tree): int => match t {
  Empty => 0
  Node { left, right } => 1 + check(left) + check(right)
}
fn sum(xs: int[]): int {
  var s = 0
  for x in xs { s += x }
  s
}
fn main() {
  var total = 0
  for i in 0..80000 { total += check(make(10)) }
  for i in 0..200000 { total += sum([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]) }
  print(total)
}`
  assert.deepEqual(await lines(src), [String(80000 * 2047 + 200000 * 136)])
})

test('a for loop over a var that the body passes as &inout iterates a snapshot', async () => {
  const src = `fn grow(xs: inout int[]) {
  for i in 0..100 { xs.push(i) }
}
fn main() {
  var xs = [1, 2, 3]
  var n = 0
  for x in xs {
    grow(&xs)
    n += x
  }
  print("{n} {xs.len}")
}`
  assert.deepEqual(await lines(src), ['6 303'])
})

test('a call used as a statement frees the array, struct or enum it returns (QA repro)', REUSE, async () => {
  // 120k discarded 40 KB arrays: 4.8 GB if the results leaked, more than a wasm32 module can hold.
  // repro: `for r in 0..800000 { mk() }` with mk(): int[] grew without bound; `let x = mk()` did not
  const src = `type Box = { xs: int[] }
fn mk(): int[] => filled(10000, 0)
fn boxed(): Option<Box> => Some(Box { xs: filled(10000, 0) })
fn main() {
  for i in 0..120000 { mk() }
  for i in 0..120000 { boxed() }
  print("ok")
}`
  assert.deepEqual(await lines(src), ['ok'])
})
