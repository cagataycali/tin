// The editor core (src/analysis.ts): what `tin lsp` and the playground answer.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { analyze, complete, completionSource, definition, hover, references, rename, symbols } from '../src/analysis.ts'

const SRC = `/// A point in the plane.
type Point = {
  /// Across.
  x: float,
  y: float,
}

type Shape = Circle { r: float } | Square(float)

/// Distance from the origin.
fn Point.len(p: Point): float {
  sqrt(p.x * p.x + p.y * p.y)
}

fn area(s: Shape): float {
  match s {
    Circle { r } => 3.14 * r * r,
    Square(side) => side * side,
  }
}

fn main() {
  let p = Point { x: 3.0, y: 4.0 }
  var total = 0
  for n in ["a", "bb"] {
    total += n.len
    print(n.upper())
  }
  let pick = (k: int) => k * 2
  print(p.len() + area(Circle { r: 1.0 }) + float(pick(total)))
}
`
const at = (s: string, k = 0, from = 0) => {
  const i = SRC.indexOf(s, from)
  assert.ok(i >= 0, `no ${s} in the source`)
  return i + k
}
const a = analyze(SRC)
const md = (off: number) => hover(a, off)?.markdown ?? ''

test('analysis: a clean program has no diagnostics and is fully typed', () => {
  assert.deepEqual(a.diagnostics, [])
  assert.ok(a.parsed)
  assert.ok(a.types.length > 20)
})

test('analysis: hover shows a local with its type, inferred by the checker', () => {
  assert.match(md(at('p.len()')), /let p: Point/)
  assert.match(md(at('total += ')), /var total: int/)
  assert.match(md(at('n.len')), /let n: string/)
  assert.match(md(at('side * side')), /let side: float/)
  assert.match(md(at('r * r')), /let r: float/)
  assert.match(md(at('k * 2')), /k: int/)
})

test('analysis: hover shows signatures and /// docs', () => {
  const len = md(at('len() +', 1))
  assert.match(len, /fn Point\.len\(p: Point\): float/)
  assert.match(len, /Distance from the origin\./)
  assert.match(md(at('Point {', 1)), /type Point = \{ x: float, y: float \}[\s\S]*A point in the plane/)
  assert.match(md(at('p.x *', 2)), /Point\.x: float[\s\S]*Across\./)
  // the standard library: its signature and its one-line note
  assert.match(md(at('upper')), /fn string\.upper\(s: string\): string[\s\S]*upper case/)
  assert.match(md(at('sqrt')), /fn sqrt\(x: float\): float[\s\S]*square root/i)
})

test('analysis: hover on an expression without a name shows its type', () => {
  assert.match(md(at('3.14')), /float/)
})

test('analysis: go to definition, for locals, fields, methods, types, variants', () => {
  const def = (off: number) => definition(a, off)?.span
  assert.deepEqual(def(at('p.len()')), { s: at('p = Point', 0), e: at('p = Point', 1) })
  assert.deepEqual(def(at('p.x *', 2)), { s: at('x: float'), e: at('x: float', 1) })
  assert.deepEqual(def(at('len() +', 1)), { s: at('len(p: Point)'), e: at('len(p: Point)', 3) })
  assert.deepEqual(def(at('Shape): float')), { s: at('Shape ='), e: at('Shape =', 5) })
  assert.deepEqual(def(at('Circle { r: 1')), { s: at('Circle {'), e: at('Circle {', 6) })
  assert.deepEqual(def(at('area(Circle')), { s: at('area(s'), e: at('area(s', 4) })
  assert.equal(definition(a, at('sqrt')), undefined, 'the standard library has no file to jump to')
})

test('analysis: references find every use, and the declaration', () => {
  const refs = references(a, at('total = 0'))
  assert.deepEqual(refs.map((r) => SRC.slice(r.s, r.e)), ['total', 'total', 'total'])
  // the declaration, the method's receiver, a parameter type, a struct literal
  assert.equal(references(a, at('Point = {')).length, 4)
})

