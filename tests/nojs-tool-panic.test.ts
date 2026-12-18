// A panic inside a tool fn is that tool's error, sent back to the model, on every host: tin run catches it in JavaScript
// (runtime.ts runTool), WASI and native catch it as a wasm exception around the tool call (IR catch/throw, the agent
// loop's __catch in src/wasi-agents.ts). The program goes on; a panic anywhere else still ends it, with the same text.
// Before that, a WASI/native program ended at the first tool panic.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-tool-panic-'))
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
const skipNative = !nativeAvailable() && 'wasm2c (wabt) is not installed'

/** Tools that panic (a bounds check, panic() after a sleep, after awaiting a task they spawned) and one that does not;
 *  each asked three times, then main itself panics. */
const TOOLS = `/// Indexes too far.
tool fn boom(n: int): string {
  let xs = [1, 2, 3]
  "v{xs[n + 7]}"
}

/// Panics after waiting.
tool fn slow(n: int): string {
  sleep(2ms)
  panic("slow failed after {n}")
}

fn work(k: int): int => k * 2

/// Spawns, awaits, then panics.
tool fn spawner(n: int): string {
  let t = spawn work(n + 21)
  let v = await t
  panic("spawner got {v}")
}

/// Fine.
tool fn fine(n: int): string => "fine {n}"

agent A {
  model: "mock"
  tools: [boom]
  on toolResult(name, out, ok) => print("result {name}: {out} ok={ok}")
}
agent B {
  model: "mock"
  tools: [slow]
  on toolResult(name, out, ok) => print("result {name}: {out} ok={ok}")
}
agent C {
  model: "mock"
  tools: [spawner]
  on toolResult(name, out, ok) => print("result {name}: {out} ok={ok}")
}
agent D {
  model: "mock"
  tools: [fine]
  on toolResult(name, out, ok) => print("result {name}: {out} ok={ok}")
}

fn main() {
  for i in 0..3 {
    print(A("go {i}"))
    print(B("go {i}"))
    print(C("go {i}"))
    print(D("go {i}"))
  }
  let xs = [1]
  print("then main fails")
  print(xs[args().len + 5])
}
`

/** A task the tool spawned panics: that is not the tool's own panic, so the program ends, on tin run too. */
const CHILD = `fn bad(k: int): int {
  if k > 0 { panic("child {k}") }
  k
}

/// Spawns a task that panics.
tool fn spawner(n: int): string {
  let t = spawn bad(n + 1)
  "got {await t}"
}

agent C {
  model: "mock"
  tools: [spawner]
  on toolResult(name, out, ok) => print("result {name}: {out} ok={ok}")
}

fn main() {
  print(C("go"))
  print("alive")
}
`

function run(cmd: string, args: string[]) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' })
  return { status: r.status, out: r.stdout, err: r.stderr }
}

function hosts(name: string, src: string) {
  const f = join(dir, name + '.tin')
  writeFileSync(f, src)
  const want = run(tin, ['run', f])
  const got: Record<string, ReturnType<typeof run>> = {}
  if (wasmtime) {
    const w = join(dir, name + '.wasm')
    const b = run(tin, ['build', f, '--target', 'wasi', '-o', w])
    assert.equal(b.status, 0, b.err)
    got.wasi = run(wasmtime, ['run', w])
  }
  if (!skipNative) {
    const exe = join(dir, name)
    const b = run(tin, ['build', f, '--native', '-o', exe])
    assert.equal(b.status, 0, b.err)
    got.native = run(exe, [])
  }
  return { want, got }
}

test('a panic in a tool is its error for the model on tin run, WASI and native; a panic in main still ends the program', () => {
  const { want, got } = hosts('tools', TOOLS)
  assert.equal(want.status, 1)
  assert.match(want.out, /^result boom: Error: index 7 is out of bounds for an array of length 3 ok=false\n/)
  assert.match(want.out, /result slow: Error: slow failed after 2 ok=false\n/)
  assert.match(want.out, /result spawner: Error: spawner got 46 ok=false\n/)
  assert.match(want.out, /then main fails\n$/)
  assert.equal(want.err, '\npanic: index 5 is out of bounds for an array of length 1 at line 55:9\n  in main\n')
  for (const [host, r] of Object.entries(got)) assert.deepEqual(r, want, host)
})

test('a panic in a task the tool spawned ends the program on every host, as on tin run', () => {
  const { want, got } = hosts('child', CHILD)
  assert.equal(want.status, 1)
  assert.match(want.err, /panic: child 1\n  in bad\n  in a task spawned in spawner/)
  for (const [host, r] of Object.entries(got)) assert.deepEqual(r, want, host)
})

