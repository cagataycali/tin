// A type declared in a module is laid out in that module's namespace, wherever it is used: a program may name a module's
// sum type whose variants hold the module's own types (mesh.Entry holds mesh.Peer and mesh.Device).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundle } from '../src/modules.ts'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'

async function run(files: Record<string, string>): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'tin-module-types-'))
  for (const [n, src] of Object.entries(files)) writeFileSync(join(dir, n), src)
  const j = bundle(join(dir, 'main.tin'), files['main.tin'])
  let out = ''
  const inst = await instantiate(compile(j.src, join(dir, 'main.tin'), { segments: j.segments }).wasm, { write: (t: string) => (out += t) })
  await inst.run()
  return out
}

test("a std module's sum type, named in a program's signature", async () => {
  assert.equal(await run({ 'main.tin': `import "std/mesh"
fn count(es: mesh.Entry[]): int => es.len
fn main() { print(count([])) }
` }), '0\n')
})

test("a module's own types inside its sum type, from a program that imports it under a name", async () => {
  assert.equal(await run({
    'shapes.tin': 'type Point = { x: int, y: int }\ntype Shape = Dot { at: Point } | Line { from: Point, to: Point } | Empty\nfn dot(x: int, y: int): Shape => Dot { at: Point { x, y } }\n',
    'main.tin': `import "./shapes.tin" as s
fn width(sh: s.Shape): int => match sh { Dot { at } => 0, Line { from, to } => to.x - from.x, Empty => 0 }
fn main() {
  let all: s.Shape[] = [s.dot(1, 2), Empty]
  print("{width(all[0])} {all.len}")
}
` }), '0 2\n')
})