test('analysis: rename edits every use, the method receiver included, and refuses bad names', () => {
  const r = rename(a, at('Point = {'), 'Vec')
  assert.ok(r.edits)
  const out = r.edits!.reduceRight((s, e) => s.slice(0, e.s) + 'Vec' + s.slice(e.e), SRC)
  assert.ok(!/\bPoint\b/.test(out), out)
  assert.deepEqual(analyze(out).diagnostics, [])
  const m = rename(a, at('len() +', 1), 'norm')
  const out2 = m.edits!.reduceRight((s, e) => s.slice(0, e.s) + 'norm' + s.slice(e.e), SRC)
  assert.match(out2, /fn Point\.norm\(p: Point\)/)
  assert.match(out2, /p\.norm\(\)/)
  assert.deepEqual(analyze(out2).diagnostics, [])
  assert.match(rename(a, at('sqrt'), 'root').error!, /standard library/)
  assert.match(rename(a, at('total = 0'), 'fn').error!, /keyword/)
  assert.match(rename(a, at('total = 0'), '2x').error!, /not a name/)
})

test('analysis: completion after a dot lists fields and methods of the receiver type', () => {
  const src = SRC.replace('print(p.len() +', 'print(p.     +')
  const off = src.indexOf('p.     +') + 2
  const labels = complete(analyze(completionSource(src, off)), off, src).map((c) => c.label)
  assert.deepEqual(labels.slice(0, 3), ['x', 'y', 'len'])
  // half-typed: `p.le`
  const src2 = SRC.replace('print(p.len() +', 'print(p.le    +')
  const off2 = src2.indexOf('p.le') + 4
  assert.ok(complete(analyze(completionSource(src2, off2)), off2, src2).some((c) => c.label === 'len'))
  // a string's methods come from the standard library
  const src3 = SRC.replace('print(n.upper())', 'print(n.)      ')
  const off3 = src3.indexOf('n.)') + 2
  const strs = complete(analyze(completionSource(src3, off3)), off3, src3).map((c) => c.label)
  for (const m of ['upper', 'trim', 'split', 'len']) assert.ok(strs.includes(m), `string completion lacks ${m}: ${strs}`)
})

test('analysis: completion elsewhere lists locals in scope first, then top-level and std names', () => {
  const off = at('print(p.len')
  const c = complete(a, off)
  const labels = c.map((x) => x.label)
  assert.deepEqual(labels.slice(0, 3), ['p', 'total', 'pick'])
  assert.ok(!labels.includes('n'), 'the loop variable is out of scope after the loop')
  for (const n of ['area', 'Point', 'Circle', 'print', 'map', 'match']) assert.ok(labels.includes(n), `missing ${n}`)
  assert.match(c.find((x) => x.label === 'total')!.detail, /var total: int/)
})

test('analysis: the outline lists declarations with their parts', () => {
  const s = symbols(a)
  assert.deepEqual(s.map((d) => [d.name, d.kind]), [['Point', 'type'], ['Shape', 'type'], ['Point.len', 'method'], ['area', 'fn'], ['main', 'fn']])
  assert.deepEqual(s[0].children!.map((c) => c.name), ['x', 'y'])
  assert.deepEqual(s[1].children!.map((c) => c.name), ['Circle', 'Square'])
})

test('analysis: a type error is reported with its fix, and the code before it is still typed', () => {
  const src = 'fn main() {\n  let n = 2\n  let s: string = n\n}\n'
  const b = analyze(src)
  assert.equal(b.diagnostics.length, 1)
  assert.match(b.diagnostics[0].message, /expected string, found int/)
  assert.equal(b.diagnostics[0].fix?.text, 'str(n)')
  assert.match(hover(b, src.indexOf('n\n'))!.markdown, /let n: int/)
})

