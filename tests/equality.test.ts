// == and != are structural: values are equal when their parts are.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, main, runTin } from './helpers.ts'

const TYPES = 'type Crew = | Wheels | Hands\ntype P = { x: int, name: string }\ntype Tree = | Leaf | Node { l: Tree, v: int, r: Tree }'

test('payload-free enums compare by variant', async () => {
  assert.deepEqual(await lines(main('let c = Wheels\nprint(c == Wheels)\nprint(c != Hands)\nprint(c == Hands)', TYPES)), ['true', 'true', 'false'])
})

test('structs, arrays, Options and recursive enums compare deeply', async () => {
  const out = await lines(main(`
print(P { x: 1, name: "a" } == P { x: 1, name: "a" })
print(P { x: 1, name: "a" } == P { x: 1, name: "b" })
print([[1], [2, 3]] == [[1], [2, 3]])
print([1, 2] == [1, 2, 3])
print(Some(3) == Some(3))
print(Some(3) != None)
let t = Node { l: Leaf, v: 1, r: Node { l: Leaf, v: 2, r: Leaf } }
print(t == Node { l: Leaf, v: 1, r: Node { l: Leaf, v: 2, r: Leaf } })
print(t == Node { l: Leaf, v: 1, r: Leaf })
print([Wheels, Hands].contains(Hands))`, TYPES))
  assert.deepEqual(out, ['true', 'false', 'true', 'false', 'true', 'true', 'true', 'false', 'true'])
})

test('a type holding a function has no ==', async () => {
  const r = await runTin(main('print(B { f: () => 1 } == B { f: () => 1 })', 'type B = { f: () => int }'))
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /'==' is not defined for B: it contains a function/)
})
