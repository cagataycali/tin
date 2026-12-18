// Long-running programs must not grow: shapes whose temporaries were never freed. Each case below is a function of one
// program; it runs a few times and many times, and the blocks the allocator has handed out and not taken back
// afterwards must be the same (the baseline), however often it ran. Every case then runs again with freed memory
// poisoned and never reused (a use after free reads garbage, a second free traps) and must print the same, on tin run
// and, where the tools are installed, as a WASI module and a native executable.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '../src/compiler.ts'
import { describeError, instantiate } from '../src/runtime.ts'
import { nativeAvailable } from '../src/native.ts'
import { wasmtime } from './selfhost-helpers.ts'
import { onInstance } from './helpers.ts'

// ── live blocks ──────────────────────────────────────────────────────────

// the runtime keeps a module's memory to itself, so its exports are taken as it is instantiated
let exported: any
onInstance((ex) => (exported = ex))

interface Run { out: string; error?: string; blocks: number }

/** Run a compiled module; unless it was built with poison, count the blocks still allocated when it ends. */
async function run(wasm: Uint8Array, args: string[], poisoned: boolean): Promise<Run> {
  let out = ''
  const instance = await instantiate(wasm, { write: (t) => (out += t), args })
  const ex = exported
  // the first block ever allocated sits where the heap starts, just above the 32 free-list heads
  let base = 0
  if (!poisoned) {
    const p = ex.__alloc(1)
    base = p - 8
    ex.__free(p)
  }
  let error: string | undefined
  try {
    await instance.run()
  } catch (e) {
    error = describeError(e)
  }
  if (poisoned) return { out, error, blocks: 0 }
  const memory = new DataView(ex.memory.buffer)
  let blocks = 0
  // every block starts with its size class; the heap ends where there is none
  for (let p = base; p + 8 <= memory.byteLength; ) {
    const c = memory.getUint32(p, true)
    if (c < 4 || c > 30) break
    blocks++
    p += 2 ** c
  }
  for (let c = 0; c < 32; c++) for (let q = memory.getUint32(base - 128 + c * 4, true); q; q = memory.getUint32(q + 4, true)) blocks--
  return { out, error, blocks }
}

interface Case { name: string; body: string; decls?: string }

/** One program holding every case: `prog <case> <rounds>` runs work<case>(i) that many times and prints a digest. */
function program(decls: string, cases: Case[]): string {
  return `${decls}
${cases.map((c, k) => `${(c.decls ?? '').replaceAll('$', String(k))}\nfn work${k}(i: int): int {\n  ${c.body.replaceAll('$', String(k))}\n}`).join('\n')}
fn main() {
  let which = parseInt(args()[0]).or(0)
  let rounds = parseInt(args()[1]).or(1)
  var total = 0
  for i in 0..rounds {
${cases.map((_, k) => `    if which == ${k} { total = (total * 31 + work${k}(i)) % 1000003 }`).join('\n')}
  }
  print("{which} {rounds}: {total}")
}
`
}

const FEW = 12, MANY = 300

/** Every case's live blocks stay at the baseline, and poisoned frees change nothing it prints. */
async function table(name: string, decls: string, cases: Case[]) {
  const src = program(decls, cases)
  const plain = compile(src, 'test.tin').wasm
  const poison = compile(src, 'test.tin', { poison: true }).wasm
  const leaks: string[] = []
  const expected: string[] = []
  for (const [k, c] of cases.entries()) {
    const few = await run(plain, [String(k), String(FEW)], false)
    const many = await run(plain, [String(k), String(MANY)], false)
    const bad = await run(poison, [String(k), String(MANY)], true)
    assert.equal(few.error, undefined, c.name)
    assert.equal(many.error, undefined, c.name)
    assert.deepEqual([bad.out, bad.error], [many.out, undefined], `${c.name}: with poisoned frees`)
    expected.push(many.out)
    if (few.blocks !== many.blocks) leaks.push(`${c.name}: ${((many.blocks - few.blocks) / (MANY - FEW)).toFixed(2)} blocks a call`)
  }
  assert.deepEqual(leaks, [], name)
  return { src, expected }
}

