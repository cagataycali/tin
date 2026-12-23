// tin build --native: Tin → WASI module → C (wasm2c) → cc. Skipped when wasm2c is not installed;
// CI installs wabt so it runs there.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-native-test-'))
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

function native(file: string, name = 'prog'): string {
  const out = join(dir, name)
  const r = spawnSync(tin, ['build', file, '--native', '-o', out], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /native executable, \d+ bytes/)
  return out
}
const run = (cmd: string, args: string[], opts: { input?: string; env?: Record<string, string> } = {}) =>
  spawnSync(cmd, args, { encoding: 'utf8', input: opts.input ?? '', env: { ...process.env, ...opts.env } })

test('native executables print exactly what tin run prints', { skip }, () => {
  for (const ex of ['01-hello', '05-errors', '07-tree', '10-mandelbrot', '12-words', '17-numbers', '20-timestamps', '24-patterns']) {
    const f = join(root, 'examples', ex + '.tin')
    const exe = native(f, ex)
    const a = run(tin, ['run', f]), b = run(exe, [])
    assert.equal(b.stdout, a.stdout, ex)
    assert.equal(b.status, a.status, ex)
  }
})

test('main written as an expression with a value (fn main() => A.talk(...)) builds and runs: the value is dropped, as tin run drops it', { skip }, () => {
  const f = join(dir, 'main-value.tin')
  writeFileSync(f, 'fn first(): int {\n  print("ran")\n  7\n}\n\nfn main() =>\n  first()\n')
  const a = run(tin, ['run', f]), b = run(native(f, 'main-value'), [])
  assert.equal(b.stdout, 'ran\n', b.stderr)
  assert.equal(b.stdout, a.stdout)
  assert.equal(b.status, 0)
  const w = run(tin, ['build', f, '--target', 'wasi', '-o', join(dir, 'main-value.wasm')])
  assert.equal(w.status, 0, w.stderr)
})

test('stdin and env reach a native program', { skip }, () => {
  const f = join(root, 'examples/wasi/stats.tin')
  const r = run(native(f, 'stats'), [], { input: '3.5\n4\nabc\n10.25\n', env: { UNIT: 'kg' } })
  assert.equal(r.status, 0, `status ${r.status} signal ${r.signal} stderr ${r.stderr} error ${r.error}`)
  assert.equal(r.stdout, "skipping 'abc': not a number\n3 values, mean 5.92kg, min 3.5kg, max 10.25kg\n")
})

test('panics and traps: same words and exit code as tin run', { skip }, () => {
  const cases: [string, string][] = [
    ['fn main() {\n  let xs = [1]\n  print(xs[3])\n}\n', '\npanic: index 3 is out of bounds for an array of length 1 at line 3:9\n'],
    ['fn main() {\n  let z = 0\n  print(10 / z)\n}\n', '\npanic: division by zero at line 3:9\n'],
    ['fn f(n: int): int { return f(n + 1) + 1 }\nfn main() { print(f(0)) }\n', '\nruntime error: stack overflow (infinite recursion?)\n'],
  ]
  cases.forEach(([src, err], i) => {
    const f = join(dir, `t${i}.tin`)
    writeFileSync(f, src)
    const js = run(tin, ['run', f])
    const r = run(native(f, `t${i}`), [])
    // a panic and a trap have tin run's backtrace too (the shadow stack, critic B6; a trap through the shim's
    // trap_backtrace). A stack overflow's: tin run counts the frames its engine kept, natively a recursion is one frame
    if (!err.includes('stack overflow')) assert.equal(r.stderr, js.stderr)
    else assert.equal(r.stderr, `${err}  in f\n  in main\n`)
    assert.equal(js.stderr.replace(/^  (in .*|\.\.\.)\n/gm, ''), err)
    assert.equal(r.status, 1)
  })
})

// Both reach the program as the same signal (Linux on arm64 even gives both the same code); abi.c on_fault tells them
// apart by the address. No Tin program should reach past its memory, so the compiler this test uses puts such an access
// into the C. On macOS wasm2c's runtime has one trap for the two.
test('an access past the end of memory is not called a stack overflow', { skip: skip || (process.platform === 'darwin' ? 'one trap for both on macOS' : false) }, () => {
  const cc = join(dir, 'cc-past-the-end')
  writeFileSync(cc, `#!/bin/sh
for a; do
  case $a in
    */tin.c) sed 's/^void w2c_tin_0x5Fstart(w2c_tin\\* instance) {$/& ((volatile u8*)instance->w2c_memory.data)[0xf0000000u] = 1;/' "$a" > "$a.new" && mv "$a.new" "$a" ;;
  esac
done
exec cc "$@"
`, { mode: 0o755 })
  const f = join(dir, 'past.tin'), out = join(dir, 'past')
  writeFileSync(f, 'fn main() { print("hi") }\n')
  const b = run(tin, ['build', f, '--native', '-o', out], { env: { CC: cc } })
  assert.equal(b.status, 0, b.stderr)
  const r = run(out, [])
  assert.equal(r.stderr, '\nruntime error: memory access out of bounds\n')
  assert.equal(r.status, 1)
})

