// The holder counts sharing depends on (src/checker.ts SHARE) can only be wrong in the safe direction. A count that
// reaches its largest value stays there and its block is kept for good, and a match gives up the copy or the new value
// it matched on, so counts do not creep. Found by review: a match whose guard changed its subject kept one holder a
// pass, and after 2^32 passes the count wrapped and a live block was freed (tests/fixtures/share-wrap.tin).
//
// TIN_SHARE_START=n (tests only) gives a block that count with its second holder, so the top is a few copies away.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeAvailable } from '../src/native.ts'
import { compile } from '../src/compiler.ts'

const tin = new URL('../bin/tin', import.meta.url).pathname
const dir = mkdtempSync(join(tmpdir(), 'tin-counts-'))

function run(file: string, env: Record<string, string>): string {
  const clean = { ...process.env, TIN_SHARE: '', TIN_POISON: '', TIN_SHARE_START: '', ...env }
  return execFileSync(process.execPath, [tin, 'run', file], { env: clean, encoding: 'utf8', maxBuffer: 1 << 26 })
}

function same(name: string, src: string, want: string[], modes: Record<string, string>[]) {
  const file = join(dir, name + '.tin')
  writeFileSync(file, src)
  for (const env of modes) assert.equal(run(file, env), want.join('\n') + '\n', JSON.stringify(env))
}

// strings, an enum that owns one, and a box moved out of with ?: each held many times, each given up many times
const MANY = `
type Msg = Text(string) | Quiet
type Box = { r: Result<string, string> }
fn get(b: Box): Result<string, string> => b.r
fn first(b: Box): Result<string, string> {
  var v = get(b)?
  v = v + "!"
  Ok(v)
}
fn main() {
  let s = "str{1}"
  var kept = s
  let m = Text("msg" + "{2}")
  var keptMsg = m
  let b = Box { r: Ok("box" + "{3}") }
  for round in 0..3 {
    var many: string[] = []
    var msgs: Msg[] = []
    var boxes: Box[] = []
    for i in 0..8 {
      many.push(s)
      msgs.push(m)
      boxes.push(b)
      print(first(b))
    }
    many = []
    msgs = []
    boxes = []
    var junk = "junk{round}"
    var junkMsg = Text("junkmsg{round}")
    print("{kept} {s} {keptMsg} {m} {b.r} {junk} {junkMsg}")
  }
}`

const MANY_OUT = [0, 1, 2].flatMap((round) => [
  ...Array(8).fill('Ok("box3!")'),
  `str1 str1 Text("msg2") Text("msg2") Ok("box3") junk${round} Text("junkmsg${round}")`,
])

test('a count at its largest value stays there: nothing is freed under a holder', () => {
  // all ones, all ones but a few, and the ordinary start: the same output, with freed memory poisoned too
  const modes = [{}, { TIN_POISON: '1' }].flatMap((p: Record<string, string>) => [
    { ...p },
    { ...p, TIN_SHARE_START: '-1' },
    { ...p, TIN_SHARE_START: '-2' },
    { ...p, TIN_SHARE_START: '-4' },
  ])
  same('many', MANY, MANY_OUT, [...modes, { TIN_SHARE: '0' }])
})

test('a match gives up the copy or the new value it matched on, whatever its arms hand back', () => {
  // deep copies show it: a copy kept per pass is 4 KiB, and 3 million passes of that do not fit in 4 GiB
  same('matches', `
type St = { o: Option<string> }
fn reset(s: inout St, keep: Option<string>): bool {
  s.o = keep
  true
}
fn fresh(keep: Option<string>): Option<string> => keep
fn main() {
  let keep = Some("k".repeat(4000))
  var st = St { o: keep }
  let other = "other{2}"
  var t = 0
  for i in 0..1500000 {
    let r = match st.o {
      Some(v) if reset(&st, keep) => v
      _ => other
    }
    let q = match fresh(keep) {
      Some(v) => v
      None => other
    }
    t += r.len - q.len + 1
  }
  print("{t} {keep.or(other).len}")
}`, ['1500000 4000'], [{ TIN_SHARE: '0' }, {}])
})

test('the program the review broke prints its value four times', () => {
  // 2^32 + 4 matches: natively where a C compiler and wasm2c are there (the same code either way)
  const file = new URL('fixtures/share-wrap.tin', import.meta.url).pathname
  const want = [0, 1, 2, 3].map((b) => `Some("precious1") Some("precious1") Some("JUNK${b}JUNK") JJJJ${b}JJJJ`).concat('Some("precious1")')
  if (!nativeAvailable()) return assert.equal(run(file, {}), want.join('\n') + '\n')
  const exe = join(dir, 'wrap')
  execFileSync(process.execPath, [tin, 'build', file, '--native', '-o', exe], { env: { ...process.env, TIN_SHARE: '', TIN_POISON: '', TIN_SHARE_START: '' } })
  assert.equal(execFileSync(exe, [], { encoding: 'utf8' }), want.join('\n') + '\n')
})

test('free takes one holder away, frees at none, and never touches a count of all ones', async () => {
  // the allocator itself: getting there through a program would take 2^32 frees
  const { wasm } = compile('fn main() {}')
  const module = await WebAssembly.compile(wasm as BufferSource)
  const imports: Record<string, Record<string, () => number>> = {}
  for (const i of WebAssembly.Module.imports(module)) (imports[i.module] ??= {})[i.name] = () => 0
  const ex = (await WebAssembly.instantiate(module, imports)).exports as unknown as { memory: WebAssembly.Memory; __alloc(n: number): number; __free(p: number): void }
  const count = () => new DataView(ex.memory.buffer)
  const p = ex.__alloc(20)
  assert.equal(count().getInt32(p - 4, true), 0, 'a new block has one holder')
  count().setInt32(p - 4, -1, true)
  for (let i = 0; i < 3; i++) ex.__free(p)
  assert.equal(count().getInt32(p - 4, true), -1)
  assert.notEqual(ex.__alloc(20), p, 'a block counted to the top is never given out again')
  const q = ex.__alloc(20)
  count().setInt32(q - 4, 2, true)
  ex.__free(q)
  ex.__free(q)
  assert.equal(count().getInt32(q - 4, true), 0)
  assert.notEqual(ex.__alloc(20), q, 'still held once')
  ex.__free(q)
  // with TIN_POISON=1 a freed block is never given out again
  if (process.env.TIN_POISON === '1') return
  const again = ex.__alloc(20)
  assert.equal(again, q, 'the last free gives the block back')
  assert.equal(count().getInt32(again - 4, true), 0, 'a reused block starts with one holder')
})

test('closure and task counts stop at their largest value too', () => {
  const prelude = readFileSync(new URL('../src/prelude.ts', import.meta.url), 'utf8')
  assert.match(prelude, /fn __copy_fn\(p: int\): int \{[\s\S]{0,300}?rc >= 0 && rc < 2147483647/)
  assert.match(prelude, /fn __drop_fn\(p: int\) \{[\s\S]{0,120}?rc == 2147483647 \{ return \}/)
  assert.match(prelude, /fn __copy_task\(p: int\): int \{[\s\S]{0,160}?holders < 2147483647/)
})
