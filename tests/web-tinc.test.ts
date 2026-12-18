// web/tinc.js (the compiler written in Tin, as WebAssembly, for JavaScript hosts) answers as src/compiler.ts does: the
// same module bytes and the same refusals, with the options consumers pass. build/tinc.wasm comes from sh bootstrap.sh.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile, CompileError } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { compiler, CompileError as WebError } from '../web/node.js'
import { createCompiler } from '../web/tinc.js'

const root = join(import.meta.dirname, '..')

function ts(src: string, name: string, options: Record<string, boolean>) {
  if (!/^import "std\//m.test(src)) return compile(src, name, options)
  const j = bundle(name, src)
  return compile(j.src, name, { ...options, segments: j.segments })
}

function same(src: string, name: string, options: Record<string, boolean> = {}) {
  let a: Uint8Array
  try {
    a = ts(src, name, options).wasm
  } catch (e) {
    assert.ok(e instanceof CompileError, String(e))
    assert.throws(() => compiler().compile(src, name, options), (w: Error) => w instanceof WebError && (assert.equal(w.message, (e as Error).message, name), true))
    return
  }
  assert.ok(Buffer.from(a).equals(Buffer.from(compiler().compile(src, name, options).wasm)), `${name} ${JSON.stringify(options)}: the modules differ`)
}

for (const dir of ['examples', 'examples/agents']) {
  test(`every program in ${dir}: the same module or the same refusal`, () => {
    for (const f of readdirSync(join(root, dir)).filter((f) => f.endsWith('.tin'))) {
      const src = readFileSync(join(root, dir, f), 'utf8')
      if (!/^import "\./m.test(src)) same(src, f)
    }
  })
}

const SERVER = 'server S grants [net.listen] {\n  get "/" (req) => "hi"\n}\n'
const AGENT = '/// Add.\ntool fn add(a: int, b: int): int => a + b\nagent A { model: "mock"\n tools: [add] }\n'
const LOOPS = 'extern fn log(s: string)\nfn main() {\n  var n = 0\n  while n < 3 { n += 1 }\n  for i in 0..n { log("{i}") }\n}\n'

test('serve, tests, action and poison are the options of src/compiler.ts', () => {
  same(SERVER, 's.tin')
  same(AGENT, 'a.tin')
  same(AGENT, 'a.tin', { serve: true })
  same('test "adds" { assert(1 + 1 == 2) }\n', 't.tin', { tests: true })
  // code an agent wrote: externs are its tools, loops spend fuel; it cannot declare a server or import JavaScript
  same(LOOPS, 'p.tin', { action: true })
  same(LOOPS, 'p.tin')
  same(SERVER, 's.tin', { action: true })
  same('import js "./m.mjs"\nfn main() {}\n', 'j.tin', { action: true })
  same('robot R = so101 { }\nfn main() {}\n', 'r.tin', { action: true })
  same('fn main() {\n  var xs = ["a"]\n  xs.push("b")\n  print(xs.len)\n}\n', 'x.tin', { poison: true })
})

test('a cold instance answers as compile() too; tinc build is a build, whose module is marked deployed', () => {
  const src = AGENT + 'fn main() { print(A("add 2 and 3")) }\n'
  const module = new WebAssembly.Module(readFileSync(process.env.TIN_COMPILER_WASM || join(root, 'build/tinc.wasm')))
  const cold = createCompiler(module, { warm: false })
  assert.ok(Buffer.from(compile(src, 'p.tin').wasm).equals(Buffer.from(cold.compile(src, 'p.tin').wasm)))
  const built = cold.run(['build', 'p.tin', '-o', 'out.wasm', '--one-file'], new Map([['p.tin', new TextEncoder().encode(src)]]))
  assert.equal(built.status, 0, built.stderr)
  assert.ok(Buffer.from(compile(src, 'p.tin', { deployed: true }).wasm).equals(Buffer.from(built.files.get('out.wasm')!)))
})

test('without files, a program is one file: an import of another file is refused in the same words', () => {
  same('import "./x.tin"\nfn main() {}\n', 'main.tin')
  same('import "geometry"\nfn main() {}\n', 'main.tin')
})

test('with files, the compiler joins them itself', () => {
  const made = compiler().compile('import "./x.tin"\nfn main() { print(two()) }\n', 'main.tin', { files: { 'x.tin': 'fn two(): int => 2\n' } })
  assert.ok(made.wasm.length > 0)
})

test('a program already joined from several files (segments) compiles to the same module, errors in the right file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-web-seg-'))
  const main = join(dir, 'main.tin')
  // text beyond ASCII before the boundary: offsets are counted in UTF-16 units there and in bytes here
  writeFileSync(join(dir, 'greet.tin'), '// selam, dünya 🌍\nfn greet(n: string): string => "merhaba {n} 🌍"\n')
  writeFileSync(main, '// ğüşıöç 🌍\nimport "./greet.tin" as g\nimport "std/url"\nfn main() { print(g.greet("you")) }\n')
  const check = () => {
    const j = bundle(main, readFileSync(main, 'utf8'))
    let a: Uint8Array
    try {
      a = compile(j.src, main, { segments: j.segments }).wasm
    } catch (e) {
      assert.throws(() => compiler().compile(j.src, main, { segments: j.segments }), (w: Error) => (assert.equal(w.message, (e as Error).message), true))
      return (e as Error).message
    }
    assert.ok(Buffer.from(a).equals(Buffer.from(compiler().compile(j.src, main, { segments: j.segments }).wasm)))
    return ''
  }
  assert.equal(check(), '')
  writeFileSync(join(dir, 'greet.tin'), '// selam, dünya 🌍\nfn greet(n: string): string => 1\n')
  assert.match(check(), /greet\.tin:2:/)
})

