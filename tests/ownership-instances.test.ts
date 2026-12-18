// Found by the review of the leak fixes (and older ones beside them). A generic function's body is checked once for
// each instance, and an arrow function without a return type is checked in the middle of the one that calls it: what
// the checker notes about an expression has to be noted per function, or one instance answers for another and a value
// is freed while someone still holds it. Then a spawned print and a spawned str, and an `inout` variable that a later
// argument replaces.
// Every program prints the same with freed memory poisoned (a use after free reads garbage, a second free traps), and
// the compiler written in Tin builds the same bytes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { describeError, instantiate } from '../src/runtime.ts'
import { LIBS, tinDumps } from './selfhost-helpers.ts'
import { onInstance } from './helpers.ts'

async function run(src: string, poison: boolean, args: string[] = []): Promise<{ out: string; error?: string; blocks: number }> {
  let exported: any
  const undo = onInstance((ex) => (exported = ex))
  let out = ''
  let instance: Awaited<ReturnType<typeof instantiate>>
  try {
    instance = await instantiate(compile(src, 'test.tin', { poison }).wasm, { write: (t) => (out += t), args })
  } finally {
    undo()
  }
  const ex = exported
  let base = 0
  if (!poison) {
    const p = ex.__alloc(1)
    base = p - 8
    ex.__free(p)
  }
  let error: string | undefined
  try {
    await instance.run()
  } catch (e) {
    error = describeError(e).split('\n')[0]
  }
  let blocks = 0
  if (!poison) {
    const m = new DataView(ex.memory.buffer)
    for (let p = base; p + 8 <= m.byteLength; ) {
      const c = m.getUint32(p, true)
      if (c < 4 || c > 30) break
      blocks++
      p += 2 ** c
    }
    for (let c = 0; c < 32; c++) for (let q = m.getUint32(base - 128 + c * 4, true); q; q = m.getUint32(q + 4, true)) blocks--
  }
  return { out, error, blocks }
}

const PROGRAMS: Record<string, { src: string; out: string[] }> = {}