const DECLS = `type Box = { name: string, xs: int[] }
type E = | A(string) | B(int) | C
type Fs = { fs: (() => int)[] }
type F1 = { f: () => int }
type S1 = { s: string }
fn mkS(i: int): string => "s{i}"
fn mkA(i: int): string[] => ["a{i}", "b{i}"]
fn mkI(i: int): int[] => [i, i]
fn mkB(i: int): Box => Box { name: "n{i}", xs: [i] }
fn mkE(i: int): E => if i % 3 == 0 { A("e{i}") } else if i % 3 == 1 { B(i) } else { C }
fn mkO(i: int): Option<string> => if i % 2 == 0 { Some("o{i}") } else { None }
fn mkR(i: int): Result<string, string> => if i % 2 == 0 { Ok("r{i}") } else { Err("err{i}") }
fn mkF(i: int): () => int { let k = "k{i}"; () => k.len }
fn sl(s: string): int => s.len
fn al(a: string[]): int => a.len + (if a.len > 0 { a[0].len } else { 0 })
fn il(a: int[]): int => a.len
fn bl(b: Box): int => b.name.len + b.xs.len
fn el(e: E): int => match e { A(s) => s.len, B(n) => n % 7, C => 0 }
fn ol(o: Option<string>): int => o.or("").len
fn fl(f: () => int): int => f()
fn echoS(s: string): string => s
fn keepS(s: string, into: inout string[]) { into.push(s) }
fn setS(s: string, into: inout S1) { into.s = s }
fn keepF(f: () => int): (() => int)[] => [f]
fn retF(f: () => int): () => int => f
fn keepIf(f: () => int, into: inout Fs) { into.fs.push(f) }
fn setF(f: () => int, into: inout F1) { into.f = f }
fn gen<T>(x: T): int => 1
fn genBack<T>(x: T): T => x
fn put<V>(m: inout Map<string, V>, k: string, v: V) { m.set(k, v) }
fn fail(i: int): Result<int, string> => if i % 2 == 0 { Ok(i) } else { Err("no {i}") }
fn two(a: string, b: int): int => a.len + b
fn pair(a: string, b: string): int => a.len * 100 + b.len
`

// ── the generator: what makes a new value × what is done with it ──────────

type Kind = 'S' | 'A' | 'I' | 'B' | 'E' | 'O' | 'F'
const TYPE: Record<Kind, string> = { S: 'string', A: 'string[]', I: 'int[]', B: 'Box', E: 'E', O: 'Option<string>', F: '() => int' }
const USE: Record<Kind, string> = { S: 'sl', A: 'al', I: 'il', B: 'bl', E: 'el', O: 'ol', F: 'fl' }
const MAKE: Record<Kind, string[]> = {
  S: ['mkS(i)', '"x{i}"', '"x" + str(i)', 'if i % 2 == 0 { "e{i}" } else { "odd" }', 'if i % 3 == 0 { "a{i}" } else if i % 3 == 1 { mkS(i) } else { "" }',
    'match i % 3 { 0 => "m{i}", 1 => mkS(i), _ => "z" }', 'match mkO(i) { Some(s) => s, None => "n{i}" }', '{ let q = i + 1\n "b{q}" }', '{ var q = "v{i}"\n q }',
    '(() => "c{i}")()', 'mkR(i).or("d{i}")', 'if true { let w = "w{i}"\n w } else { "" }', 'match mkE(i) { A(s) => s, B(n) => "{n}", C => "c" }', '"{mkI(i)}"', 'str(mkB(i))'],
  A: ['mkA(i)', '["q{i}"]', 'if i % 2 == 0 { mkA(i) } else { [] }', 'match i % 2 { 0 => mkA(i), _ => ["m{i}"] }', '(() => ["c{i}"])()'],
  I: ['mkI(i)', '[i, 2]', 'if i % 2 == 0 { mkI(i) } else { [] }'],
  B: ['mkB(i)', '(Box { name: "l{i}", xs: [i] })', 'if i % 2 == 0 { mkB(i) } else { Box { name: "z", xs: [] } }', '(() => mkB(i))()'],
  E: ['mkE(i)', 'A("lit{i}")', 'if i % 2 == 0 { mkE(i) } else { C }'],
  O: ['mkO(i)', 'Some("so{i}")', 'if i % 2 == 0 { mkO(i) } else { None }'],
  F: ['mkF(i)', '{ let k = "k{i}"\n () => k.len }', '(() => i)', 'if i % 2 == 0 { () => i } else { mkF(i) }', 'match i % 2 { 0 => (() => i), _ => mkF(i) }', 'retF(() => i)', 'genBack(mkF(i))'],
}

