// Map construction errors point at newMap(), and m[k] / m[k] = v work.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, CompileError } from '../src/compiler.ts'
import { lines, runTin } from './helpers.ts'

test('map index: m[k] = v sets, m[k] reads, m[k] += 1 updates', async () => {
  const out = await lines(`fn main() {
  var m: Map<string, int> = newMap()
  m["a"] = 1
  m["b"] = 2
  m["a"] += 10
  print(m["a"] + m["b"])
  print(m.at("b"))
  print(m.len)
  var words: Map<string, string[]> = newMap()
  words["x"] = ["one"]
  let k = "x"
  print(words[k])
  words[k] = words[k].concat(["two"])
  print(words["x"])
}`)
  assert.deepEqual(out, ['13', '2', '2', '["one"]', '["one", "two"]'])
})

test('map index: a missing key panics and names the key', async () => {
  const r = await runTin('fn main() {\n  var m: Map<int, string> = newMap()\n  m[1] = "a"\n  print(m[2])\n}')
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /no key 2 in the map/)
})

test('map index: setting needs a var, with a fix', async () => {
  const r = await runTin('fn main() {\n  let m: Map<string, int> = newMap()\n  m["a"] = 1\n}')
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /'m' is immutable/)
})

test('map index: Map() and Map {} say newMap(), and the fix compiles', () => {
  for (const bad of ['Map()', 'Map {}']) {
    const src = `fn main() {\n  var m: Map<string, int> = ${bad}\n  m["a"] = 1\n  print(m["a"])\n}\n`
    try {
      compile(src, 'x.tin')
      assert.fail(`expected an error for ${bad}`)
    } catch (e) {
      if (!(e instanceof CompileError)) throw e
      assert.match(e.message, /a Map is made with newMap\(\)/)
      assert.doesNotMatch(e.message, /keys/)
      const fix = e.diagnostic.fix!
      compile(src.slice(0, fix.start) + fix.text + src.slice(fix.end), 'x.tin')
    }
  }
})