// m[k] of a Map is a new value, c[i] of an array is a part of it: the same node in two instances
PROGRAMS['a map read noted in one instance does not answer for an array read in another (the result is returned)'] = {
  src: `type Go<T> = { m: T }
type End = { n: int }
fn End.step(e: End): int => 0
fn step<T>(g: T) => g.step()
fn Go.step<T>(g: Go<T>) => at(g.m, End { n: 1 }).len - 2
fn at<C, R>(c: C, rest: R) => c[rest.step()]
fn main() {
  var m: Map<int, string[]> = newMap()
  m[0] = ["m{1}", "m{2}"]
  var xs = [["x{1}", "x{2}", "x{3}"]]
  for i in 0..3 {
    let got = at(xs, Go { m: m })
    let junk = ["j{i}", "k{i}", "l{i}"]
    print("{got} {junk}")
  }
  print("{xs} {m}")
}
`,
  out: [0, 1, 2].map((i) => `["x1", "x2", "x3"] ["j${i}", "k${i}", "l${i}"]`).concat('[["x1", "x2", "x3"]] {0: ["m1", "m2"]}'),
}
PROGRAMS['a map read noted in one instance does not answer for an array read in another (an argument)'] = {
  src: `type Go<T> = { m: T }
type End = { n: int }
fn End.step(e: End): int => e.n
fn step<T>(g: T) => g.step()
fn Go.step<T>(g: Go<T>) => peek(g.m, End { n: 1 })
fn two(a: string[], b: int): int => a.len * 10 + b
fn peek<C, R>(c: C, rest: R) => two(c[0], rest.step())
fn main() {
  var m: Map<int, string[]> = newMap()
  m[0] = ["m{1}", "m{2}"]
  var xs = [["x{1}", "x{2}", "x{3}"]]
  var total = 0
  for i in 0..3 {
    total += peek(xs, Go { m: m })
    let junk = ["j{i}", "k{i}"]
    total += junk.len
  }
  print("{total} {xs} {m}")
}
`,
  out: ['159 [["x1", "x2", "x3"]] {0: ["m1", "m2"]}'],
}
PROGRAMS['a match noted as new in one instance does not answer for the same match in another'] = {
  src: `type Go<T> = { s: T }
type End = { n: int }
fn End.step(e: End): int => 0
fn Go.step<T>(g: Go<T>) => pick(g.s, ["z{1}"], End { n: 1 }) - 1
fn id<T>(x: T): T => x
fn use2(a: string[], n: int): int => a.len + n
fn pick<S, R>(s: S, a: string[], r: R) => use2(match id(s) { _ => a }, r.step())
fn main() {
  var xs = ["x{1}", "x{2}", "x{3}"]
  for i in 0..3 {
    let got = pick(i, xs, Go { s: "str{i}" })
    let junk = ["j{i}", "k{i}", "l{i}"]
    print("{got} {junk}")
  }
  print("{xs}")
}
`,
  out: [0, 1, 2].map((i) => `3 ["j${i}", "k${i}", "l${i}"]`).concat('["x1", "x2", "x3"]'),
}
// an operand that another operand changes is copied; checking it compiled another instance of the same function, which
// then took its own operand for the one already being copied
PROGRAMS['an operand another one changes is copied in every instance'] = {
  src: `type Go<T> = { s: T }
type End = { n: int }
fn End.step(e: End): int => 0
fn Go.step<T>(g: Go<T>) => pick(g.s, End { n: 1 }) - pick(g.s, End { n: 1 })
fn grow(xs: inout string[]): int { xs = ["n{1}", "n{2}"]
  1 }
fn use2(a: string, n: int): string => "{a}/{n}"
fn pick<S, R>(s: S, r: R) => {
  var xs = ["first{1}", "second{22}"]
  let got = use2(xs[r.step()], grow(&xs))
  let junk = ["j{1}", "k{2}", "l{3}"]
  print("{got} {junk} {xs}")
  got.len
}
fn main() {
  print(pick(1, Go { s: "x{0}" }))
}
`,
  out: [...Array(3).fill('first1/1 ["j1", "k2", "l3"] ["n1", "n2"]'), '8'],
}
PROGRAMS['a spawned print takes its own copy of an item, a field or a variable'] = {
  src: `type B = { name: string }
fn main() {
  var xs = ["x{1}"]
  var b = B { name: "b{1}" }
  var s = "s{1}"
  var m: Map<string, string> = newMap()
  m["k"] = "m{1}"
  let flag = xs.len > 0
  for i in 0..3 {
    let a = spawn print(xs[0])
    let c = spawn print(b.name)
    let d = spawn print(s)
    let e = spawn print(m["k"])
    let f = spawn print(if i > 0 { xs[0] } else { s })
    let g = spawn print(flag)
    let h = spawn print(xs)
    await a
    await c
    await d
    await e
    await f
    await g
    await h
    let junk = ["j{i}", "k{i}"]
    print("{xs} {b.name} {s} {m} {junk}")
  }
}
`,
  out: [0, 1, 2].flatMap((i) => ['x1', 'b1', 's1', 'm1', i > 0 ? 'x1' : 's1', 'true', '["x1"]', `["x1"] b1 s1 {"k": "m1"} ["j${i}", "k${i}"]`]),
}
const SHOWN = `type P = { name: string, tags: string[] }
type E = A(string) | B
type Q = { n: string }
fn Q.show(q: Q): string => "Q({q.n})"
fn mk(i: int): string[] => ["k{i}"]
fn one(i: int): Set<string> {
  var s: Set<string> = newSet()
  s.add("u{i}")
  s
}
`
PROGRAMS['a spawned str takes its own copy of an item of every kind'] = {
  src: `${SHOWN}fn main() {
  var xs = ["x{1}"]
  var nn = [["a{1}", "b{2}"]]
  var ps = [P { name: "n{1}", tags: ["t{1}"] }]
  var es = [A("e{1}")]
  var qs = [Q { n: "q{1}" }]
  var m: Map<string, string> = newMap()
  m["k"] = "v{1}"
  var ms = [m]
  var sets = [one(1)]
  for i in 0..3 {
    let a = spawn str(xs[0])
    let b = spawn str(nn[0])
    let c = spawn str(ps[0])
    let d = spawn str(es[0])
    let e = spawn str(qs[0])
    let f = spawn str(ms[0])
    let g = spawn str(sets[0])
    let ra = await a
    let rb = await b
    let rc = await c
    let rd = await d
    let re = await e
    let rf = await f
    let rg = await g
    print("{ra} {rb} {rc} {rd} {re} {rf} {rg}")
    let junk = [["j{i}", "k{i}"], ["l{i}"]]
    print("{junk} {xs} {nn} {ps} {es} {qs} {ms} {sets}")
  }
}
`,
  out: [0, 1, 2].flatMap((i) => ['x1 ["a1", "b2"] P { name: "n1", tags: ["t1"] } A("e1") Q(q1) {"k": "v1"} {"u1"}', `[["j${i}", "k${i}"], ["l${i}"]] ["x1"] [["a1", "b2"]] [P { name: "n1", tags: ["t1"] }] [A("e1")] [Q(q1)] [{"k": "v1"}] [{"u1"}]`]),
}
PROGRAMS['a spawned str of a new value compiles and shows it'] = {
  src: `${SHOWN}fn main() {
  var xs = ["x{1}"]
  for i in 0..3 {
    let a = spawn str(["l{i}"])
    let b = spawn str(mk(i))
    let c = spawn str(P { name: "m{i}", tags: mk(i) })
    let d = spawn str(A("z{i}"))
    let e = spawn str(if i > 0 { xs } else { mk(i) })
    let f = spawn str(one(i))
    let g = spawn str("s{i}")
    let ra = await a
    let rb = await b
    let rc = await c
    let rd = await d
    let re = await e
    let rf = await f
    let rg = await g
    print("{ra} {rb} {rc} {rd} {re} {rf} {rg}")
    let junk = [["j{i}", "k{i}"], ["l{i}"]]
    print("{junk} {xs}")
  }
}
`,
  out: [0, 1, 2].flatMap((i) => [`["l${i}"] ["k${i}"] P { name: "m${i}", tags: ["k${i}"] } A("z${i}") ${i > 0 ? '["x1"]' : '["k0"]'} {"u${i}"} s${i}`, `[["j${i}", "k${i}"], ["l${i}"]] ["x1"]`]),
}
PROGRAMS['an inout variable that a later argument replaces is the one the call changes'] = {
  src: `fn f(xs: inout int[], n: int) { xs.push(n) }
fn g(xs: inout string[], a: string, n: int) { xs.push("{a}{n}") }
fn reset(xs: inout int[]): int { xs = [7]
  8 }
type P = { list: int[] }
fn P.add(p: inout P, n: int) { p.list.push(n) }
fn main() {
  var xs = [1]
  f(&xs, { xs = [2, 3]
    5 })
  print(xs)
  f(&xs, reset(&xs))
  print(xs)
  var ys = ["a{1}"]
  g(&ys, "b{2}", { ys = ["c{3}"]
    4 })
  print(ys)
  var p = P { list: [1] }
  p.add({ p = P { list: [2] }
    3 })
  print(p)
}
`,
  out: ['[2, 3, 5]', '[7, 8]', '["c3", "b24"]', 'P { list: [2, 3] }'],
}