/** What is done with a new value p of kind k. Every one of these used to leak for some kind, or sits next to one that did. */
const CONSUMERS: [string, (p: string, k: Kind) => string, string?][] = [
  ['argument', (p, k) => `${USE[k]}(${p})`],
  ['let', (p, k) => `let v = ${p}\n  ${USE[k]}(v)`],
  ['var, assigned again', (p, k) => `var v = ${p}\n  v = ${p}\n  ${USE[k]}(v)`],
  ['generic argument', (p) => `gen(${p})`],
  ['generic result', (p, k) => `${USE[k]}(genBack(${p}))`],
  ['pushed', (p) => `var xs = [${p}]\n  xs.push(${p})\n  xs.len`],
  ['map values', (p, k) => `var m: Map<string, ${TYPE[k]}> = newMap()\n  m.set("k{i}", ${p})\n  m["k2"] = ${p}\n  m.set("k2", ${p})\n  put(&m, "k{i}", ${p})\n  m.len`],
  ['map read', (p, k) => `var m: Map<string, ${TYPE[k]}> = newMap()\n  m["k"] = ${p}\n  let got = m["k"]\n  var other = m["k"]\n  other = m["k"]\n  ${USE[k]}(m["k"]) + ${USE[k]}(got) + ${USE[k]}(other)`],
  ['tuple', (p) => `let t = (${p}, 1)\n  t.1`],
  ['wrapped', (p) => `let o = Some(${p})\n  if o.isSome() { 1 } else { 0 }`],
  ['closure argument', (p, k) => `let g = (x: ${TYPE[k]}) => ${USE[k]}(x)\n  g(${p})`],
  ['closure kept result', (p, k) => `let g = (x: ${TYPE[k]}) => x\n  ${USE[k]}(g(${p}))`],
  ['match', (p) => `match ${p} { _ => 1 }`],
  ['return from match', (p) => `match ${p} { _ => { return 1 } }`],
  ['break from match', (p) => `var n = 0\n  for j in 0..2 { match ${p} { _ => { n += 1\n break } } }\n  n`],
  ['continue from match', (p) => `var n = 0\n  for j in 0..2 { match ${p} { _ => { n += 1\n continue } } }\n  n`],
  ['? from match', () => `match inner$(i) { Ok(n) => n, Err(e) => e.len }`, 'fn inner$(i: int): Result<int, string> { match PRODUCER { _ => { let n = fail(i)?\n return Ok(n) } } }'],
  ['returned', (_, k) => `${USE[k]}(inner$(i))`, 'fn inner$(i: int): RESULT { return PRODUCER }'],
]

function generated(): Record<string, Case[]> {
  const out: Record<string, Case[]> = {}
  for (const k of Object.keys(MAKE) as Kind[]) {
    out[k] = MAKE[k].flatMap((p) => CONSUMERS.flatMap(([name, body, decl]): Case[] => {
      // a `match` header takes no bare struct literal
      return [{ name: `${name}: ${p}`, body: body(p, k), decls: decl?.replace('PRODUCER', () => p).replace('RESULT', () => TYPE[k]) }]
    }))
  }
  return out
}

for (const [kind, cases] of Object.entries(generated())) {
  test(`new ${TYPE[kind as Kind]} values are freed however they are used (${cases.length} combinations)`, async () => {
    await table(kind, DECLS, cases)
  })
}

// ── the four shapes the speed lane found, and their neighbours ───────────

