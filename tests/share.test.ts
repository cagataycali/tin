// Sharing (src/checker.ts SHARE): strings and enum values are shared by a count of extra holders instead of being
// deep-copied. A program must not be able to tell. Each program here runs three times, as `tin run` does: with deep
// copies (TIN_SHARE=0), as always (sharing), and sharing with poisoned frees (TIN_POISON=1: a freed block is garbled and
// never reused, a double free traps), and all three print the same lines. Then sharing, plain and poisoned, as a WASI
// module under wasmtime and as a native executable, where those tools are installed.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeAvailable } from '../src/native.ts'
import { wasmtime } from './selfhost-helpers.ts'

const tin = new URL('../bin/tin', import.meta.url).pathname
const dir = mkdtempSync(join(tmpdir(), 'tin-share-'))

type Host = 'run' | 'wasi' | 'native'
const HOSTS: Host[] = ['run', ...(wasmtime ? ['wasi' as const] : []), ...(nativeAvailable() ? ['native' as const] : [])]

function run(file: string, env: Record<string, string>, host: Host = 'run'): string {
  const clean = { ...process.env, TIN_SHARE: '', TIN_POISON: '', ...env }
  const opts = { env: clean, encoding: 'utf8' as const, maxBuffer: 1 << 26 }
  if (host === 'run') return execFileSync(process.execPath, [tin, 'run', file], opts)
  const out = `${file}.${host}.${env.TIN_POISON ? 'poisoned' : 'shared'}`
  if (host === 'wasi') {
    execFileSync(process.execPath, [tin, 'build', file, '--target', 'wasi', '-o', out + '.wasm'], opts)
    return execFileSync(wasmtime!, ['run', out + '.wasm'], opts)
  }
  execFileSync(process.execPath, [tin, 'build', file, '--native', '-o', out], opts)
  return execFileSync(out, [], opts)
}

const DEEP = { TIN_SHARE: '0' }, SHARED = { TIN_SHARE: '1' }, POISONED = { TIN_SHARE: '1', TIN_POISON: '1' }

function same(name: string, src: string, want: string[], modes: Record<string, string>[] = [DEEP, SHARED, POISONED]) {
  const file = join(dir, name + '.tin')
  writeFileSync(file, src)
  for (const host of HOSTS) {
    for (const env of modes) {
      if (host !== 'run' && env === DEEP) continue
      assert.equal(run(file, env, host), want.join('\n') + '\n', `${host} ${JSON.stringify(env)}`)
    }
  }
}

test('appending to one holder of a shared string leaves the others', () => {
  same('append', `
fn main() {
  var a = "x{1}"
  a = a + "y"
  let b = a
  var c = a
  c = c + "c"
  a = a + "a"
  a = a + "a"
  var keep: string[] = []
  for i in 0..4 {
    keep.push(a)
    a = a + "{i}"
  }
  print("{a} {b} {c} {keep}")
}`, ['x1yaa0123 x1y x1yc ["x1yaa", "x1yaa0", "x1yaa01", "x1yaa012"]'])
})

test('a shared enum outlives the variable it came from, payload and all', () => {
  same('enum', `
type Node = Leaf(string) | Fork(Node[]) | Nothing
fn show(n: Node): string => match n {
  Leaf(s) => s,
  Fork(kids) => "(" + kids.map((k) => show(k)).join(" ") + ")",
  Nothing => "-",
}
fn main() {
  var a = Fork([Leaf("l" + "1"), Nothing, Fork([Leaf("l" + "2")])])
  let b = a
  var all: Node[] = []
  for i in 0..3 { all.push(a) }
  a = Leaf("new" + "er")
  all[1] = a
  print("{show(a)} {show(b)} {show(all[0])} {show(all[1])} {show(all[2])}")
  match all[0] {
    Fork(kids) => {
      var mine = kids
      mine.push(Leaf("m" + "ine"))
      mine[0] = Nothing
      print("{show(Fork(mine))} {show(b)}")
    }
    _ => {}
  }
}`, ['newer (l1 - (l2)) (l1 - (l2)) newer (l1 - (l2))', '(- - (l2) mine) (l1 - (l2))'])
})

test('? takes a copy out of a Result that something else still holds', () => {
  same('question', `
type Store = { r: Result<string[], string>, s: Option<string> }
fn get(s: Store): Result<string[], string> => s.r
fn name(s: Store): Option<string> => s.s
fn mine(s: Store): Result<string, string> {
  var xs = get(s)?
  xs.push("mi" + "ne")
  Ok(xs.join(","))
}
fn first(s: Store): Option<string> {
  var n = name(s)?
  n = n + "!"
  Some(n)
}
fn main() {
  let s = Store { r: Ok(["a" + "b"]), s: Some("n" + "m") }
  for i in 0..3 { print("{mine(s)} {first(s)}") }
  print("{s.r} {s.s}")
}`, [...Array(3).fill('Ok("ab,mine") Some("nm!")'), 'Ok(["ab"]) Some("nm")'])
})

test('sharing and giving up millions of values runs in constant memory', () => {
  // a leak of one 4 KiB string a turn would pass 4 GiB and panic with "out of memory"
  same('leak', `
type Msg = Text(string) | Many(string[])
fn pass(m: Msg): Msg => m
fn main() {
  var total = 0
  let big = "x".repeat(2000)
  var held: Msg = Text("start")
  for i in 0..2500000 {
    var s = big + "!"
    let t = s
    held = Text(t)
    let again = pass(held)
    s = s + "?"
    match again {
      Text(v) => total += v.len - 2000
      Many(v) => total += v.len
    }
  }
  print(total)
}`, ['2500000'], [DEEP, SHARED]) // not poisoned: poison never reuses a freed block
})

test('maps, closures and JSON trees share without changing what they print', () => {
  same('mix', `
fn main() {
  var m: Map<string, Option<string>> = newMap()
  var last = "k"
  for i in 0..200 {
    let key = "k{i % 17}"
    m.set(key, Some(last))
    last = key
  }
  let copy = m
  m.set("k1", None)
  let lastNow = last
  let f = () => "{lastNow} {copy.at("k1")}"
  last = last + "x"
  print("{f()} {m.at("k1")} {last}")
  let j = parseJson("\\{\\"a\\":[1,\\"two\\",\\{\\"b\\":null}]}").unwrap()
  var j2 = j
  j2 = parseJson("[2]").unwrap()
  print("{j.stringify()} {j2.stringify()}")
}`, ['k12 Some("k0") None k12x', '{"a":[1,"two",{"b":null}]} [2]'])
})

test('a type nothing copies is dropped without asking, beside types that are shared', () => {
  same('dropper', `
type Tree = Leaf | Node(Tree, Tree)
type Holder = Full(Tree, string) | Hollow
fn make(d: int): Tree => if d == 0 { Leaf } else { Node(make(d - 1), make(d - 1)) }
fn count(t: Tree): int => match t {
  Leaf => 1
  Node(a, b) => count(a) + count(b)
}
fn size(h: Holder): int => match h {
  Full(t, name) => count(t) + name.len
  Hollow => 0
}
fn main() {
  var total = 0
  for i in 0..300 {
    var h = Full(make(6), "h{i}")
    var all: Holder[] = []
    all.push(h)
    all.push(h)
    h = Hollow
    total += size(all[0]) + size(all[1]) + size(h)
    all[0] = Hollow
    total += size(all[1])
  }
  print(total)
}`, ['60870'])
})