test('analysis: a parse error is one diagnostic, and the rest of the file keeps its outline and types', () => {
  const b = analyze('fn main() {\n  let = 3\n}\n')
  assert.equal(b.diagnostics.length, 1)
  assert.equal(b.diagnostics[0].line, 2)
  // a half-typed declaration at the end of a good file
  const src = SRC + 'fn broken( {\n'
  const c = analyze(src)
  assert.equal(c.diagnostics.length, 1)
  assert.equal(c.diagnostics[0].line, src.split('\n').length - 1)
  assert.ok(c.recovered)
  assert.deepEqual(symbols(c).map((d) => d.name), ['Point', 'Shape', 'Point.len', 'area', 'main'])
  assert.match(hover(c, at('p.len()'))!.markdown, /let p: Point/)
  // an unclosed brace in the middle: what comes before it survives
  const mid = SRC.replace('fn area(s: Shape): float {', 'fn area(s: Shape): float {{')
  const d = analyze(mid)
  assert.equal(d.diagnostics.length, 1)
  assert.ok(symbols(d).some((x) => x.name === 'Point.len'))
  assert.match(hover(d, mid.indexOf('p.x *'))!.markdown, /p: Point/)
})

test('analysis: a type error keeps hover and completion for the code after it', () => {
  const src = SRC.replace('  var total = 0\n', '  let z: int = "s"\n  var total = 0\n')
  const b = analyze(src)
  assert.equal(b.diagnostics.length, 1)
  assert.match(b.diagnostics[0].message, /expected int, found string/)
  const off = (s: string, k = 0) => src.indexOf(s) + k
  assert.match(hover(b, off('p.len()'))!.markdown, /let p: Point/)
  assert.match(hover(b, off('n.upper'))!.markdown, /let n: string/)
  assert.match(hover(b, off('z: int'))!.markdown, /let z: int/, 'the declared type')
  // an error in one function does not hide the types in another
  const two = SRC.replace('  sqrt(p.x * p.x + p.y * p.y)', '  let bad: bool = p.x\n  sqrt(p.x * p.x + p.y * p.y)')
  const c = analyze(two)
  assert.equal(c.diagnostics.length, 1)
  assert.match(hover(c, two.indexOf('total += '))!.markdown, /var total: int/)
})

test('analysis: a file of tests needs no main', () => {
  assert.deepEqual(analyze('test "adds" { assertEq(1 + 1, 2) }\n').diagnostics, [])
})

test('analysis: every example analyzes without crashing, and its names resolve', () => {
  const dirs = ['examples', 'examples/agents']
  let n = 0
  for (const dir of dirs) {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.tin'))) {
      const src = readFileSync(`${dir}/${f}`, 'utf8')
      const b = analyze(src, f)
      if (/^import\s+"/m.test(src)) continue
      assert.ok(b.parsed, `${f}: ${JSON.stringify(b.diagnostics)}`)
      for (const r of b.refs) assert.equal(src.slice(r.span.s, r.span.e).split('.').pop(), r.def.name.split('.').pop()!.replace(/^test "(.*)"$/, (m) => m), `${f}: a reference to ${r.def.name} covers '${src.slice(r.span.s, r.span.e)}'`)
      n++
    }
  }
  assert.ok(n > 10)
})

test('analysis: traits show in hover, the outline, definitions and completion', () => {
  const src = readFileSync('examples/26-traits.tin', 'utf8')
  const b = analyze(src)
  assert.deepEqual(b.diagnostics, [])
  const s = symbols(b)
  const part = s.find((d) => d.name === 'Part')!
  assert.equal(part.kind, 'trait')
  assert.deepEqual(part.children!.map((c) => c.name), ['describe', 'healthy'])
  const h = hover(b, src.indexOf('Part {'))!.markdown
  assert.match(h, /trait Part \{ fn describe\(p: Self\): string; fn healthy\(p: Self\): bool \}/)
  assert.match(h, /Something a robot can report on/)
  // the bound in `fn report<T: Part>` points at the trait
  const bound = src.indexOf('T: Part>') + 3
  assert.deepEqual(definition(b, bound)?.span, part.span)
  assert.equal(references(b, bound).length >= 2, true)
  // a standard trait in a bound hovers with its doc
  const c = analyze('fn biggest<T: Ord>(xs: T[]): T => xs.sort()[xs.len - 1]\nfn main() { print(biggest([3, 1, 2])) }\n')
  assert.match(hover(c, 'fn biggest<T: O'.length)!.markdown, /trait Ord[\s\S]*compare/)
  assert.ok(complete(b, 0).some((x) => x.label === 'trait' && x.kind === 'keyword'))
  assert.ok(complete(b, src.indexOf('fn main')).some((x) => x.label === 'Part' && x.kind === 'trait'))
})

