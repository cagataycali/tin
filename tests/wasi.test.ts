// tin build --target wasi: one .wasm that runs under any WASI runtime, no JavaScript host.
//
// Every test runs the linked module under node:wasi (always available). When wasmtime is
// installed (PATH or ~/.wasmtime/bin) the same modules also run under wasmtime.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WASI } from 'node:wasi'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { formatDuration, formatFloat } from '../src/runtime.ts'
import { linkWasi, parseModule, shimBytes, shimDataEnd, unsupportedOnWasi, WasiLinkError } from '../src/wasi.ts'
import { runTin } from './helpers.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-wasi-'))

function buildWasi(src: string, file = join(dir, 'main.tin')): Uint8Array {
  const joined = bundle(file, src)
  const opts = { segments: joined.segments, dataStart: shimDataEnd() }
  let wasm = compile(joined.src, file, opts).wasm
  // as the CLI does: a program that spawns gets the resumable lowering
  if (parseModule(wasm).imports.some((i) => i.name === 'spawn')) wasm = compile(joined.src, file, { ...opts, resumable: true }).wasm
  return linkWasi(wasm)
}

/** Run a WASI module under node:wasi; returns stdout, stderr and the exit code. */
function runNodeWasi(wasm: Uint8Array, opts: { stdin?: string; env?: Record<string, string> } = {}) {
  const files = ['in', 'out', 'err'].map((n) => join(dir, `${n}-${Math.random().toString(36).slice(2)}`))
  writeFileSync(files[0], opts.stdin ?? '')
  const fds = [openSync(files[0], 'r'), openSync(files[1], 'w'), openSync(files[2], 'w')]
  const wasi = new WASI({ version: 'preview1', args: ['main'], env: opts.env ?? {}, stdin: fds[0], stdout: fds[1], stderr: fds[2], returnOnExit: true })
  let code: number
  try {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm), wasi.getImportObject() as WebAssembly.Imports)
    code = wasi.start(instance) ?? 0
  } catch (e) {
    code = -1 // a trap
  } finally {
    fds.forEach((fd) => closeSync(fd))
  }
  return { out: readFileSync(files[1], 'utf8'), err: readFileSync(files[2], 'utf8'), code }
}

const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)