for (const [name, p] of Object.entries(PROGRAMS)) {
  test(name, async () => {
    for (const poison of [false, true]) {
      const r = await run(p.src, poison)
      assert.deepEqual([r.out, r.error], [p.out.join('\n') + '\n', undefined], poison ? 'with poisoned frees' : 'plain')
    }
  })
}

test('a print inside a block passed to a spawned call frees its text', async () => {
  const src = `fn work(n: int): int => n + 1
fn main() {
  var t = 0
  for i in 0..parseInt(args()[0]).or(1) {
    let a = spawn work({ print("starting {i}")
      i })
    t += await a
    let b = spawn work({ let u = spawn print("inner {i}")
      await u
      print("after {i}")
      i })
    t += await b
  }
  print(t)
}
`
  const few = await run(src, false, ['5']), many = await run(src, false, ['50'])
  assert.equal(many.error, undefined)
  assert.equal(many.blocks, few.blocks)
  const bad = await run(src, true, ['50'])
  assert.deepEqual([bad.out, bad.error], [many.out, undefined])
})

test('a spawned str leaves no block behind', async () => {
  const src = `${SHOWN}fn main() {
  var nn = [["a{1}", "b{2}"]]
  var ps = [P { name: "n{1}", tags: ["t{1}"] }]
  var xs = ["x{1}"]
  var t = 0
  for i in 0..parseInt(args()[0]).or(1) {
    let a = spawn str(xs[0])
    let b = spawn str(nn[0])
    let c = spawn str(ps[0])
    let d = spawn str(mk(i))
    let e = spawn str(P { name: "m{i}", tags: mk(i) })
    let f = spawn str("s{i}")
    let ra = await a
    let rb = await b
    let rc = await c
    let rd = await d
    let re = await e
    let rf = await f
    t += ra.len + rb.len + rc.len + rd.len + re.len + rf.len
  }
  print(t > 0)
}
`
  const few = await run(src, false, ['5']), many = await run(src, false, ['50'])
  assert.deepEqual([many.out, many.error], ['true\n', undefined])
  assert.equal(many.blocks, few.blocks)
})

test('the compiler written in Tin builds these programs byte for byte the same', async () => {
  const sources = Object.values(PROGRAMS).map((p) => p.src)
  const built = await tinDumps('compiler/build-main.tin', [...LIBS, ...sources])
  for (const [i, [name]] of Object.entries(PROGRAMS).entries()) {
    assert.equal(built[i].split('\n').join(''), Buffer.from(compile(sources[i], 'test.tin').wasm).toString('hex'), name)
  }
})
