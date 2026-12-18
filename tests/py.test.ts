// import py "module" { extern fn ... }: Python through one subprocess and line-JSON. Skipped without python3.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { findPython } from '../src/py.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-py-'))
const skip = findPython(dir) ? false : 'python3 is not installed'
writeFileSync(join(dir, 'helpers.py'), `
from dataclasses import dataclass
@dataclass
class Point:
    x: float
    y: float
def mid(a: Point, b: Point) -> Point:
    return Point((a['x'] + b['x']) / 2, (a['y'] + b['y']) / 2)
def kinds(x: float, xs: list, n: int) -> str:
    return f"{type(x).__name__} {[type(v).__name__ for v in xs]} {type(n).__name__}"
def shout(s, times=1):
    print("python print goes to stderr")
    return (s.upper() + "!") * times
def boom(n: int) -> int:
    raise ValueError(f"bad {n}")
def big(n: int) -> int:
    return n * 2 + 1
def wrong() -> int:
    return "nope"
def maybe(x=None):
    return "none" if x is None else f"got {x}"
def nan() -> float:
    return float('nan')
NOT_A_FUNCTION = 3
`)
const run = (name: string, src: string) => {
  const f = join(dir, name)
  writeFileSync(f, src)
  return spawnSync(tin, ['run', f], { encoding: 'utf8' })
}

test('the example: a .py next to the program, the standard library, dataclasses, Result', { skip }, () => {
  const r = spawnSync(tin, ['run', join(root, 'examples/py/stats.tin')], { encoding: 'utf8' })
  assert.equal(r.stderr, '')
  assert.equal(r.stdout, 'mean 5.0, median 4.5, stdev 2.138\n["robot", "arm, left", "42"]\npython said: ValueError: -3 is not positive\n12\n')
})

test('values cross typed both ways: structs, floats stay floats, i64 stays exact, Option is None', { skip }, () => {
  const r = run('values.tin', `import py "helpers" {
  extern fn mid(a: Point, b: Point): Point
  extern fn kinds(x: float, xs: float[], n: int): string
  extern fn big(n: i64): i64
  extern fn maybe(x: Option<int>): string
  extern fn shout(s: string, times: int): string
}
type Point = { x: float, y: float }
fn main() {
  let m = mid(Point { x: 0.0, y: 0.0 }, Point { x: 3.0, y: 5.0 })
  print("{m.x} {m.y}")
  print(kinds(2.0, [1.0, 2.5], 3))
  let n: i64 = 2305843009213693951
  print(big(n))
  print(maybe(None))
  print(maybe(Some(4)))
  print(shout("hi", 2))
}
`)
  assert.equal(r.stdout, '1.5 2.5\nfloat [\'float\', \'float\'] int\n4611686018427387903\nnone\ngot 4\nHI!HI!\n')
  assert.equal(r.stderr, 'python print goes to stderr\n')
})

test('externs are checked against Python before main runs', { skip }, () => {
  const cases: [string, string, RegExp][] = [
    ['nosuchmodule_xyz', 'extern fn f(): int', /import py "nosuchmodule_xyz": ModuleNotFoundError: No module named 'nosuchmodule_xyz'\n  \S+ does not have it; install it there:  \S+ -m pip install nosuchmodule_xyz/],
    ['helpers', 'extern fn nope(): int', /module 'helpers' has no 'nope'/],
    ['helpers', 'extern fn NOT_A_FUNCTION(): int', /'helpers.NOT_A_FUNCTION' is not a function/],
    ['helpers', 'extern fn shout(text: string): string', /'helpers.shout' has no parameter 'text' \(it takes: s, times\)/],
    ['helpers', 'extern fn mid(a: Point): Point', /'helpers.mid' needs the argument 'b'/],
    ['math', 'extern fn sqrt(a: float, b: float): float', /'math.sqrt' takes 1 argument by position; the extern fn declares 2/],
  ]
  cases.forEach(([m, decl, err], i) => {
    const r = run(`bad${i}.tin`, `import py "${m}" {\n  ${decl}\n}\ntype Point = { x: float, y: float }\nfn main() { print("main ran") }\n`)
    assert.equal(r.status, 1, decl)
    assert.equal(r.stdout, '', decl)
    assert.match(r.stderr, err)
  })
})

test('a Python exception: Err for a Result extern, otherwise the program stops; a wrong type is caught', { skip }, () => {
  const ok = run('exc.tin', 'import py "helpers" {\n  extern fn boom(n: int): Result<int, string>\n}\nfn main() {\n  match boom(3) {\n    Ok(v) => print(v),\n    Err(e) => print("err: {e}"),\n  }\n}\n')
  assert.equal(ok.stdout, 'err: ValueError: bad 3\n')
  const stop = run('exc2.tin', 'import py "helpers" {\n  extern fn boom(n: int): int\n}\nfn main() {\n  print(boom(3))\n}\n')
  assert.equal(stop.status, 1)
  assert.match(stop.stderr, /ValueError: bad 3/)
  const wrong = run('wrong.tin', 'import py "helpers" {\n  extern fn wrong(): int\n}\nfn main() {\n  print(wrong())\n}\n')
  assert.equal(wrong.status, 1)
  assert.match(wrong.stderr, /expected an integer/)
  // NaN is not JSON: Python says so, and nothing reads a line it cannot parse
  const nan = run('nan.tin', 'import py "helpers" {\n  extern fn nan(): Result<float, string>\n}\nfn main() {\n  print(nan())\n}\n')
  assert.match(nan.stdout, /^Err\("ValueError: Out of range float values are not JSON compliant/)
  assert.equal(nan.status, 0)
})

test('Python is outside code: a free tool cannot reach it; a py import must list its functions', () => {
  const src = 'import py "helpers" {\n  extern fn big(n: int): int\n}\n/// Double it.\ntool fn twice(n: int): int => big(n)\nagent A { model: "x", tools: [twice] }\nfn main() { print(A.ask("2")) }\n'
  assert.throws(() => compile(src, join(dir, 'caps.tin')), /tool 'twice' can call Python \(helpers\) \(an extern fn\)/)
  assert.throws(() => compile('import py "numpy"\nfn main() {}', 'x.tin'), /a Python import lists its functions/)
})
