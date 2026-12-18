// tin doc: API docs from /// comments; and the packages example that it documents.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { docModule, markdown, moduleHtml } from '../src/doc.ts'

const root = join(import.meta.dirname, '..')
const tin = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [join(root, 'bin/tin'), ...args], { cwd, encoding: 'utf8' })

test('doc: the model lists public declarations with signatures and docs, methods under their type', () => {
  const m = docModule(readFileSync(join(root, 'examples/packages/geometry/vec.tin'), 'utf8'), 'geometry/vec.tin')
  assert.equal(m.name, 'vec')
  assert.equal(m.intro, 'Vectors in the plane.')
  assert.deepEqual(m.items.map((i) => [i.kind, i.name]), [['type', 'Vec'], ['type', 'Reach'], ['fn', 'reach']])
  const vec = m.items[0]
  assert.equal(vec.doc, 'A 2D vector, in meters.')
  assert.deepEqual(vec.children.map((c) => [c.kind, c.name, c.doc]), [
    ['field', 'x', 'Across, positive to the right.'],
    ['field', 'y', 'Up, positive away from the floor.'],
    ['method', 'len', 'The length of `v`: `Vec { x: 3.0, y: 4.0 }.len()` is 5.0.'],
    ['method', 'plus', '`v` and `w` added component by component.'],
  ])
  assert.equal(vec.children[2].sig, 'fn Vec.len(v: Vec): float')
  assert.deepEqual(m.items[1].children.map((c) => c.sig), ['Inside', 'Edge', 'Outside(float)'])
})

test('doc: traits, tools, agents, constants; internal names are left out', () => {
  const src = `// Intro line.
/// Shown as text.
trait Show2 {
  /// The text.
  fn text(x: Self): string
}
/// Sends money.
guarded tool fn pay(to: string, cents: int): string => "ok"
/// Answers.
agent Clerk { tools: [pay] }
let LIMIT = 100
fn __hidden() {}
fn string.shout(s: string): string => s.upper()
`
  const m = docModule(src, 'x.tin')
  assert.deepEqual(m.items.map((i) => [i.kind, i.name]), [['trait', 'Show2'], ['tool', 'pay'], ['agent', 'Clerk'], ['const', 'LIMIT'], ['type', 'string']])
  assert.equal(m.items[1].guarded, true)
  assert.equal(m.items[2].sig, 'agent Clerk { tools: [pay] }')
  assert.equal(m.items[3].sig, 'let LIMIT = 100')
  assert.equal(m.items[0].children[0].doc, 'The text.')
  const html = moduleHtml(m)
  assert.match(html, /guarded tool/)
  assert.match(html, /id="string\.shout"/)
})

test('doc: comment markdown is escaped, with code, bold, links and lists', () => {
  assert.equal(markdown('Use `a<b` **now**.\n\n- one\n- [two](https://x.y)'), '<p>Use <code>a&lt;b</code> <strong>now</strong>.</p>\n<ul><li>one</li><li><a href="https://x.y">two</a></li></ul>')
  assert.equal(markdown('[bad](javascript:alert(1))'), '<p>[bad](javascript:alert(1))</p>')
  assert.equal(markdown('<script>'), '<p>&lt;script&gt;</p>')
})

test('doc: tin doc in a package writes one page per file and an index; --json prints the model', () => {
  const out = mkdtempSync(join(tmpdir(), 'tin-doc-'))
  const r = tin(join(root, 'examples/packages/geometry'), 'doc', '-o', out)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /2 files, 5 items/)
  for (const f of ['index.html', 'lib.html', 'vec.html']) assert.ok(existsSync(join(out, f)), f)
  const page = readFileSync(join(out, 'vec.html'), 'utf8')
  assert.match(page, /<title>geometry: vec<\/title>/)
  assert.match(page, /fn Vec\.len\(v: Vec\): float/)
  assert.doesNotMatch(page, /<script/)
  const j = JSON.parse(tin(root, 'doc', 'examples/packages/geometry/lib.tin', '--json').stdout)
  assert.deepEqual(j[0].items.map((i: any) => i.name), ['VERSION', 'toRadians'])
  const bad = tin(root, 'doc')
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /which files/)
})

test('packages example: app uses ../geometry through tin.toml and tin.lock', () => {
  const r = tin(join(root, 'examples/packages/app'), 'run', 'main.tin')
  assert.equal(r.stdout, '0.5\nvec.Vec { x: 0.3, y: 0.5 }\nOutside(0.25)\n1.5707963267948966\n', r.stderr)
})