const SHAPES: Case[] = [
  // 1. return, break or continue out of a match on a new value
  { name: 'return out of a match on a new Option', body: 'match mkO(i) { Some(s) => { return s.len }, None => { return 0 } }' },
  { name: 'nested matches, each left early', body: 'match mkO(i) { Some(a) => { match mkO(i) { Some(b) => { return a.len + b.len }, None => { return 0 } } }, None => { match mkR(i) { Ok(c) => c.len, Err(d) => { return d.len } } } }' },
  { name: 'nested matches in loops', body: 'var n = 0\n  for j in 0..3 { match mkE(i + j) { A(s) => { match mkO(j) { Some(t) => { n += t.len\n continue }, None => { n += s.len\n break } } }, B(k) => { n += k % 3 }, C => { continue } } }\n  n' },
  { name: 'a binding returned', body: 'sl(inner$(i))', decls: 'fn inner$(i: int): string { match mkE(i) { A(s) => { return s }, B(n) => "{n}", C => "c" } }' },
  { name: 'a binding yielded while another arm returns', body: 'sl(inner$(i))', decls: 'fn inner$(i: int): string { match mkE(i) { A(s) => s, B(n) => { return "{n}" }, C => "c" } }' },
  { name: 'a part of a binding returned', body: 'inner$(i).len', decls: 'fn mkOB$(i: int): Option<Box> => Some(mkB(i))\nfn inner$(i: int): int[] { match mkOB$(i) { Some(b) => { return b.xs }, None => [] } }' },
  { name: 'a binding returned through an alias, a block, an if and a match', body: 'sl(inner$(i))', decls: 'fn inner$(i: int): string { match mkE(i) { A(s) => { let t = s\n return { if i % 2 == 0 { t } else { match i { 1 => s, _ => t } } } }, B(n) => "{n}", C => "c" } }' },
  { name: 'a binding returned in a tuple, a variant, an array and a closure', body: 'match inner$(i) { Some(t) => t.0.len + t.1.len + t.2(), None => 0 }', decls: 'fn inner$(i: int): Option<(string, string[], () => int)> { match mkE(i) { A(s) => { return Some((s, [s, s], () => s.len)) }, _ => None } }' },
  { name: 'a guard leaves', body: 'match inner$(i) { Ok(n) => n, Err(e) => e.len }', decls: 'fn inner$(i: int): Result<int, string> { match mkO(i) { Some(s) if fail(i)? > 100 => Ok(s.len), Some(s) => { return Ok(s.len) }, None => Ok(1) } }' },
  { name: 'a binding kept outside the loop it breaks', body: 'var kept = ""\n  for j in 0..3 { match mkO(i) { Some(s) => { kept = s\n break }, None => { continue } } }\n  kept.len' },
  { name: 'a closure over a binding outlives the match', body: 'var fs: (() => int)[] = []\n  for j in 0..3 { match mkO(i) { Some(s) => { fs.push(() => s.len)\n break }, None => { continue } } }\n  if fs.len > 0 { fs[0]() } else { 0 }' },
  { name: 'a task over a binding outlives the match', body: 'match inner$(i) { Some(t) => await t, None => 0 }', decls: 'fn inner$(i: int): Option<Task<int>> { match mkO(i) { Some(s) => { return Some(spawn sl(s)) }, None => None } }' },
  { name: 'a user iterator left early', body: 'for x in (Count$ { n: i % 5 }) { if x == "c2" { return x.len } }\n  0', decls: 'type Count$ = { n: int }\nfn Count$.next(c: inout Count$): Option<string> { if c.n == 0 { return None }\n c.n -= 1\n Some("c{c.n}") }' },
  // the loop over a new value, and over a snapshot
  { name: 'return out of a loop over a new array', body: 'for x in mkA(i) { return x.len }\n  0' },
  { name: 'return out of a loop over a new map', body: 'for k, v in mapOf([("k{i}", "v{i}")]) { return k.len + v.len }\n  0' },
  { name: 'return out of a loop over a snapshot', body: 'var xs = mkA(i)\n  for x in xs { xs.push("z{i}")\n return x.len }\n  0' },
  { name: '? out of a loop over a new array', body: 'match inner$(i) { Ok(n) => n, Err(e) => e.len }', decls: 'fn inner$(i: int): Result<int, string> { var n = 0\n for x in mkA(i) { n += fail(i)? + x.len }\n Ok(n) }' },
  { name: 'break and continue in a loop over a new array', body: 'var n = 0\n  for j in 0..3 { for x in mkA(i) { n += x.len\n if j == 1 { break }\n continue } }\n  n' },
  { name: 'items kept past a loop over a new array', body: 'var kept = ""\n  for x in mkA(i) { kept = x\n break }\n  kept.len' },
  // 2. a lambda that captures, passed straight to a call
  { name: 'Json.has', body: 'let j = parseJson("\\{\\"a\\":{i}}").unwrap()\n  if j.has("a") { 1 } else { 0 }' },
  { name: 'a capturing lambda to map, filter and sortBy', body: 'let k = "k{i}"\n  let xs = [3, 1, 2].map((x) => "{x}-{k}")\n  let ys = [1, 2].filter((x) => k.len > x)\n  let zs = xs.sortBy((a, b) => a.len + k.len < b.len + k.len)\n  xs.len + ys.len + zs.len' },
  { name: 'a capturing lambda to a method with an inout receiver', body: 'var r = Router$ { seen: 0 }\n  let tag = "t{i}"\n  r.call("go{i}", (t) => { let _ = t.len + tag.len }) + r.seen', decls: 'type Router$ = { seen: int }\nfn Router$.call(r: inout Router$, s: string, on: (string) => void): int { on(s)\n r.seen += 1\n s.len }' },
  { name: 'closures kept by the callee', body: 'let k = "k{i}"\n  let a = keepF(() => k.len)\n  var b = Fs { fs: [] }\n  keepIf(() => k.len + 1, &b)\n  keepIf(mkF(i), &b)\n  var c = F1 { f: mkF(i) }\n  setF(() => k.len + 2, &c)\n  setF(mkF(i), &c)\n  a[0]() + b.fs[0]() + b.fs[1]() + c.f()' },
  { name: 'closures returned by the callee', body: 'let k = "k{i}"\n  let a = retF(() => k.len)\n  let b = genBack(a)\n  a() + b() + retF(mkF(i))()' },
  { name: 'one closure passed and kept many times', body: 'let k = "k{i}"\n  let g = () => k.len\n  var b = Fs { fs: [] }\n  keepIf(g, &b)\n  keepIf(g, &b)\n  fl(g) + fl(g) + g() + b.fs[1]()' },
  { name: 'closures in a map, stored by the callee and called', body: 'var m: Map<string, () => int> = newMap()\n  put(&m, "a", () => i)\n  put(&m, "a", mkF(i))\n  m["b"] = mkF(i)\n  m["a"]() + m["b"]() + fl(m["a"])' },
  { name: 'a closure over a closure', body: 'let f = compose$(mkF(i))\n  f() + compose$(() => i)()', decls: 'fn compose$(g: () => int): () => int => () => g() + 1' },
  { name: 'a recursive callee passes the closure on', body: 'let k = "k{i}"\n  rec$(i % 7, () => k.len)', decls: 'fn rec$(n: int, f: () => int): int => if n == 0 { f() } else { rec$(n - 1, f) }' },
  { name: 'closures called where they are made', body: 'mkF(i)() + (() => "q{i}")().len + (if i % 2 == 0 { mkF(i) } else { () => i })()' },
  { name: 'closures spawned', body: 'let k = "k{i}"\n  let a = spawn fl(() => k.len)\n  let b = spawn (() => k.len + 1)()\n  (await a) + (await b)' },
  { name: 'a closure keeps what it was given', body: 'let keep = (s: string) => () => s.len\n  let f = keep("s{i}")\n  let g = keep(mkS(i))\n  f() + g()' },
  // 3. a string chosen by an if (or built any other way) passed straight to a call
  { name: 'vars through if, match and a block are copied once', body: 'var a = "a{i}"\n  var b = "b{i}"\n  let s = if i % 2 == 0 { a } else { b }\n  let t = match i % 2 { 0 => a, _ => b }\n  let u = { a }\n  a = a + "!"\n  sl(if i % 2 == 0 { a } else { b }) + s.len + t.len + u.len' },
  { name: 'params through if and match', body: 'inner$("p{i}", "q{i}", i)', decls: 'fn inner$(a: string, b: string, i: int): int => sl(if i % 2 == 0 { a } else { b }) + sl(match i % 3 { 0 => a, 1 => b, _ => "z" })' },
  { name: 'array vars through if and match', body: 'var a = mkA(i)\n  var b = mkA(i + 1)\n  let s = if i % 2 == 0 { a } else { b }\n  a.push("x")\n  al(if i % 2 == 0 { a } else { b }) + al(s)' },
  { name: 'compared, measured, joined and printed away', body: 'var n = 0\n  if (if i % 2 == 0 { "e{i}" } else { mkS(i) }) == mkS(i) { n += 1 }\n  n += (match mkO(i) { Some(s) => s, None => "n{i}" }).len\n  n += (mkS(i) + (() => "c{i}")() + "{mkI(i)}").len\n  n += "<{if i % 2 == 0 { "e{i}" } else { "odd" }}>".len\n  n' },
  { name: 'appended', body: 'var s = "a{i}"\n  s = s + (if i % 2 == 0 { "b{i}" } else { "c" })\n  s += match mkO(i) { Some(o) => o, None => "n{i}" }\n  s += (() => "c{i}")()\n  var b = mkB(i)\n  b.name = b.name + (if i % 2 == 0 { "b{i}" } else { s })\n  var xs = mkA(i)\n  xs[0] += (if i % 2 == 0 { s } else { "c" })\n  s.len + b.name.len + xs[0].len' },
  { name: 'discarded', body: 'mkS(i)\n  mkF(i)\n  if i % 2 == 0 { mkS(i) } else { mkF(i)() }\n  if i % 3 == 0 { mkA(i) }\n  match mkO(i) { Some(s) => mkS(i), None => mkA(i) }\n  (() => "q{i}")()\n  let t = spawn mkS(i)\n  await t\n  1' },
  { name: 'discarded with temporaries as arguments', body: 'mkB(il(mkI(i)))\n  mkI(sl("t{i}"))\n  echoS(mkS(i))\n  1' },
  // 4. new strings put into a map or any other container
  { name: 'a Map of new strings, as response headers are', body: 'var h: Map<string, string> = newMap()\n  h.set("content-type", "text/{i}")\n  h["x-id{i}"] = "{i}"\n  h.set("content-type", "again {i}")\n  h["x-{i}".upper()] = "  v{i}  ".trim().lower()\n  var n = 0\n  for k, v in h { n += k.len + v.len }\n  n + h["content-type"].len + h.getOr("none{i}", "d{i}").len' },
  { name: 'a Map of strings read, changed and removed', body: 'var m: Map<string, string> = newMap()\n  m["k{i}"] = "a{i}"\n  m["k{i}"] += "b{i}"\n  let v = m["k{i}"]\n  var xs: string[] = []\n  xs.push(m["k{i}"])\n  let n = match m.remove("k{i}") { Some(x) => x.len, None => 0 }\n  v.len + xs[0].len + n + m.len' },
  { name: 'a Map of arrays changed in place', body: 'var m: Map<string, string[]> = newMap()\n  m["k"] = ["a{i}"]\n  m["k"].push("b{i}")\n  m["k"][0] = "c{i}"\n  m["k"][1] += "d"\n  var copy = m["k"]\n  copy.push("e")\n  let n = al(m["k"]) + m["k"].len\n  for x in m["k"] { m["k"].push(x)\n }\n  match m["k"] { xs => n + xs.len + m["k"].len + copy.len }' },
  { name: 'a Set of new strings', body: 'var s: Set<string> = newSet()\n  s.add("x{i}")\n  s.add("x{i}")\n  s.add(mkS(i))\n  s.add(if i % 2 == 0 { "e{i}" } else { "odd" })\n  s.len' },
  { name: 'inout callees keep what they are given', body: 'var xs: string[] = []\n  keepS("a{i}", &xs)\n  keepS(mkS(i), &xs)\n  keepS(if i % 2 == 0 { "e{i}" } else { "odd" }, &xs)\n  keepS(xs[0] + "q", &xs)\n  var s = S1 { s: "z{i}" }\n  setS("n{i}", &s)\n  setS(s.s + "!", &s)\n  setS(s.s, &s)\n  var m: Map<string, string> = newMap()\n  put(&m, "k{i}", "v{i}")\n  put(&m, "k{i}", m["k{i}"] + "w")\n  xs.len + xs[3].len + s.s.len + m["k{i}"].len' },
  { name: 'an inout callee hands its argument back', body: 'var xs: string[] = []\n  let a = sl(add$(&xs, "a{i}"))\n  let f = fun$(&xs, "b{i}")\n  a + f() + xs[0].len', decls: 'fn add$(xs: inout string[], a: string): string { xs.push(a)\n a }\nfn fun$(xs: inout string[], a: string): () => int { xs.push(a)\n () => a.len }' },
  { name: 'an inout callee replaces the whole array', body: 'var xs = ["z{i}"]\n  swap$(&xs, xs[0] + "q")\n  swap$(&xs, xs[1])\n  xs.len + xs[0].len', decls: 'fn swap$(xs: inout string[], a: string) { xs = [a, a] }' },
  // temporaries shown and compared
  { name: 'new values printed into strings and compared', body: 'var n = "{mkA(i)} {mkB(i)} {mkE(i)}".len + str(mkA(i)).len\n  if mkA(i) == ["a{i}", "b{i}"] { n += 1 }\n  if mkB(i) != mkB(i + 1) { n += 1 }\n  if mkE(i) == mkE(i) { n += 1 }\n  n' },
  { name: 'derived and own printers', body: '"{P$ { a: i, b: "x{i}" }} {Q$ { n: i }}".len', decls: 'type P$ = { a: int, b: string }\ntype Q$ = { n: int }\nfn Q$.show(q: Q$): string => "q{q.n}"' },
  // ? and values built around it
  { name: '? on a new Result whose error changes type', body: 'match inner$(i) { Ok(n) => n, Err(e) => e.len }', decls: 'fn inner$(i: int): Result<int, string> { Ok(sl(mkR(i)?)) }' },
  { name: '? on a held Result whose error changes type', body: 'match inner$(i) { Ok(n) => n, Err(e) => e.len }', decls: 'fn inner$(i: int): Result<int, string> { let r = mkR(i)\n let n = sl(r?)\n Ok(n + sl(r?)) }' },
  { name: '? inside a variant, a struct, a tuple and an array', body: 'match inner$(i) { Ok(n) => n, Err(e) => e.len }', decls: 'type W$ = { a: int, b: int }\nfn inner$(i: int): Result<int, string> { let o = Some(fail(i)?)\n let w = W$ { a: 1, b: fail(i)? }\n let t = (2, fail(i)?)\n let xs = [3, fail(i)?]\n Ok(o.or(0) + w.b + t.1 + xs[1]) }' },
  { name: 'return inside a variant', body: 'ol(inner$(i))', decls: 'fn inner$(i: int): Option<string> { Some(if i % 2 == 0 { return None } else { "s{i}" }) }' },
  // aliasing: what is freed after a call is never what someone else still holds
  { name: 'arguments run left to right, and are read as they were', body: 'var log: string[] = []\n  var v = i\n  let a = two(mkS(v), v)\n  let b = pair({ v = v + 1\n "{v}" }, mkS(v))\n  let c = add$(v, { v = v + 1\n "{v}{v}" })\n  var s = "s{i}"\n  let d = pair(s, { s = s + "more"\n "{s}" })\n  a * 7 + b * 5 + c * 3 + d + v', decls: 'fn add$(a: int, b: string): int => a * 100 + b.len' },
  { name: 'a map read while the map changes', body: 'var m: Map<string, string> = newMap()\n  m["k"] = "v{i}"\n  let a = pair(m["k"], { m["k"] = "w{i}{i}"\n m["k"] })\n  let g = m["k"]\n  m["k"] = "x"\n  a + g.len' },
]

