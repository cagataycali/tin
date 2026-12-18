// src/resumable.ts: functions that may suspend can unwind their stack into memory and rewind it later.
// Driven here by a tiny host whose sleep() unwinds every time: the output must be the same as without.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

function run(src: string, resumable: boolean) {
  const mod = new WebAssembly.Module(compile(src, 'r.tin', { resumable }).wasm as BufferSource)
  let ex: any
  const out: string[] = []
  const dv = () => new DataView(ex.memory.buffer)
  const str = (p: number) => new TextDecoder().decode(new Uint8Array(ex.memory.buffer, p + 4, dv().getInt32(p, true)))
  const cell = () => ex.__as_cell()
  const state = () => dv().getInt32(cell(), true)
  const tin: Record<string, Function> = {}
  for (const imp of WebAssembly.Module.imports(mod)) tin[imp.name] = () => { throw new Error(`host ${imp.name}`) }
  tin.print = (p: number) => out.push(str(p))
  let unwinds = 0
  tin.sleep = () => {
    if (!resumable) return
    if (state() === 2) return dv().setInt32(cell(), 0, true)
    unwinds++
    dv().setInt32(cell(), 1, true)
  }
  ex = new WebAssembly.Instance(mod, { tin } as any).exports
  if (resumable) {
    const buf = ex.__alloc(1 << 16)
    dv().setInt32(cell() + 4, buf, true)
  }
  ex.main()
  for (let n = 0; resumable && state() === 1; n++) {
    assert.ok(n < 100000)
    dv().setInt32(cell(), 2, true)
    ex.main()
  }
  return { out: out.join('\n'), unwinds }
}

test('unwinding at every sleep and rewinding gives the same output (calls in expressions, loops, ifs, maps)', () => {
  const src = `
fn add(a: int, b: int): int {
  sleep(1ms)
  a + b
}
fn pick(i: int): int => if i % 3 == 0 { add(i, 1) * 2 } else { -1 }
fn work(n: int): int {
  var s = 0
  for i in 0..n {
    s = s + add(i, if i % 2 == 0 { add(1, 1) } else { 0 })
    print("step {i} {s} {pick(i)}")
  }
  var j = 0
  while j < add(2, 1) {
    j += 1
    if j == 2 { continue }
    print("j {j}")
  }
  s
}
fn main() {
  for x in [3, 4] { print("work {x} = {work(x)}") }
  var m: Map<string, int> = newMap()
  m["a"] = add(5, 6)
  let parts = ["x", "y"].map((p) => p + str(add(1, 2)))
  print("m {m["a"]} {add(add(1, 2), add(3, 4))} {join(parts, ",")} {add(1, 1) > 1 && add(2, 2) == 4}")
}
`
  const a = run(src, false)
  const b = run(src, true)
  assert.ok(b.unwinds > 20, String(b.unwinds))
  assert.equal(b.out, a.out)
})

test('a branch that leaves while the other one suspends still leaves (return, break, continue)', () => {
  // found with the leak work: a value-giving if or match whose leaving branch suspends nowhere lost that branch, so
  // WASI and native builds fell through it and gave nothing
  const src = `
type Fs = { fs: (() => int)[] }
fn later(f: () => int): int { sleep(1ms)
  f() }
fn pick(i: int): int {
  let n = if i > 0 { return 100 } else { later(() => i + 1) }
  n
}
fn word(i: int): string {
  match i % 2 {
    0 => { return "even {i}" }
    _ => { sleep(1ms)
      "odd" }
  }
}
fn loops(): int {
  var s = 0
  for j in 0..6 {
    let v = if j == 1 { continue } else if j == 4 { break } else { later(() => j) }
    s += v * 10
  }
  s
}
fn main() {
  print("{pick(1)} {pick(0)}")
  print("{word(2)} {word(3)}")
  print(loops())
}
`
  const a = run(src, false)
  const b = run(src, true)
  assert.ok(b.unwinds > 3, String(b.unwinds))
  assert.equal(a.out, '100 1\neven 2 odd\n50')
  assert.equal(b.out, a.out)
})

test('every example and std still compiles to valid wasm with the resumable lowering', () => {
  for (const f of readdirSync(join(root, 'examples')).filter((f) => f.endsWith('.tin'))) {
    const file = join(root, 'examples', f)
    const src = readFileSync(file, 'utf8')
    const joined = bundle(file, src)
    let wasm: Uint8Array
    try {
      wasm = compile(joined.src, file, { segments: joined.segments, resumable: true, tests: !/fn main\(/.test(src) }).wasm
    } catch (e) {
      if ((e as Error).name === 'CompileError') continue // needs a JS module or a server flag
      throw e
    }
    assert.ok(WebAssembly.validate(wasm as BufferSource), f)
  }
})

test('a function with many suspending calls and many locals saves its frame in one place: code grows with sites + locals, not their product', () => {
  // 30 sleeps and 40 values live across them (each one a local saved with the frame)
  const lets = Array.from({ length: 40 }, (_, i) => `  let v${i} = n * ${i + 2} + ${i}`).join('\n')
  const sleeps = Array.from({ length: 30 }, (_, i) => `  sleep(1ms)\n  total += v${i}`).join('\n')
  const src = `fn work(n: int): int {\n${lets}\n  var total = 0\n${sleeps}\n  total + ${Array.from({ length: 40 }, (_, i) => `v${i}`).join(' + ')}\n}\n\nfn main() {\n  print(work(1))\n}\n`
  const plain = compile(src, 'many.tin').wasm.length
  const lowered = compile(src, 'many.tin', { resumable: true }).wasm.length
  // the frame is saved once (a store a local) and each site adds its test and exit; the rewind guards, the ANF temps
  // and the scheduler's own code come on top: about 7 KB here. Saving the frame at every site added 77 KB.
  assert.ok(lowered - plain < 15000, `the lowering added ${lowered - plain} bytes`)
  // the same output, every sleep unwinding and rewinding the frame
  const r = run(src, true)
  assert.equal(r.out, run(src, false).out)
  assert.equal(r.unwinds, 30)
})
