// A name that only borrows (a let, a match binding, a loop item, a parameter, an operand) keeps the value it was given
// when the variable it came from changes. tests/poison/borrow-*.tin read freed memory before; tests/poison.test.ts runs
// them with poisoned frees, this file checks what each one prints (value semantics: the old value, never the new one).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runTin } from './helpers.ts'

const dir = join(dirname(fileURLToPath(import.meta.url)), 'poison')

const EXPECTED: Record<string, string> = {
  'spawn-agent-element': 'mock: p1\nmock: p1\nmock: p1\nmock: p1\nmock: p1\nmock: p1\nmock: p1\nmock: q2\n',
  'spent-copies': '1218922 1200\n',
  'map-entry-value': 'T { name: "+g3", kids: ["x2"], n: 7 }\nkey\nT { name: "+g3", kids: ["x2"], n: 7 }\nT { name: "changed1", kids: ["x2", "+g3"], n: 7 }\nT { name: "changed1", kids: ["x2"], n: 101 }\nT { name: "changed1", kids: ["c5+g3"], n: 7 }\nT { name: "changed1", kids: ["x2", "+g3"], n: 7 }\n{"x": [1, 5000000000], "y": [2]} ["j1", "k"]\n',
  'key-order': 'index 1\nvalue\nindex 0\nnumber\nindex 1\nvalue\nkey k1\nvalue\nkey k1\nvalue\nindex 0\nvalue at 0\n[T { f: "a1", n: 6, list: [] }, T { f: "v1v1", n: 2, list: [] }, T { f: "n1", n: 0, list: [] }, T { f: "n2", n: 0, list: [] }, T { f: "n1", n: 0, list: [] }] {"z": "z1", "k1": "v2v2"} B { rows: [[T { f: "w1", n: 1, list: [] }, T { f: "r2", n: 2, list: [] }]], at: 1 } ["j1", "k"]\n',
  'key-order': 'index 1\nvalue\nindex 0\nnumber\nindex 1\nvalue\nkey k1\nvalue\nkey k1\nvalue\nindex 0\nvalue at 0\n[T { f: "a1", n: 6, list: [] }, T { f: "v1v1", n: 2, list: [] }, T { f: "n1", n: 0, list: [] }, T { f: "n2", n: 0, list: [] }, T { f: "n1", n: 0, list: [] }] {"z": "z1", "k1": "v2v2"} B { rows: [[T { f: "w1", n: 1, list: [] }, T { f: "r2", n: 2, list: [] }]], at: 1 } ["j1", "k"]\n',
  'map-value-type': '{"t": 2, "a": 5000000000} {"t": 2.0, "a": 1.0} {"t": None, "a": None} {"t": ["t"], "a": []} 42 2\n',
  'arg-and-inout': 'hello1q2rrrr\n',
  'arg-then-inout': '["a1", "b2"] 2\n',
  'assign-all': '[["f1"], ["f2"], ["n3"]] {"k1": ["z1"]} ["j2", "k"]\n6 62 [9, 9, 9]\n',
  'assign-field': 'val2 j1kk\n',
  'assign-grow': 'new1 41 ["j2", "k"]\n',
  'assign-method': 'v1 41 ["j2", "k"]\n',
  'guard-and-loop': '["a1"]\ns1 ["j3"]\n',
  'json-spawn-match': '"a1" ["j2"]\n"b2" ["j2"]\n["m1"]\nOk(1)\n',
  'let-chain': '2\n2\n',
  'let-match-binding': 'm1\nNone\n',
  'let-match-index': 'm1\nNone\n',
  'let-try': '["a1", "b2"]\nOk(3)\n',
  'loop-try-match': '["a1"] ["j2", "k"]\n["b2"] ["j2", "k"]\n["c1"] ["j3", "k"]\n["d2"] ["j3", "k"]\nSome(1)\n',
  'shared-method-name': '["a1"] 3 ["j8", "k"]\n',
  'closure-callee': 'cap12\n',
  'reads-from-inout': '["m1"] ["m1"] ["m1"] ["m1"] [["m1"]] (["m1"], 1) ["j1", "k"]\nSome(1)\nSome(["n1"]) Some(["n1"]) None ["j2", "k"]\n',
  'write-places': '[It { n: 7, tags: ["t1", "m1"], name: "a1" }] 8 81 7 ["n1!"] ["j1", "k"]\ng2 ["v1"] ["j2", "k"]\n',
  'compound': 'P { names: ["z1", "y1q"], at: 0, n: 4 } ["j1", "k"]\nQ { items: [P { names: ["n1!"], at: 2, n: 0 }], calls: 2 } ["j2", "k"]\n',
  'match-early-exit': '["a0", "a2"] ["b1"] Some("c1!") None 1 ["j2", "k"]\n',
  'match-field': '["t1"]\n',
  'match-item': 'a1j3k4\n',
  'match-method-loop': 'h1\n["z1"] next1 ["j2"]\nc1\nd2\nnext1 p9pp\n["s1"] ["s2"] ["j3"]\nSome(1)\n',
  'match-result': '["a1", "b2"] ["j2", "k"]\n["c1"] ["c1"] ["j2", "k"]\n',
  'match-string': 'hello1!filler3more\n',
  'method-clears-subject': '["x1"]\n',
  'operands': 'n1 5 reset1\nm15\no1 5 ["r2"]\nfalse\n',
  'own-push': '["a1"] ["j2", "k"]\n["x1"] [None, Some(["x1"])] ["j3"]\n',
  'param-holder-inout': '["m1", "n2"]\nNone\n',
  'push-index-block': '["c3", "d4"]\nf1\n',
  'receivers': '["a1"] ["a1"] 2\ntrue\nd1\n',
  'spawn-agent-prompt': 'mock: p1\n["j2"] zzz\n',
  'spawn-closure-args': '["a1"]\npre9["b"]\n',
  'spawn-closure-field': 'a0\na0!\na1\na1!\na2\na2!\n',
  'spawn-closure': '["a0"]\n["a1"]\n["a2"]\n',
  'spawn-fields': 'mock: p0\nmock: p0\nmock: p1\nmock: p1\nmock: p2\nmock: p2\n3\n3\n3\n3\n3\n3\n',
  'spawn-print': 'sp1\nzz sp1! q2r\n',
  'str-of-let': 'hi1 hi1! q2r\n',
  'str-of-var': 'hi1q2r\n',
  'try-arg-and-inout': '["a1"] ["j2", "k"]\n["b1"] ["j2", "k"]\nSome(1)\n',
  'try-field-destructure': '["a1"] ["j2", "k"]\n["z1"] s2 ["k2", "k"]\nSome(1)\n',
}

test('every borrow program has its expected output', () => {
  const files = readdirSync(dir).filter((f) => f.startsWith('borrow-')).map((f) => f.slice('borrow-'.length, -'.tin'.length))
  assert.deepEqual(files.sort(), Object.keys(EXPECTED).sort())
})

for (const [name, want] of Object.entries(EXPECTED)) {
  test(`borrowed values survive a change: ${name}`, async () => {
    const r = await runTin(readFileSync(join(dir, `borrow-${name}.tin`), 'utf8'))
    assert.equal(r.error, undefined)
    assert.equal(r.out, want)
  })
}
