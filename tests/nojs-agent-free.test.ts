// Agents are values the program counts, like closures (agent_retain / agent_drop): an agent made with fresh() or an
// `agent { ... }` literal is freed when the last value holding it goes away, on every host. Before that, a WASI/native
// program stopped at 1,024 agents ("too many agents") and tin run kept every one it ever made.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-agent-free-'))
const time = process.platform === 'darwin' ? ['/usr/bin/time', '-l'] : ['/usr/bin/time', '-v']
const wasmtime = spawnSync('wasmtime', ['--version']).status === 0
const skipNative = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !existsSync(time[0]) ? 'no /usr/bin/time' : false

const HEAD = `agent A {
  model: "mock"
  system: "be brief"
}

type Holder = { name: string, who: Agent }

fn make(i: int): Agent => agent { model: "mock", system: "local {i}" }
fn pick(xs: Agent[], i: int): Agent => xs[i]
fn askIt(a: Agent, q: string): int => a.ask(q).len
`

/** Every way an agent value is made, held, copied, passed and let go. */
const SHAPES = HEAD + `
fn main() {
  let n = parseInt(args()[0]).or(100)
  var total = 0
  for i in 0..n {
    let b = A.fresh()
    total += b.ask("hi {i}").len
  }
  for i in 0..n { total += A.fresh().ask("t {i}").len }
  for i in 0..n { total += make(i).ask("lit").len }
  for i in 0..n {
    let h = Holder { name: "h{i}", who: A.fresh() }
    total += askIt(h.who, "s")
    let f = () => h.who.ask("c").len
    total += f()
    var c = h.who
    c = make(i)
    total += c.ask("r").len + c.turns()
    A.fresh().reset()
    total += askIt(A.fresh(), "arg")
    let w = A.fresh()
    let t = spawn w.ask("task {i}")
    total += (await t).len + w.ask("after").len + w.turns()
    let u = spawn A.fresh().ask("z")
    total += (await u).len
  }
  // more alive at once than the old limit of 1,024
  var many: Agent[] = []
  for i in 0..1500 { many.push(A.fresh()) }
  for i in 0..1500 { total += pick(many, i).ask("m").len }
  many = []
  print("{total} {A.turns()}")
}
`

function file(name: string, src: string): string {
  const f = join(dir, name + '.tin')
  writeFileSync(f, src)
  return f
}
function run(cmd: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', env: { ...process.env, ...env } })
  return { status: r.status, out: r.stdout, err: r.stderr }
}

test('agent values: the same output on tin run (dead handles checked), WASI and native', () => {
  const f = file('shapes', SHAPES)
  const want = run(tin, ['run', f, '40'], { TIN_POISON: '1' })
  assert.equal(want.status, 0, want.err)
  assert.match(want.out, /^\d+ 0\n$/)
  if (wasmtime) {
    const w = join(dir, 'shapes.wasm')
    assert.equal(run(tin, ['build', f, '--target', 'wasi', '-o', w]).status, 0)
    const got = run('wasmtime', ['run', w, '40'])
    assert.deepEqual([got.status, got.out, got.err], [0, want.out, ''])
  }
  if (!skipNative) {
    const exe = join(dir, 'shapes')
    assert.equal(run(tin, ['build', f, '--native', '-o', exe]).status, 0)
    const got = run(exe, ['40'])
    assert.deepEqual([got.status, got.out, got.err], [0, want.out, ''])
  }
})

/** Peak RSS of one run, in bytes. */
function rss(exe: string, n: number): number {
  const r = spawnSync(time[0], [...time.slice(1), exe, String(n)], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const m = process.platform === 'darwin' ? /(\d+)\s+maximum resident set size/.exec(r.stderr) : /Maximum resident set size \(kbytes\): (\d+)/.exec(r.stderr)
  return Number(m![1]) * (process.platform === 'darwin' ? 1 : 1024)
}

for (const [name, body] of [
  ['a fresh() copy per question', 'let b = A.fresh()\n    total += b.ask("hi {i}").len'],
  ['A.fresh().ask(q)', 'total += A.fresh().ask("t {i}").len'],
  ['an agent literal per call', 'total += make(i).ask("lit").len'],
  ['kept in a record, captured, reassigned, passed', 'let h = Holder { name: "h{i}", who: A.fresh() }\n    let f = () => h.who.ask("c").len\n    var c = h.who\n    c = make(i)\n    total += f() + askIt(c, "r") + askIt(A.fresh(), "arg")'],
] as const) {
  test(`native, ${name}: 4,000 and 32,000 agents use the same memory`, { skip: skipNative }, () => {
    const f = file('flat-' + name.replace(/\W+/g, '-'), HEAD + `
fn main() {
  let n = parseInt(args()[0]).or(100)
  var total = 0
  for i in 0..n {
    ${body}
  }
  print("{total}")
}
`)
    const exe = f.replace(/\.tin$/, '')
    const b = run(tin, ['build', f, '--native', '-o', exe])
    assert.equal(b.status, 0, b.err)
    const small = rss(exe, 4000), big = rss(exe, 32000)
    // before: 1,024 agents and the program stopped; a leak of one 48-byte slot per agent would be +1.3 MB here
    assert.ok(big - small < 256 << 10, `${small} -> ${big} bytes`)
  })
}

test('more than 256 declarations: each one is a single agent on every host', () => {
  const decls = Array.from({ length: 300 }, (_, i) => `agent A${i} { model: "mock" }`).join('\n')
  const f = file('many', `${decls}
fn main() {
  print(A299.ask("a"))
  print(A299.ask("b"))
  print("{A299.turns()} {A0.turns()} {A150("q").len} {A150.turns()}")
}
`)
  const want = run(tin, ['run', f])
  assert.equal(want.status, 0, want.err)
  assert.match(want.out, /\n2 0 7 1\n$/)
  if (wasmtime) {
    const w = join(dir, 'many.wasm')
    assert.equal(run(tin, ['build', f, '--target', 'wasi', '-o', w]).status, 0)
    assert.deepEqual(run('wasmtime', ['run', w]), want)
  }
  if (!skipNative) {
    const exe = join(dir, 'many')
    assert.equal(run(tin, ['build', f, '--native', '-o', exe]).status, 0)
    assert.deepEqual(run(exe, []), want)
  }
})

test('WASI: 100,000 fresh() agents run in 4 MiB of memory (they are freed)', { skip: !wasmtime && 'wasmtime is not installed' }, () => {
  const f = file('wasi-flat', HEAD + `
fn main() {
  var t = 0
  for i in 0..parseInt(args()[0]).or(1) {
    let b = A.fresh()
    t += b.ask("hi {i}").len
  }
  print("{t}")
}
`)
  const w = join(dir, 'wasi-flat.wasm')
  assert.equal(run(tin, ['build', f, '--target', 'wasi', '-o', w]).status, 0)
  const r = run('wasmtime', ['run', '-W', 'max-memory-size=4194304', w, '100000'])
  assert.deepEqual([r.status, r.out], [0, '1388890\n'], r.err)
})
