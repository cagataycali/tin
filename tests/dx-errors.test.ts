// Error messages the DX lane asked for, each with the fix `tin fix` applies.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, CompileError } from '../src/compiler.ts'

function fixOnce(src: string): string {
  try {
    compile(src, 'x.tin')
  } catch (e) {
    if (!(e instanceof CompileError)) throw e
    const fix = e.diagnostic.fix
    assert.ok(fix, `no fix offered for: ${e.diagnostic.message}`)
    return src.slice(0, fix.start) + fix.text + src.slice(fix.end)
  }
  assert.fail('expected a compile error')
}

test("dx errors: 'agent' as a type points at Agent, and the fix compiles", () => {
  const src = 'fn greet(robot: agent): string => robot("hi")\nfn main() {}\n'
  const fixed = fixOnce(src)
  assert.equal(fixed, 'fn greet(robot: Agent): string => robot("hi")\nfn main() {}\n')
  compile(fixed, 'x.tin')
})

test('dx errors: approve(call) says approve is a keyword, and the fix compiles', () => {
  const decl = '/// Launch.\nguarded tool fn nuke(x: string): string => "boom {x}"\n'
  const fixed = fixOnce(`${decl}fn main() { print(approve(nuke("y"))) }\n`)
  assert.equal(fixed, `${decl}fn main() { print(approve nuke("y")) }\n`)
  compile(fixed, 'x.tin')
})

test('fmt: keeps the space in approve (f)(x), which would otherwise become a call to approve', async () => {
  const { format } = await import('../src/fmt.ts')
  const src = '/// Launch.\nguarded tool fn nuke(x: string): string => "boom {x}"\n\nfn main() {\n  print(approve (nuke)("x"))\n}\n'
  const out = format(src)
  assert.match(out, /approve \(nuke\)\("x"\)/)
  compile(out, 'x.tin')
})