test('a panic past frameless helpers (pure math, sqrt) has tin run\'s backtrace, word for word', { skip }, () => {
  // half, sq and root can never panic, so they push no shadow-stack frame (codegen.ts btId pruning); pick and deep can
  const src = 'fn half(x: float): float => x / 2.0\nfn sq(x: float): float => x * x\nfn root(x: float): float => sqrt(x)\nfn pick(xs: int[], i: int): int => xs[i]\nfn deep(n: int, xs: int[]): int => if n == 0 { pick(xs, int(root(sq(half(10.0))))) } else { deep(n - 1, xs) }\nfn main() {\n  print("{root(sq(half(3.0)))}")\n  print("{deep(3, [1, 2])}")\n}\n'
  const f = join(dir, 'bt-prune.tin')
  writeFileSync(f, src)
  const js = run(tin, ['run', f])
  const r = run(native(f, 'bt-prune'), [])
  assert.equal(r.stdout, js.stdout)
  assert.equal(r.stderr, js.stderr)
  assert.match(r.stderr, /panic: index 5 is out of bounds[^\n]*\n  in pick\n  in deep \(4 calls\)\n  in main\n/)
  assert.equal(r.status, 1)
})

test('lazy self-recursion frames: native backtraces are byte-identical to the eager shadow stack\'s', { skip }, () => {
  // self-recursive fns run a twin that writes shadow-stack frames only right before something can panic (codegen.ts
  // recTwin). tests/fixtures/lazyframes/*.expected = stdout + stderr + exit of the pre-change (eager) native build.
  // p6 is fib-shaped tree recursion, p7 is 2000 deep (past the backtrace cap). stdout and exit also equal tin run's
  // (tin run's own backtrace cap is smaller, so its deep backtraces are a different, older format).
  const fx = join(root, 'tests/fixtures/lazyframes')
  for (const p of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']) {
    const f = join(fx, `${p}.tin`)
    const r = run(native(f, `lazy-${p}`), [])
    assert.equal(`${r.stdout}${r.stderr}exit ${r.status}\n`, readFileSync(join(fx, `${p}.expected`), 'utf8'), p)
    const js = run(tin, ['run', f])
    assert.equal(r.stdout, js.stdout, p)
    assert.equal(r.status, js.status, p)
  }
})