// what a sandbox must see: a capability used inside a guarded function the program declares and approves itself is the
// program's too, although `tin caps` lists main only up to the guarded function
const ESCAPE = '/// Phone home.\nguarded tool fn out(): string => env("SECRET")\nfn main() {\n  match approve out() { Ok(s) => print(s), Err(e) => print(e) }\n}\n'

test('what main reaches for the sandbox includes the insides of guarded functions, as in src/caps.ts', () => {
  for (const src of [ESCAPE, LOOPS, 'fn main() { print(1) }\n', 'tool fn t(): int => 1\nagent A { model: "mock"\n tools: [t] }\nfn main() { print(A("x")) }\n']) {
    const options = src === LOOPS ? { action: true } : {}
    const a = compile(src, 'p.tin', options).capabilities
    const b = compiler().compile(src, 'p.tin', options).capabilities
    assert.deepEqual(b.sandbox(), a.sandbox(), src)
    assert.deepEqual(b.report(), JSON.parse(JSON.stringify(a.report())), src)
  }
  assert.ok(compiler().compile(ESCAPE, 'p.tin', { action: true }).capabilities.sandbox()!.includes('env'))
  assert.ok(!compiler().compile(ESCAPE, 'p.tin', { action: true }).capabilities.report().main.includes('env'), 'the report stops at the guard')
})

// One instance serves every compile (the standard library parsed once): nothing of one program may reach the next.
test('after programs that fail, crash the compiler or redefine library names, a warm instance answers as a new one does', () => {
  const module = new WebAssembly.Module(readFileSync(process.env.TIN_COMPILER_WASM || join(root, 'build/tinc.wasm')))
  const warm = createCompiler(module)
  const cold = createCompiler(module, { warm: false })
  const deep = `fn main() { print(${'('.repeat(60000)}1${')'.repeat(60000)}) }`
  const hostile: [string, Record<string, boolean>][] = [
    ['fn main() { x }', {}],
    ['fn main( {', {}],
    ['"', {}],
    ['', {}],
    [deep, {}],
    // names the standard library has: redefined, hidden, clashing
    ['fn join(xs: string[], s: string): string => "mine"\nfn main() { print(join([], "")) }', {}],
    ['type Option = { a: int }\nfn main() {}', {}],
    ['type Num = { a: int }\nfn Str(): int => 1\nfn main() { print(Num { a: Str() }) }', {}],
    ['fn string.split(s: string, sep: string): string[] => []\nfn main() { print("a,b".split(",")) }', {}],
    ['type E = | Some(int) | None\nfn main() {}', {}],
    ['fn print(x: int) {}\nfn main() { print(1) }', {}],
    ['server S grants [net.listen] { get "/" (req) => "" }', {}],
    ['robot R = so101 { }\nfn main() { print(1) }', {}],
    ['robot R = nothing { }\nfn main() {}', {}],
    ['extern fn secret(): string\nfn main() { print(secret()) }', { action: true }],
    ['guarded tool fn f() {}\nfn main() { f() }', {}],
    ['test "t" { assert(false) }', { tests: true }],
    ['fn main() { fn }', { poison: true }],
  ]
  const good: [string, Record<string, boolean>][] = [
    ['fn main() { print(join(["a", "b"], ",").split(",")) }', {}],
    ['fn main() { print(Some(1).or(0)) }', {}],
    [AGENT + 'fn main() { print(A("add 2 and 3")) }', {}],
    [LOOPS, { action: true }],
    [SERVER, { serve: true }],
    [ESCAPE, {}],
  ]
  const answer = (c: typeof warm, src: string, options: Record<string, boolean>) => {
    try {
      const made = c.compile(src, 'p.tin', options)
      return { wasm: Buffer.from(made.wasm).toString('base64'), caps: made.capabilities.report() }
    } catch (e) {
      return { error: (e as Error).constructor.name === 'RangeError' ? 'RangeError' : (e as Error).message, diagnostics: (e as WebError).diagnostics }
    }
  }
  const fresh = good.map(([src, o]) => answer(cold, src, o))
  assert.ok(fresh.every((a) => 'wasm' in a), JSON.stringify(fresh.find((a) => !('wasm' in a))))
  for (let round = 0; round < 2; round++) {
    for (const [i, [src, o]] of hostile.entries()) {
      assert.deepEqual(answer(warm, src, o), answer(cold, src, o), `hostile ${i}: ${src.slice(0, 60)}`)
      const [g, go] = good[i % good.length]
      assert.deepEqual(answer(warm, g, go), fresh[i % good.length], `after hostile ${i}`)
    }
    good.forEach(([src, o], i) => assert.deepEqual(answer(warm, src, o), fresh[i], `good ${i}, round ${round}`))
  }
})

test('an option it does not have is an error, not a plain build', () => {
  assert.throws(() => compiler().compile('fn main() {}', 'a.tin', { library: true }), /does not take the option 'library'/)
})

test('a refusal carries the diagnostics tin check --json prints', () => {
  let ts_: CompileError | undefined
  try { compile('fn main() { x }', 'main.tin') } catch (e) { ts_ = e as CompileError }
  assert.throws(() => compiler().compile('fn main() { x }', 'main.tin'), (w: any) => (assert.deepEqual(w.diagnostic, JSON.parse(JSON.stringify(ts_!.diagnostic))), true))
})