test(`the shapes that grew, and their neighbours (${SHAPES.length} programs)`, async () => {
  const { src, expected } = await table('shapes', DECLS, SHAPES)
  // the same program built for the other hosts, with poisoned frees, prints the same
  const dir = mkdtempSync(join(tmpdir(), 'tin-leaks-shapes-'))
  const file = join(dir, 'shapes.tin')
  writeFileSync(file, src)
  const tin = new URL('../bin/tin', import.meta.url).pathname
  const opts = { env: { ...process.env, TIN_POISON: '1', TIN_SHARE: '', TIN_SHARE_START: '' }, encoding: 'utf8' as const, maxBuffer: 1 << 26 }
  const hosts: [string, string[], (out: string, k: string) => string][] = []
  if (wasmtime) hosts.push(['wasi', ['--target', 'wasi'], (out, k) => execFileSync(wasmtime!, ['run', out, k, String(MANY)], opts)])
  if (nativeAvailable()) hosts.push(['native', ['--native'], (out, k) => execFileSync(out, [k, String(MANY)], opts)])
  for (const [host, flags, go] of hosts) {
    const out = join(dir, `shapes-${host}`) + (host === 'wasi' ? '.wasm' : '')
    execFileSync(process.execPath, [tin, 'build', file, ...flags, '-o', out], opts)
    for (const [k, want] of expected.entries()) assert.equal(go(out, String(k)), want, `${host}: ${SHAPES[k].name}`)
  }
})