const PARTS = `trait Part {
  fn describe(p: Self): string
}

type Joint = { name: string }
type Wheel = { r: float }

fn Joint.describe(j: Joint): string => "joint {j.name}"
fn Wheel.describe(w: Wheel): string => "wheel {w.r}"
fn Joint.show(j: Joint): string => j.name

fn rep<T: Part>(x: T): string => x.describe()

fn main() {
  let j = Joint { name: "elbow" }
  print(rep(j))
  print(rep(Wheel { r: 0.1 }))
  print(j.describe())
}
`

test('analysis: renaming a method a trait asks for renames the trait and every type with it', () => {
  const a = analyze(PARTS)
  assert.deepEqual(a.diagnostics, [])
  for (const from of ['j.describe()', 'Joint.describe(', 'describe(p: Self)']) {
    const off = PARTS.indexOf(from) + from.indexOf('describe')
    const r = rename(a, off, 'say')
    assert.ok(r.edits, `${from}: ${r.error}`)
    const out = r.edits!.reduceRight((s, e) => s.slice(0, e.s) + 'say' + s.slice(e.e), PARTS)
    assert.ok(!out.includes('describe'), out)
    assert.deepEqual(analyze(out).diagnostics, [], out)
  }
  // a method a standard trait asks for is refused, with the reason
  const show = rename(a, PARTS.indexOf('show('), 'name')
  assert.match(show.error!, /standard trait Show/)
})

test('analysis: a half-typed member access keeps the function around it', () => {
  const src = PARTS.replace('  print(j.describe())\n}', '  let n: int = "oops"\n  print(j.describe())\n  j.\n}')
  const a = analyze(src)
  assert.deepEqual(a.diagnostics.map((d) => d.line), [21, 18], JSON.stringify(a.diagnostics))
  assert.match(a.diagnostics[1].message, /expected int, found string/)
  assert.ok(symbols(a).some((d) => d.name === 'main'))
  const off = src.indexOf('j.describe()') + 2
  assert.match(hover(a, off)!.markdown, /fn Joint\.describe/)
  assert.ok(definition(a, off))
  assert.ok(rename(a, src.indexOf('let j') + 4, 'k').edits)
})

test('analysis: independent errors are all reported, without echoes', () => {
  const src = `type P = { x: int }
fn main() {
  let a = P { x: 1 }
  let n: int = "s"
  print(a.lenn)
  let gone = nope(1)
  print(gone + 1)
  let ok: string = 5
}
`
  const a = analyze(src)
  const got = a.diagnostics.map((d) => [d.line, d.message.replace(/ \(.*$/, '')])
  assert.equal(got.length, 4, JSON.stringify(got))
  assert.deepEqual(got.map((g) => g[0]), [4, 5, 6, 8])
  assert.match(String(got[1][1]), /no field 'lenn'/)
  assert.match(String(got[2][1]), /nope/)
  // each keeps its own fix
  assert.equal(a.diagnostics[3].fix?.text, 'str(5)')
})

test('analysis: completion inside an unfinished call, `print(p.` with no `)` yet', () => {
  const src = SRC.replace('print(p.len() + area(Circle { r: 1.0 }) + float(pick(total)))', 'print(p.')
  const off = src.indexOf('print(p.') + 8
  const labels = complete(analyze(completionSource(src, off)), off, src).map((c) => c.label)
  assert.deepEqual(labels.slice(0, 3), ['x', 'y', 'len'])
  const src2 = SRC.replace('print(n.upper())', 'print(n.up')
  const off2 = src2.indexOf('n.up') + 4
  assert.ok(complete(analyze(completionSource(src2, off2)), off2, src2).some((c) => c.label === 'upper'))
})