const PURE = readdirSync(join(root, 'examples'))
  .filter((f) => f.endsWith('.tin'))
  .map((f) => join(root, 'examples', f))
  .filter((f) => {
    const src = readFileSync(f, 'utf8')
    if (!/fn main\(/.test(src)) return false
    const joined = bundle(f, src)
    return unsupportedOnWasi(compile(joined.src, f, { segments: joined.segments }).wasm).length === 0
  })

test('every example without agents (tasks included) prints the same under WASI preview 1 (node:wasi) as under tin run', async () => {
  assert.ok(PURE.length >= 20, `only ${PURE.length} examples are WASI-able`)
  for (const f of PURE) {
    const src = readFileSync(f, 'utf8')
    const js = await runTin(src)
    const w = runNodeWasi(buildWasi(src, f))
    assert.equal(w.out, js.out, f)
    assert.equal(w.code, js.error ? 1 : 0, f)
  }
})

test('the linked module is one module importing only WASI', () => {
  const wasm = buildWasi('fn main() { print("hi {1.5}") }')
  const m = parseModule(wasm)
  assert.ok(m.imports.every((i) => i.module === 'wasi_snapshot_preview1'), JSON.stringify(m.imports))
  assert.deepEqual(m.exports.map((e) => e.name).sort(), ['_start', 'memory'])
  assert.ok(WebAssembly.validate(wasm))
})

test('panic: same message on stderr and exit code 1 as tin run', () => {
  const w = runNodeWasi(buildWasi('fn main() {\n  print("before")\n  let xs = [1, 2]\n  print(xs[7])\n}'))
  assert.equal(w.out, 'before\n')
  assert.equal(w.err, '\npanic: index 7 is out of bounds for an array of length 2 at line 4:9\n')
  assert.equal(w.code, 1)
  const o = runNodeWasi(buildWasi('fn main() {\n  var x = 2147483647\n  x = x + 1\n}'))
  assert.equal(o.err, '\npanic: integer overflow at line 3:7\n')
})

test('input() reads stdin a line at a time, env() reads the environment', () => {
  const src = 'fn main() {\n  let a = input("a? ")\n  let b = input("b? ")\n  let c = input("c? ")\n  print("{a}|{b}|{c}|{env("TIN_X")}|{env("TIN_UNSET")}")\n}'
  const w = runNodeWasi(buildWasi(src), { stdin: 'one\r\ntwo\n', env: { TIN_X: 'yes' } })
  assert.equal(w.out, 'a? b? c? one|two||yes|\n')
})

test('now() and sleep() use the WASI clocks', () => {
  const w = runNodeWasi(buildWasi('fn main() {\n  let t = now()\n  sleep(20ms)\n  print(now() - t >= 20ms)\n  print(now() - t < 5s)\n}'))
  assert.equal(w.out, 'true\ntrue\n')
})

test('agents and fetch are refused with a pointer to tin run (tasks are not: they run on the shim)', () => {
  assert.ok(buildWasi('fn work() { print(1) }\nfn main() {\n  let t = spawn work()\n  await t\n}').length > 0)
  const f = join(root, 'examples/agents/13-voice.tin')
  const r = spawnSync(tin, ['build', f, '--target', 'wasi', '-o', join(dir, 'x.wasm')], { encoding: 'utf8' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /--target wasi: voice agent Concierge needs audio devices and a realtime model session over a WebSocket, which a WASI module does not have \(a native build does: tin build --native\); use `tin run`/)
  const bad = spawnSync(tin, ['build', f, '--target', 'arm'], { encoding: 'utf8' })
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /unknown target 'arm' \(targets: js, wasi, server, cloudflare/)
})

// The shim formats numbers itself (no JavaScript), so check it against the JS host directly.
test('the shim formats and parses numbers exactly like the JS host', () => {
  let heap = 1 << 20
  const ex: any = new WebAssembly.Instance(new WebAssembly.Module(shimBytes()), {
    wasi_snapshot_preview1: new Proxy({}, { get: () => () => 0 }),
    tin: { alloc: (n: number) => ((heap += (n + 7) & ~7), heap - ((n + 7) & ~7)), main: () => {}, __as_cell: () => 0, __invoke0: () => {}, __invoke3: () => {}, __tin_agent_init: () => 0, __tin_agent_ask: () => 0, __tin_agent_reset: () => 0, __tin_agent_opts: () => 0, __tin_agent_reply: () => 0, __tin_agent_with: () => 0, __tin_otel: () => 0, __tin_bt: () => 0, __tin_catch_cell: () => 0, __free: () => {}, __raw_conv_drop: () => 0, __raw_conv_abandon: () => 0, __raw_sys_copy: () => 0, __raw_sys_drop: () => 0 },
  }).exports
  ex.memory.grow(64)
  const view = () => new DataView(ex.memory.buffer)
  const read = (p: number) => new TextDecoder().decode(new Uint8Array(ex.memory.buffer, p + 4, view().getInt32(p, true)))
  const put = (s: string) => {
    const b = new TextEncoder().encode(s)
    const p = (heap += (b.length + 11) & ~7) - ((b.length + 11) & ~7)
    view().setInt32(p, b.length, true)
    new Uint8Array(ex.memory.buffer, p + 4).set(b)
    return p
  }
  const values = [0, -0, 1, -1, 0.1, 0.5, 2.5, -2.5, 1e21, 1e-7, 123e-20, 5e-324, 1.7976931348623157e308, 1e15, 999999999999999.9, 1.005, 8.345,
    1307848647184.6562, 1530997516965618.2, NaN, Infinity, -Infinity]
  const bits = new Float64Array(1), words = new Uint32Array(bits.buffer)
  let seed = 12345
  const rand = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32)
  for (let i = 0; i < 20000; i++) {
    words[0] = rand() * 2 ** 32
    words[1] = rand() * 2 ** 32
    if (Number.isFinite(bits[0])) values.push(bits[0])
    values.push(Math.round((rand() - 0.5) * 10 ** (rand() * 12)) / 10 ** Math.floor(rand() * 8))
  }
  for (const v of values) {
    heap = 1 << 20
    assert.equal(read(ex.tin_float_to_str(v)), formatFloat(v), `float ${v}`)
    const d = Math.floor(rand() * 21)
    assert.equal(read(ex.tin_float_fixed(v, d)), v.toFixed(d), `fixed ${v} ${d}`)
    assert.equal(read(ex.tin_duration_to_str(v)), formatDuration(v), `duration ${v}`)
    const got = ex.tin_parse_float(put(String(v)))
    assert.equal(String(ex.tin_parse_ok() ? got : NaN), String(v), `parse ${v}`)
  }
  for (const s of [' 12 ', '0x1F', '-0x1F', '0b101', '0o17', '.5', '5.', '-.5', '.', 'e5', '1e', '1e+5', 'Infinity', '-Infinity', 'inf', 'nan', 'NaN', '1_0', '\u00a0 3\u2028', '+5', '--5', '0x', '1.2.3', '']) {
    heap = 1 << 20
    const got = ex.tin_parse_float(put(s))
    const t = s.trim()
    assert.equal(String(ex.tin_parse_ok() ? got : NaN), String(t === '' ? NaN : Number(t)), `parse ${JSON.stringify(s)}`)
  }
  for (const [x, y] of [[1, Infinity], [-1, -Infinity], [1, NaN], [NaN, 0], [2, 0.5], [0, -1], [-0, -3], [10, 308]]) assert.equal(ex.tin_pow(x, y), Math.pow(x, y), `pow(${x}, ${y})`)
})

test('the committed shim is the one wasi-shim/ builds (exports every host it claims)', () => {
  const names = parseModule(shimBytes()).exports.map((e) => e.name)
  for (const h of ['print', 'write', 'panic', 'float_to_str', 'float_fixed', 'parse_float', 'parse_ok', 'sin', 'cos', 'tan', 'exp', 'ln', 'pow', 'random', 'now', 'sleep', 'duration_to_str', 'env', 'input', 'args', 'exit'])
    assert.ok(names.includes('tin_' + h), h)
})

test('wasmtime runs the build with no JS host', { skip: wasmtime ? false : 'wasmtime is not installed' }, () => {
  const out = join(dir, 'hello.wasm')
  execFileSync(tin, ['build', join(root, 'examples/01-hello.tin'), '--target', 'wasi', '-o', out])
  assert.equal(execFileSync(wasmtime!, ['run', out], { encoding: 'utf8' }), execFileSync(tin, ['run', join(root, 'examples/01-hello.tin')], { encoding: 'utf8' }))
  for (const f of PURE.slice(0, 8)) {
    const w = join(dir, 'x.wasm')
    writeFileSync(w, buildWasi(readFileSync(f, 'utf8'), f))
    const r = spawnSync(wasmtime!, ['run', w], { encoding: 'utf8' })
    assert.equal(r.stdout, execFileSync(tin, ['run', f], { encoding: 'utf8' }), f)
  }
  const io = join(dir, 'io.wasm')
  writeFileSync(io, buildWasi('fn main() {\n  let n = input("? ")\n  print("{n} {env("TIN_X")}")\n  panic("bye")\n}'))
  const r = spawnSync(wasmtime!, ['run', '--env', 'TIN_X=1', io], { encoding: 'utf8', input: 'ok\n' })
  assert.equal(r.stdout, '? ok 1\n')
  assert.equal(r.stderr, '\npanic: bye\n')
  assert.equal(r.status, 1)
  assert.ok(existsSync(out))
})

test('examples/wasi/stats.tin: stdin, env and float formatting agree with tin run', async () => {
  const f = join(root, 'examples/wasi/stats.tin')
  const stdin = '3.5\n4\nabc\n10.25\n'
  const w = runNodeWasi(buildWasi(readFileSync(f, 'utf8'), f), { stdin, env: { UNIT: 'kg' } })
  const js = execFileSync(tin, ['run', f], { encoding: 'utf8', input: stdin, env: { ...process.env, UNIT: 'kg' } })
  assert.equal(w.out, js)
  assert.equal(w.out, "skipping 'abc': not a number\n3 values, mean 5.92kg, min 3.5kg, max 10.25kg\n")
})

test("Tin's data starts above the shim's statics, not just its data segments", () => {
  // regression: the shim's zero-initialised statics (stdin buffer, env table) have no data segment,
  // and Tin's heap used to start on top of them; a large environment then broke input()
  const shim = parseModule(shimBytes())
  const at = (expr: Uint8Array) => {
    let v = 0, shift = 0, i = 1 // after i32.const
    for (;;) { const b = expr[i++]; v |= (b & 0x7f) << shift; shift += 7; if (!(b & 0x80)) return v }
  }
  const segEnd = Math.max(...shim.data.map((d) => at(d.offset!) + d.bytes.length))
  assert.ok(shimDataEnd() > segEnd, `${shimDataEnd()} <= ${segEnd}`)
  const env: Record<string, string> = { UNIT: 'kg' }
  for (let i = 0; i < 300; i++) env['TIN_FILLER_' + i] = 'x'.repeat(i)
  const f = join(root, 'examples/wasi/stats.tin')
  const w = runNodeWasi(buildWasi(readFileSync(f, 'utf8'), f), { stdin: '1\n2\n', env })
  assert.equal(w.out, '2 values, mean 1.50kg, min 1.0kg, max 2.0kg\n')
})

test('args() and exit(code) under WASI: arguments after the program, the exit status passes through', () => {
  const src = 'fn main() {\n  let a = args()\n  print("{a.len} {a}")\n  if a.len > 1 { exit(7) }\n}\n'
  const wasm = buildWasi(src)
  const files = ['in', 'out', 'err'].map((n) => join(dir, `args-${n}`))
  writeFileSync(files[0], '')
  const fds = [openSync(files[0], 'r'), openSync(files[1], 'w'), openSync(files[2], 'w')]
  const wasi = new WASI({ version: 'preview1', args: ['prog.wasm', 'x', 'y z'], env: {}, stdin: fds[0], stdout: fds[1], stderr: fds[2], returnOnExit: true })
  const code = wasi.start(new WebAssembly.Instance(new WebAssembly.Module(wasm), wasi.getImportObject() as WebAssembly.Imports))
  fds.forEach((fd) => closeSync(fd))
  assert.equal(readFileSync(files[1], 'utf8'), '2 ["x", "y z"]\n')
  assert.equal(code, 7)
  assert.equal(runNodeWasi(wasm).out, '0 []\n')
})

test('every host function is answered by the WASI shim or refused with a reason (catches a new host without a shim)', async () => {
  const { HOST } = await import('../src/host.ts')
  const { NOT_ON_WASI } = await import('../src/wasi.ts')
  const names = parseModule(shimBytes()).exports.map((e) => e.name)
  // an inline host (the grants bits, src/grants.ts) is a global of the module itself, never imported
  const missing = Object.keys(HOST).filter((h) => !HOST[h].inline && !names.includes('tin_' + h) && !NOT_ON_WASI[h])
  assert.deepEqual(missing, [], 'add these to wasi-shim/src/lib.rs (then npm run build:wasi-shim) or to NOT_ON_WASI in src/wasi.ts')
})
