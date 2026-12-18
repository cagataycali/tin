// One check reports every independent error, so a model fixes them in one round.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile, CompileError } from '../src/compiler.ts'
import { analyze } from '../src/analysis.ts'

const SRC = `trait Shape { fn area(s: Self): float }
type Tri = { b: float }
fn twice<T: Shape>(x: T): float => 2.0 * x.area()
fn same<T: Show>(a: T, b: T): bool => a == b
fn main() {
  let xs = [1, 2]
  print(twice(Tri { b: 1.0 }))
  print(xs.lenn)
  let bad: int = "s"
  print(bad + 1)
  print(xs.len)
}
fn helper(): int => "no"
`

function errorsOf(src: string): CompileError {
  try {
    compile(src, 'x.tin')
  } catch (e) {
    if (e instanceof CompileError) return e
    throw e
  }
  assert.fail('expected compile errors')
}

test('many errors: every independent error is reported, in source order', () => {
  const e = errorsOf(SRC)
  assert.deepEqual(e.diagnostics.map((d) => [d.line, d.message]), [
    [4, "'==' needs T: Eq"],
    [7, "Tri does not satisfy Shape: it has no method 'area'"],
    [8, "int[] has no field 'lenn'"],
    [9, 'expected int, found string'],
    [13, 'expected int, found string'],
  ])
  assert.equal(e.diagnostic, e.diagnostics[0])
  assert.match(e.message, /5 errors$/)
})

test('many errors: a statement that uses a name whose let failed is skipped, not reported again', () => {
  const e = errorsOf('fn main() {\n  let a = nope(1)\n  let b = a + 1\n  print(b.nope)\n  print(1 + true)\n}\n')
  assert.deepEqual(e.diagnostics.map((d) => d.line), [2, 5])
})

test('many errors: a function whose inferred return type failed does not make its callers fail', () => {
  const e = errorsOf('fn f() => 1 + "a"\nfn main() {\n  let x = f()\n  print(x * 2)\n}\n')
  assert.equal(e.diagnostics.length, 1)
  assert.equal(e.diagnostics[0].line, 1)
})

test('many errors: one error still reads exactly as before', () => {
  const e = errorsOf('fn main() {\n  let x: int = "a"\n}\n')
  assert.equal(e.diagnostics.length, 1)
  assert.doesNotMatch(e.message, /errors$/)
})

test('many errors: tin check --json and the editor core list them all', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-many-'))
  try {
    const f = join(dir, 'x.tin')
    writeFileSync(f, SRC)
    const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'bin', 'tin'), 'check', f, '--json'], { encoding: 'utf8' })
    assert.equal(JSON.parse(r.stdout).diagnostics.length, 5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  assert.equal(analyze(SRC, 'x.tin').diagnostics.length, 5)
})

// A failed `let` with a written type still gives later code that type.
test('many errors: a failed let with a type annotation keeps checking code that uses it', () => {
  const e = errorsOf('fn main() {\n  let a: int = "x"\n  let b = a + 1\n  print(b.foo)\n}\n')
  assert.deepEqual(e.diagnostics.map((d) => [d.line, d.message]), [[2, 'expected int, found string'], [4, "int has no field 'foo'"]])
})

// Typos get a "did you mean" with a fix.
test('typos: names, functions, fields and lengths offer a fix', () => {
  const cases: [string, RegExp, string][] = [
    ['fn total(): int => 1\nfn main() { print(totl()) }\n', /did you mean 'total'/, 'print(total())'],
    ['fn main() {\n  let count = 3\n  print(cout)\n}\n', /did you mean 'count'/, 'print(count)'],
    ['type P = { name: string }\nfn main() { print(P { name: "a" }.nmae) }\n', /did you mean 'name'/, '.name)'],
    ['fn main() {\n  let xs = [1]\n  print(lenn(xs))\n}\n', /the length is a field/, 'print(xs.len)'],
    ['fn main() {\n  let xs = [1]\n  print(xs.lenght)\n}\n', /the length is `.len`/, 'print(xs.len)'],
    ['fn main() {\n  let s = "ab"\n  print(s.size)\n}\n', /the length is `.len`/, 'print(s.len)'],
  ]
  for (const [src, re, want] of cases) {
    const e = errorsOf(src)
    assert.match(e.message, re, src)
    const fix = e.diagnostic.fix!
    assert.ok(fix, `no fix for ${src}`)
    const fixed = src.slice(0, fix.start) + fix.text + src.slice(fix.end)
    assert.ok(fixed.includes(want), fixed)
    compile(fixed, 'x.tin')
  }
  // a built-in function used as a value is not offered as a fix for a misspelt value
  assert.equal(errorsOf('fn main() { print(pirnt) }\n').diagnostic.fix, undefined)
})

// `tin fix` applies every fix it has, not just those before the first unfixable error.
test('tin fix: an error without a fix does not stop the fixes after it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-fix-'))
  try {
    const f = join(dir, 'x.tin')
    writeFileSync(f, 'fn main() {\n  let a: int = "x"\n  let n = 5\n  n = 6\n  print(lenn([1]))\n}\n')
    const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'bin', 'tin'), 'fix', f], { encoding: 'utf8' })
    assert.equal(r.status, 1)
    assert.match(r.stderr, /2 fix\(es\) applied; this error has no automatic fix/)
    const out = readFileSync(f, 'utf8')
    assert.match(out, /var n = 5/)
    assert.match(out, /print\(\(\[1\]\)\.len\)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