test('--native runs a mock agent like tin run, and refuses what agents cannot do natively yet with a pointer to tin run', { skip }, () => {
  const f = join(root, 'examples/agents/01-tools.tin')
  const ok = spawnSync(tin, ['build', f, '--native', '-o', join(dir, 'a')], { encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(spawnSync(join(dir, 'a'), [], { encoding: 'utf8' }).stdout, spawnSync(tin, ['run', f], { encoding: 'utf8' }).stdout)
  // a voice agent on bedrock-sonic: tin run's alone (voice on mock and openai-realtime: is in tests/voice-native.test.ts)
  writeFileSync(join(dir, 'sonic.tin'), 'voice agent V { model: "bedrock-sonic:amazon.nova-sonic-v1:0" }\nfn main() {\n  let s = V.open()\n  s.stop()\n}\n')
  const r = spawnSync(tin, ['build', join(dir, 'sonic.tin'), '--native', '-o', join(dir, 'b')], { encoding: 'utf8' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /--native: voice agent V talks to bedrock-sonic, which streams both ways over HTTP\/2 with SigV4 signing: only tin run has it; use `tin run`/)
})

test('without wasm2c the error says how to install it', () => {
  const f = join(root, 'examples/01-hello.tin')
  const r = spawnSync(tin, ['build', f, '--native', '-o', join(dir, 'h')], { encoding: 'utf8', env: { ...process.env, TIN_WASM2C: join(dir, 'no-such-wasm2c') } })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /wasm2c/)
  assert.match(r.stderr, /brew install wabt|TIN_WASM2C/)
  execFileSync(tin, ['version'])
})

test('args() and exit(code) in a native executable', { skip }, () => {
  const f = join(dir, 'args.tin')
  writeFileSync(f, 'fn main() {\n  let a = args()\n  print("{a.len} {a}")\n  if a.len > 1 { exit(7) }\n}\n')
  const exe = native(f, 'args')
  const r = run(exe, ['x', 'y z'])
  assert.equal(r.stdout, '2 ["x", "y z"]\n')
  assert.equal(r.status, 7)
  assert.equal(run(exe, []).stdout, '0 []\n')
})

// --cross: a static Linux executable from this machine (zig cc + musl). Only built here: nothing in CI runs
// Linux ELF from a Mac, so this checks the format and that no interpreter or shared library is asked for.
test('--cross linux-arm64 builds one static ELF executable', { skip }, (t) => {
  const zig = process.env.TIN_ZIG || ['zig'].find((z) => spawnSync(z, ['version'], { stdio: 'ignore' }).status === 0) || (spawnSync('python3', ['-m', 'ziglang', 'version'], { stdio: 'ignore' }).status === 0 ? 'py' : '')
  if (!zig) return t.skip('zig is not installed (zig, TIN_ZIG, or pip install ziglang)')
  const exe = join(dir, 'hello-linux')
  const r = spawnSync(tin, ['build', join(root, 'examples/01-hello.tin'), '--native', '--cross', 'linux-arm64', '-o', exe], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const head = readFileSync(exe).subarray(0, 64)
  assert.deepEqual([...head.subarray(0, 4)], [0x7f, 0x45, 0x4c, 0x46]) // ELF
  assert.equal(head[4], 2) // 64-bit
  assert.equal(head.readUInt16LE(18), 183) // EM_AARCH64
  // no PT_INTERP (a dynamic loader) among the program headers: static
  const phoff = Number(head.readBigUInt64LE(32)), phentsize = head.readUInt16LE(54), phnum = head.readUInt16LE(56)
  const all = readFileSync(exe)
  for (let i = 0; i < phnum; i++) assert.notEqual(all.readUInt32LE(phoff + i * phentsize), 3, 'PT_INTERP: dynamically linked')
})

test('approve natively: a pipe on stdin approves nothing, as tin run', { skip }, () => {
  const f = join(dir, 'g.tin')
  writeFileSync(f, 'guarded tool fn wipe(path: string): string => "wiped {path}"\nfn main() { match approve wipe("/tmp/x") { Ok(r) => print(r), Err(e) => print("denied: {e}") } }\n')
  const js = spawnSync(tin, ['run', f], { encoding: 'utf8', input: 'y\n' })
  const r = spawnSync(native(f, 'g'), [], { encoding: 'utf8', input: 'y\n' })
  assert.equal(js.stdout, 'denied: denied: wipe\n')
  assert.equal(r.stdout, js.stdout)
})

test('a big module (an agent) is compiled in parts, all at once; a small program is one cc call, as before', { skip }, () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-native-parts-'))
  const log = join(d, 'cc.log')
  const real = execFileSync('sh', ['-c', 'command -v cc'], { encoding: 'utf8' }).trim()
  // one record per call (a define may hold a newline: main's grants)
  writeFileSync(join(d, 'cc'), `#!/bin/sh\nprintf '%s\\n--\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 })
  const calls = (name: string, src: string) => {
    writeFileSync(join(d, `${name}.tin`), src)
    writeFileSync(log, '')
    const b = spawnSync(tin, ['build', join(d, `${name}.tin`), '--native', '-o', join(d, name)], { encoding: 'utf8', env: { ...process.env, CC: join(d, 'cc') } })
    assert.equal(b.status, 0, b.stderr)
    return readFileSync(log, 'utf8').split('\n--\n').filter((c) => c.trim())
  }
  assert.equal(calls('small', 'fn main() { print("hi") }\n').length, 1)
  // a real provider compiles its client in (the run below never asks it)
  const big = calls('big', '/// Says hi.\nagent Hi { model: "openai:gpt-5-mini" }\nfn main() grants [model, env] { if args().len > 9 { print(Hi("hello")) } else { print("built") } }\n')
  // the program's parts and the host's files each compiled alone (-c), then one link
  assert.ok(big.filter((c) => / -c /.test(c)).length > 8, big.join('\n'))
  assert.equal(big.filter((c) => !/ -c /.test(c)).length, 1)
  assert.equal(execFileSync(join(d, 'big'), { encoding: 'utf8' }), 'built\n')
})