const SERVER = `/// Breaks.
tool fn boom(n: int): string {
  let xs = [1]
  "v{xs[n + 3]}"
}

agent A {
  model: "mock"
  tools: [boom]
}

server App grants [net.listen, model] {
  get "/ask" () => A.fresh().ask("go")
  get "/crash" () => {
    let xs = [1]
    "x{xs[4]}"
  }
  get "/plain" () => "plain"
}
`
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function answers(cmd: string, args: string[], port: number): Promise<string[]> {
  const p = spawn(cmd, args, { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    for (let i = 0; i < 200; i++) {
      if (await fetch(`http://127.0.0.1:${port}/plain`).then((r) => r.text().then(() => true), () => false)) break
      await wait(50)
    }
    const out: string[] = []
    for (const path of ['/ask', '/crash', '/ask']) {
      const r = await fetch(`http://127.0.0.1:${port}${path}`)
      out.push(`${path} ${r.status} ${await r.text()}`)
    }
    return out
  } finally {
    p.kill()
  }
}

test('an agent behind a route: a panic in its tool is its error on WASI and native servers, as on tin serve', { skip: skipNative }, async () => {
  const f = join(dir, 'app.tin')
  writeFileSync(f, SERVER)
  const want = await answers(tin, ['serve', f, '--port', '7851'], 7851)
  assert.match(want[0], /^\/ask 200 mock: error: Error: index 3 is out of bounds for an array of length 1$/)
  assert.match(want[1], /^\/crash 500 /)
  const exe = join(dir, 'app')
  const b = run(tin, ['build', f, '--native', '-o', exe])
  assert.equal(b.status, 0, b.err)
  assert.deepEqual(await answers(exe, ['--port', '7852'], 7852), want)
  if (wasmtime) {
    const wasm = join(dir, 'app.wasm')
    const w = run(tin, ['build', f, '--target', 'wasi', '-o', wasm])
    assert.equal(w.status, 0, w.err)
    assert.deepEqual(await answers(wasmtime, ['serve', '-S', 'cli', '--addr', '127.0.0.1:7853', wasm], 7853), want)
  }
})

/** A spawned agent whose tool panics after it waited; six at once, staggered so the order is the same on every host. */
const SPAWNED = `/// Fails after a sleep.
tool fn bad(n: int): string {
  sleep(1ms)
  panic("bad {n}")
}
agent S { model: "mock", tools: [bad] }
fn main() {
  let t = spawn S.ask("x")
  print("spawned")
  print(await t)
  print("done")
}
`
const STAGGERED = `/// Waits, then fails for odd n.
tool fn slowp(n: int): string {
  sleep((1 + 15 * n) * 1ms)
  if n % 2 == 1 { panic("odd {n}") }
  "even {n}"
}

agent S {
  model: "mock"
  tools: [slowp]
  on toolResult(name, out, ok) => print("result {name}: {out} ok={ok}")
}

fn main() {
  var ts: Task<string>[] = []
  for i in 0..6 { ts.push(spawn S.fresh().ask("n {i}")) }
  for t in ts { print(await t) }
  print("done")
}
`

test('a spawned agent whose tool panics after it waited: the tool error, and the program goes on (tin run too)', () => {
  const one = hosts('spawned', SPAWNED)
  assert.deepEqual(one.want, { status: 0, out: 'spawned\nmock: error: Error: bad 0\ndone\n', err: '' })
  for (const [host, r] of Object.entries(one.got)) assert.deepEqual(r, one.want, host)
  const six = hosts('staggered', STAGGERED)
  assert.equal(six.want.status, 0, six.want.err)
  assert.equal(six.want.out.split('\n').filter(Boolean).length, 13, six.want.out)
  // the six tasks run at once: when one task's tool result prints next to another's answer depends on load,
  // so compare what is fixed: the same lines; the answers, awaited in order, in order with
  // \`done\` last; and each task's tool result before its own answer
  const answers = (out: string) => out.split('\n').filter((l) => l && !l.startsWith('result '))
  const resultBeforeAnswer = (out: string) => {
    const ls = out.split('\n')
    const at = (n: number, result: boolean) => ls.findIndex((l) => l.startsWith('result ') === result && l.includes(`${n % 2 ? 'odd' : 'even'} ${n}`))
    return [0, 1, 2, 3, 4, 5].map((n) => at(n, true) >= 0 && at(n, true) < at(n, false))
  }
  assert.deepEqual(resultBeforeAnswer(six.want.out), [true, true, true, true, true, true], six.want.out)
  assert.equal(answers(six.want.out).at(-1), 'done')
  for (const [host, r] of Object.entries(six.got)) {
    assert.deepEqual({ status: r.status, err: r.err }, { status: six.want.status, err: six.want.err }, host)
    assert.deepEqual(r.out.split('\n').sort(), six.want.out.split('\n').sort(), host)
    assert.deepEqual(answers(r.out), answers(six.want.out), host)
    assert.deepEqual(resultBeforeAnswer(r.out), [true, true, true, true, true, true], `${host}: ${r.out}`)
  }
})

/** Integer / and % by zero, and MIN / -1, inside tools: wasm traps, which a catch cannot see, so the module checks first. */
const DIVISION = `/// Divides.
tool fn ratio(n: int): string {
  let z = n - n
  "r{10 / z}"
}
/// Remainder.
tool fn rem(n: int): string {
  let z = n * 0
  "m{10 % z}"
}
/// Overflow.
tool fn over(n: int): string {
  let m = -2147483647 - 1 + n
  "o{m / (n - 1)}"
}
/// Wide.
tool fn wide(n: int): string {
  let z: i64 = i64(n) - i64(n)
  "w{i64(10) / z}"
}
/// Fine.
tool fn fine(n: int): string => "f{100 / (n + 3)} {100 % 7}"
agent A {
  model: "mock"
  tools: [ratio]
  on toolResult(name, out, ok) => print("result {name}: {out} ok={ok}")
}
agent B {
  model: "mock"
  tools: [rem]
  on toolResult(name, out, ok) => print("result {name}: {out} ok={ok}")
}
agent C {
  model: "mock"
  tools: [over]
  on toolResult(name, out, ok) => print("result {name}: {out} ok={ok}")
}
agent D {
  model: "mock"
  tools: [wide]
  on toolResult(name, out, ok) => print("result {name}: {out} ok={ok}")
}
agent E {
  model: "mock"
  tools: [fine]
  on toolResult(name, out, ok) => print("result {name}: {out} ok={ok}")
}
fn main() {
  print(A("go"))
  print(B("go"))
  print(C("go"))
  print(D("go"))
  print(E("go"))
  let z = args().len
  print("main {10 / z}")
}
`

test('a division by zero or an overflowing division in a tool is its error on every host', () => {
  const { want, got } = hosts('division', DIVISION)
  assert.equal(want.status, 1)
  for (const line of ['result ratio: Error: division by zero ok=false', 'result rem: Error: division by zero ok=false', 'result over: Error: integer overflow in division ok=false', 'result wide: Error: division by zero ok=false', 'result fine: f33 2 ok=true']) assert.ok(want.out.includes(line + '\n'), line)
  // the division in main is not in a tool: it ends the program, as before (each host in its own words)
  for (const [host, r] of Object.entries(got)) assert.deepEqual([r.out, r.status === 0], [want.out, false], host)
})

test('/ and % stay inline, in a module that catches and in one that does not: only a divisor of 0 or -1 calls the guard', async () => {
  // b22fff2 called __tin_i32_rem_s on every / and %: a 50M-iteration loop in main went 0.30 s -> 0.61 s on wasmtime
  const { check } = await import('../src/compiler.ts')
  const src = `/// Divides.
tool fn dv(a: int, b: int): int => a / b
agent A {
  model: "mock"
  tools: [dv]
}
fn g(x: int): int => x + 1
fn main() {
  var a = 7
  let w: i64 = i64(9)
  print(a / 2)
  print(a % g(a))
  print(g(a) / a)
  print(w / i64(g(2)))
  print(w % w)
}
`
  for (const catchPanics of [true, false]) {
  const p = check(src, 'main.tin', { catchPanics }) as unknown as { funcs: { name: string; body: unknown }[] }
  const main = p.funcs.find((f) => f.name === 'main')!
  // the prelude's guards: a panic that says where (src/checker.ts divGuard)
  const guards = new Set<unknown>(p.funcs.filter((f) => /^__(div|rem)(64)?_at$/.test(f.name)))
  let inline = 0, bare = 0
  const walk = (n: any, inElse = false): void => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) return n.forEach((x) => walk(x))
    if (n.k === 'if' && n.c?.k === 'bin' && /le_u$/.test(n.c.op) && n.a?.k === 'call' && n.b?.k === 'bin' && /(div|rem)_s$/.test(n.b.op)) {
      inline++
      walk(n.c.l); return
    }
    if (n.k === 'bin' && /(div|rem)_s$/.test(n.op) && !(n.r?.k === 'int' && n.r.v !== 0 && n.r.v !== -1)) bare++
    if (n.k === 'call' && guards.has(n.fn)) bare++
    for (const [k, v] of Object.entries(n)) if (k !== 'fn' && k !== 't' && v && typeof v === 'object') walk(v)
  }
  walk(main.body)
  assert.equal(guards.size > 0, true, 'the guard fns exist')
  assert.deepEqual({ inline, bare }, { inline: 4, bare: 0 }, `catchPanics ${catchPanics}`)
  }
  const { want, got } = hosts('divinline', src)
  assert.equal(want.out, '3\n7\n1\n3\n0\n')
  for (const [host, r] of Object.entries(got)) assert.deepEqual([r.out, r.status], [want.out, want.status], host)
})