// ── leaving by a stop, a time limit or a panic: nothing is freed twice ───

const ABANDONED = `fn mkS(i: int): string => "s{i}"
fn mkA(i: int): string[] => ["a{i}", "b{i}"]
fn slow(i: int, s: string, f: () => int): int {
  match mkO(i) {
    Some(t) => {
      for x in mkA(i) {
        sleep(20ms)
        return s.len + t.len + x.len + f()
      }
      0
    }
    None => { sleep(20ms)
      s.len + f() }
  }
}
fn mkO(i: int): Option<string> => if i % 2 == 0 { Some("o{i}") } else { None }
fn nap(s: string): string { sleep(15ms)
  s + "!" }
/// Look one thing up.
tool fn look(key: string): string {
  var m: Map<string, string> = newMap()
  m["k"] = "v{key}"
  match mkO(key.len) {
    Some(s) => {
      for x in mkA(1) { if x.len > 0 { panic("look failed: {s} {m["k"]}") } }
      s
    }
    None => { let v = m["k"]
      (() => v)() }
  }
}
agent Helper { model: "mock", tools: [look] }
fn main() {
  var keep: string[] = []
  for i in 0..6 {
    let k = "k{i}"
    // stopped in the middle of the call
    let t = spawn slow(i, mkS(i), () => k.len)
    sleep(1ms)
    t.stop()
    // out of time while its temporaries are alive
    let u = spawn slow(i, if i % 2 == 0 { "e{i}" } else { k }, () => k.len)
    match u |> within(1ms) { Some(n) => keep.push("{n}"), None => keep.push("late {k}") }
    // and one that finishes
    keep.push("{slow(i, mkS(i), () => k.len)}")
    let w = spawn sl(nap(mkS(i)))
    keep.push("{await w}")
    keep.push(Helper.ask("look up {k}{if i % 2 == 0 { "x" } else { "" }}"))
    for j in 0..20 { keep.push("{mkA(j)}{k}") }
  }
  sleep(100ms)
  for s in keep { print(s) }
}
fn sl(s: string): int => s.len
`

test('stopped, timed out and panicking calls leave nothing freed twice', async () => {
  const outputs: [string, string | undefined][] = []
  for (const poison of [false, true]) {
    const r = await run(compile(ABANDONED, 'test.tin', { poison }).wasm, [], poison)
    assert.equal(r.error, undefined)
    outputs.push([r.out, r.error])
  }
  assert.deepEqual(outputs[1], outputs[0])
  assert.match(outputs[0][0], /late k0/)
})
