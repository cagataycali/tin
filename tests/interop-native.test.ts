// import py and import js in native executables (src/wasi-interop.ts): every example and learn program that imports
// Python or JavaScript, and each kind of failure, built with tin build --native and run next to tin run with the
// same stdout, stderr and exit status. Then what only a native program shows: no node or Python on the PATH, the
// bridges' own output kept out of the protocol, a bridge stopped with the program, tasks that go on while a call
// waits, a native server whose workers keep their bridges, and the compile-time rules (taint, capabilities, grants)
// a native build applies exactly as tin build does. Skipped without wasm2c (wabt) or python3.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { findPython } from '../src/py.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-interop-native-'))
const skip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !findPython(dir) ? 'python3 is not installed' : false
// a PATH with python3 and without node, and one with neither
const noNode = '/usr/bin:/bin'
const empty = mkdtempSync(join(tmpdir(), 'tin-empty-bin-'))

writeFileSync(join(dir, 'helpers.py'), `import os, time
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
def noisy() -> int:
    os.write(1, b"written to fd 1\\n")
    os.system("echo from a program python started")
    print("printed")
    return 7
def mem() -> int:
    raise MemoryError("no more")
def pid() -> int:
    return os.getpid()
def who() -> str:
    return f"{os.getppid()}:{os.getpid()}"  # the worker that started this Python, and Python
def nap(s: float) -> str:
    time.sleep(s)
    return f"slept {s}"
NOT_A_FUNCTION = 3
`)
writeFileSync(join(dir, 'm.mjs'), `export function risky(n) { if (n < 0) throw new Error("negative"); return n * 2 }
export const thrower = () => { throw new TypeError("kaput") }
export const strthrow = () => { throw "plain string" }
export const loud = () => { console.log("js console.log"); process.stdout.write("partial "); console.error("js console.error"); return 1 }
export async function later(s) { await new Promise((r) => setTimeout(r, 20)); return s + "!" }
export async function asyncThrow() { await new Promise((r) => setTimeout(r, 5)); throw new Error("async no") }
export const half = (n) => "not a number"
export const twice = (n) => n * 2n
export const nums = (xs) => xs.map((x) => x * 2)
export const deep = () => { const f = (n) => f(n + 1); return f(0) }
export const buf = () => new TextEncoder().encode("bytes!")
export const undef = () => undefined
export const rec = () => ({ name: "a", tags: ["x", "y"], n: 3 })
export async function wait(ms, tag) { await new Promise((r) => setTimeout(r, ms)); return tag }
`)
writeFileSync(join(dir, 'a.mjs'), 'export const f = (n) => n + 1\nexport const onlyA = () => "a"\n')
writeFileSync(join(dir, 'b.mjs'), 'export const f = (n) => n + 100\n')
// an installed package: node_modules next to the program
mkdirSync(join(dir, 'node_modules/tiny-pkg'), { recursive: true })
writeFileSync(join(dir, 'node_modules/tiny-pkg/package.json'), '{"name": "tiny-pkg", "version": "1.0.0", "main": "index.js"}\n')
writeFileSync(join(dir, 'node_modules/tiny-pkg/index.js'), 'exports.shout = (s) => s.toUpperCase() + "!"\n')

const CASES: Record<string, string> = {
  'values.tin': `import py "helpers" {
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
`,
  'missing-module.tin': 'import py "nosuchmodule_xyz" {\n  extern fn f(): int\n}\nfn main() { print("main ran") }\n',
  'missing-fn.tin': 'import py "helpers" {\n  extern fn nope(): int\n}\nfn main() { print("main ran") }\n',
  'not-a-fn.tin': 'import py "helpers" {\n  extern fn NOT_A_FUNCTION(): int\n}\nfn main() { print("main ran") }\n',
  'param-name.tin': 'import py "helpers" {\n  extern fn shout(text: string): string\n}\nfn main() { print("main ran") }\n',
  'param-missing.tin': 'import py "helpers" {\n  extern fn mid(a: Point): Point\n}\ntype Point = { x: float, y: float }\nfn main() { print("main ran") }\n',
  'param-count.tin': 'import py "math" {\n  extern fn sqrt(a: float, b: float): float\n}\nfn main() { print("main ran") }\n',
  'py-err.tin': 'import py "helpers" {\n  extern fn boom(n: int): Result<int, string>\n  extern fn mem(): Result<int, string>\n}\nfn main() {\n  match boom(3) {\n    Ok(v) => print(v),\n    Err(e) => print("err: {e}"),\n  }\n  print(mem())\n}\n',
  'py-stop.tin': 'import py "helpers" {\n  extern fn boom(n: int): int\n}\nfn main() {\n  print("before")\n  print(boom(3))\n}\n',
  'py-wrong.tin': 'import py "helpers" {\n  extern fn wrong(): int\n}\nfn main() {\n  print(wrong())\n}\n',
  'py-noisy.tin': 'import py "helpers" {\n  extern fn noisy(): int\n}\nfn main() {\n  print(noisy())\n  print(noisy())\n}\n',
  'js-values.tin': `import js "./m.mjs"
extern fn strthrow(): Result<int, string>
extern fn loud(): int
extern fn later(s: string): string
extern fn risky(n: int): Result<int, string>
extern fn asyncThrow(): Result<int, string>
extern fn twice(n: i64): i64
extern fn nums(xs: int[]): int[]
extern fn buf(): string
extern fn rec(): Rec
extern fn undef(): Option<int>
type Rec = { name: string, tags: string[], n: int }
fn main() {
  print(strthrow())
  print(loud())
  print(later("tin"))
  print(risky(4))
  print(risky(0 - 1))
  print(asyncThrow())
  let b: i64 = 4611686018427387903
  print(twice(b))
  print(nums([1, 2, 3]))
  print(buf())
  let r = rec()
  print("{r.name} {r.tags} {r.n}")
  print(undef())
}
`,
  'js-async-stop.tin': 'import js "./m.mjs"\nextern fn asyncThrow(): int\nfn main() {\n  print("before")\n  print(asyncThrow())\n}\n',
  'js-wrong.tin': 'import js "./m.mjs"\nextern fn half(n: int): int\nfn main() { print(half(4)) }\n',
  'js-deep.tin': 'import js "./m.mjs"\nextern fn deep(): int\nfn main() { print(deep()) }\n',
  'js-missing-fn.tin': 'import js "./m.mjs"\nextern fn nope(): int\nfn main() { print(nope()) }\n',
  'js-missing-pkg.tin': 'import js "@nosuch-zz/pkg/sub" {\n  extern fn f(): int\n}\nfn main() { print("main ran") }\n',
  'js-missing-file.tin': 'import js "./nofile.mjs"\nextern fn f(): int\nfn main() { print("main ran") }\n',
  'js-ambiguous.tin': 'import js "./a.mjs"\nimport js "./b.mjs"\nextern fn f(n: int): int\nfn main() {\n  print("started")\n  print(f(1))\n}\n',
  'js-bound.tin': 'import js "./a.mjs"\nimport js "./b.mjs" {\n  extern fn f(n: int): int\n}\nextern fn onlyA(): string\nfn main() { print(f(1)); print(onlyA()) }\n',
  'js-not-exported.tin': 'import js "./b.mjs" { extern fn onlyA(): string }\nfn main() { print("started") }\n',
  'js-package.tin': 'import js "tiny-pkg" {\n  extern fn shout(s: string): string\n}\nimport js "node:path" {\n  extern fn basename(path: string): string\n}\nfn main() {\n  print(shout("tin"))\n  print(basename("/robots/arm/pose.tin"))\n}\n',
  'both.tin': 'import js "node:os" {\n  extern fn platform(): string\n}\nimport py "statistics" {\n  extern fn median(data: float[]): float\n}\nfn main() {\n  print(platform().len > 0)\n  print(median([3.0, 1.0, 2.0]))\n}\n',
  'tasks.tin': `import py "helpers" {
  extern fn nap(s: float): string
  extern fn big(n: int): int
}
import js "./m.mjs" {
  extern fn wait(ms: int, tag: string): string
}
fn main() {
  let t0 = now()
  // within stops the task that waits for Python: the call runs to its end in Python, its answer is skipped
  print(within(spawn nap(1.5), 150ms))
  print("stopped in time: {now() - t0 < 1000ms}")
  print(big(1))
  print("the next call waited for the bridge: {now() - t0 >= 1400ms}")
  // two calls at once in node: async, so they overlap
  let t1 = now()
  let a = spawn wait(300, "a")
  let b = spawn wait(300, "b")
  print(await a + await b)
  print("overlapped: {now() - t1 < 550ms}")
  // a task goes on while Python sleeps
  let s = spawn nap(0.3)
  var ticks = 0
  while !s.done() {
    sleep(50ms)
    ticks += 1
  }
  print(await s)
  print("ran meanwhile: {ticks >= 3}")
}
`,
  'tool.tin': 'import py "helpers" {\n  extern fn boom(n: int): int\n  extern fn big(n: int): int\n}\n/// Boom it.\nguarded tool fn b(n: int): int => boom(n)\n/// Double it.\nguarded tool fn d(n: int): int => big(n)\nagent A { model: "mock", tools: [b, d] }\nfn main() {\n  print(A("use b 3"))\n  print(A("use d 4"))\n}\n',
}

/** Build every program natively, a few at a time; then run each next to tin run. */
async function buildAll(files: string[]): Promise<Map<string, string>> {
  const exes = new Map<string, string>()
  const queue = [...files]
  const one = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const exe = join(dir, 'bin-' + basename(f).replace(/\.tin$/, '') + '-' + exes.size)
      const r = await new Promise<{ status: number | null; err: string }>((resolve) => {
        const p = spawn(tin, ['build', f!, '--native', '-o', exe], { stdio: ['ignore', 'ignore', 'pipe'] })
        let err = ''
        p.stderr.on('data', (d) => (err += d))
        p.on('close', (status) => resolve({ status, err }))
      })
      assert.equal(r.status, 0, `${f}: ${r.err}`)
      exes.set(f!, exe)
    }
  }
  await Promise.all([one(), one(), one(), one()])
  return exes
}

const run = (cmd: string, args: string[], cwd: string, env: Record<string, string | undefined> = {}) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', input: '', env: { ...process.env, ...env }, timeout: 120000 })
  return { out: r.stdout, err: r.stderr, status: r.status }
}

let exes: Map<string, string>
const built = async () => (exes ??= await buildAll([...Object.keys(CASES).map((f) => join(dir, f)), ...EXAMPLES, ...LIBS]))
const learn = join(root, 'examples/learn/25-js-interop')
const EXAMPLES = [join(root, 'examples/interop/main.tin'), join(root, 'examples/py/stats.tin'), ...['data', 'hello-js', 'node', 'throws', 'wrong-type.panics', 'missing.panics', 'task-1.solution', 'task-2.solution'].map((n) => join(learn, n + '.tin'))]
// examples/interop/libraries without its node_modules / .venv: both say how to install them
const libs = mkdtempSync(join(tmpdir(), 'tin-libs-native-'))
for (const f of ['package.json', 'requirements.txt', 'npm.tin', 'pypi.tin']) cpSync(join(root, 'examples/interop/libraries', f), join(libs, f))
const LIBS = [join(libs, 'npm.tin'), join(libs, 'pypi.tin')]
for (const [name, src] of Object.entries(CASES)) writeFileSync(join(dir, name), src)

test('native import py / import js: the examples, the learn chapter and every case print what tin run prints', { skip }, async () => {
  const all = await built()
  for (const [file, exe] of all) {
    const name = basename(file)
    // `// run: --yes` and the guarded tools of tool.tin: approved by TIN_APPROVE natively
    const yes = name === 'tool.tin' || /^\/\/ run: --yes/.test(readFileSync(file, 'utf8'))
    const env = { PYTHON: '' }
    const node = run(tin, ['run', file, ...(yes ? ['--yes'] : [])], dirname(file), env)
    const native = run(exe, [], dirname(file), { ...env, ...(yes ? { TIN_APPROVE: 'all' } : {}) })
    if (name === 'tool.tin') {
      // where agents catch panics, a failing call is a panic (a tool's error for the model, as under tin run)
      assert.equal(native.out, node.out, name)
      assert.equal(native.out, 'mock: error: Error: ValueError: bad 3\nmock: 9\n', name)
      continue
    }
    assert.equal(native.out, node.out, `${name}: stdout`)
    assert.equal(native.err, node.err, `${name}: stderr`)
    assert.equal(native.status, node.status, `${name}: status`)
  }
  // what the comparison covered, by the texts of tests/py.test.ts and tests/interop.test.ts
  const said = (f: string) => run(all.get(join(dir, f))!, [], dir, { PYTHON: '' })
  assert.match(said('missing-module.tin').err, /^tin: import py "nosuchmodule_xyz": ModuleNotFoundError: No module named 'nosuchmodule_xyz'\n {2}\S+ does not have it; install it there: {2}\S+ -m pip install nosuchmodule_xyz/)
  assert.equal(said('missing-fn.tin').err, "tin: import py \"helpers\": module 'helpers' has no 'nope'\n")
  assert.match(said('param-name.tin').err, /'helpers.shout' has no parameter 'text' \(it takes: s, times\)/)
  assert.match(said('param-count.tin').err, /'math.sqrt' takes 1 argument by position; the extern fn declares 2/)
  assert.equal(said('py-stop.tin').err, '\nruntime error: ValueError: bad 3\n')
  assert.equal(said('py-err.tin').out, 'err: ValueError: bad 3\nErr("MemoryError: no more")\n')
  assert.equal(said('py-wrong.tin').err, '\nruntime error: wrong: expected an integer, got "nope"\n')
  assert.equal(said('js-wrong.tin').err, '\nruntime error: half: expected an integer, got "not a number"\n')
  assert.equal(said('js-deep.tin').err, '\nruntime error: stack overflow (infinite recursion?)\n')
  assert.equal(said('js-missing-fn.tin').err, "tin: no imported module exports a function 'nope' (imports: ./m.mjs)\n")
  assert.match(said('js-missing-pkg.tin').err, /import js "@nosuch-zz\/pkg\/sub": the npm package @nosuch-zz\/pkg is not installed .*npm install @nosuch-zz\/pkg\n/)
  assert.match(said('js-ambiguous.tin').err, /'f' is exported by "\.\/a\.mjs" and "\.\/b\.mjs"; say which one answers it:\n {2}import js "\.\/a\.mjs" \{\n {4}extern fn f\(n: int\): int\n {2}\}/)
  for (const f of ['missing-module.tin', 'param-missing.tin', 'js-ambiguous.tin', 'js-not-exported.tin', 'js-missing-file.tin']) assert.equal(said(f).out, '', `${f}: checked before main`)
})

test('native import js: a synchronous throw stops the program with tin run\'s words, without its JavaScript backtrace', { skip }, async () => {
  writeFileSync(join(dir, 'js-throw.tin'), 'import js "./m.mjs"\nextern fn thrower(): int\nfn main() {\n  print("x")\n  print(thrower())\n}\n')
  const [exe] = (await buildAll([join(dir, 'js-throw.tin')])).values()
  const node = run(tin, ['run', 'js-throw.tin'], dir)
  const native = run(exe, [], dir)
  assert.equal(node.err, '\nruntime error: kaput\n  in thrower\n  in main\n')
  assert.equal(native.err, '\nruntime error: kaput\n')
  assert.equal(native.out, node.out)
  assert.equal(native.status, 1)
})

test('native import py / js: without node or python3 on the PATH the extern check says what is needed', { skip }, async () => {
  const all = await built()
  const both = all.get(join(dir, 'both.tin'))!
  const js = run(both, [], dir, { PATH: noNode })
  assert.equal(js.out, '')
  assert.equal(js.status, 1)
  assert.equal(js.err, 'tin: import js "node:os": node is not on the PATH: a native program calls JavaScript through a node process, so it needs Node.js (install it from https://nodejs.org)\n')
  const py = run(all.get(join(dir, 'values.tin'))!, [], dir, { PATH: empty, PYTHON: '' })
  assert.equal(py.err, 'tin: import py "helpers": Python was not found (install python3, or set PYTHON to the interpreter)\n')
  assert.equal(py.status, 1)
  // a Python program needs no node
  assert.equal(run(all.get(join(dir, 'values.tin'))!, [], dir, { PATH: noNode }).status, 0)
})

test('native import py / js: what the bridges write themselves never reaches the protocol', { skip }, async () => {
  const all = await built()
  const py = run(all.get(join(dir, 'py-noisy.tin'))!, [], dir)
  assert.equal(py.out, '7\n7\n')
  assert.equal(py.err, 'written to fd 1\nfrom a program python started\nprinted\n'.repeat(2))
  const js = run(all.get(join(dir, 'js-values.tin'))!, [], dir)
  // console.log is the program's output, as when JavaScript shares tin run's process
  assert.match(js.out, /^Err\("plain string"\)\njs console\.log\npartial 1\n/)
  assert.equal(js.err, 'js console.error\n')
})

test('native import py: a bridge goes when the program does, a panic, a stop by a runtime error and Ctrl-C included', { skip }, async () => {
  writeFileSync(join(dir, 'ends.tin'), `import py "helpers" {
  extern fn pid(): int
  extern fn nap(s: float): string
  extern fn boom(n: int): int
}
fn main() {
  print(pid())
  let how = if args().len > 0 { args()[0] } else { "" }
  if how == "panic" {
    let t = spawn nap(30.0)
    sleep(100ms)
    panic("with a call still out")
  }
  if how == "error" { print(boom(1)) }
  if how == "wait" { print(nap(30.0)) }
  print("done")
}
`)
  const [exe] = (await buildAll([join(dir, 'ends.tin')])).values()
  for (const how of ['', 'panic', 'error']) {
    const r = run(exe, how ? [how] : [], dir)
    const pid = Number(r.out.split('\n')[0])
    assert.ok(pid > 0, r.err)
    assert.equal(r.status, how ? 1 : 0, how)
    if (how === 'panic') assert.match(r.err, /panic: with a call still out/)
    let alive = true
    for (let i = 0; i < 50 && alive; i++) {
      try {
        process.kill(pid, 0)
        await new Promise((res) => setTimeout(res, 20))
      } catch {
        alive = false
      }
    }
    assert.equal(alive, false, `the bridge ${pid} outlived the program (${how || 'normal end'})`)
  }
  // Ctrl-C on a terminal (script(1) gives it one): the whole foreground group, Python quietly with the program
  const onPty = process.platform === 'darwin' ? 'script -q /dev/null "$EXE" wait' : 'script -qec "$EXE wait" /dev/null'
  const r = spawnSync('sh', ['-c', `(sleep 1; printf '\\003'; sleep 2) | ${onPty}`], { cwd: dir, encoding: 'utf8', timeout: 60000, env: { ...process.env, EXE: exe } })
  const pid = Number(r.stdout.split(/\r?\n/)[0])
  assert.ok(pid > 0, r.stdout)
  assert.doesNotMatch(r.stdout, /KeyboardInterrupt|Traceback|slept/)
  let gone = false
  for (let i = 0; i < 50 && !gone; i++) {
    try {
      process.kill(pid, 0)
      await new Promise((res) => setTimeout(res, 20))
    } catch {
      gone = true
    }
  }
  assert.ok(gone, `the bridge ${pid} outlived Ctrl-C`)
})

const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port
    s.close(() => resolve(p))
  })
})

test('native server with import py and import js: each worker keeps its bridges; a failed call is the request\'s 500', { skip }, async () => {
  writeFileSync(join(dir, 'srv.tin'), `import py "helpers" {
  extern fn who(): string
  extern fn boom(n: int): int
}
import py "statistics" {
  extern fn median(data: float[]): float
}
import js "./m.mjs" {
  extern fn later(s: string): string
  extern fn risky(n: int): Result<int, string>
}
server Api grants [net.listen, py, js] {
  get "/who" (req) => who()
  get "/median" (req) => "{median([3.0, 1.0, 2.0, 10.0])}"
  get "/later" (req) => later("tin")
  get "/risky" (req) => match risky(0 - 1) {
    Ok(n) => "{n}",
    Err(e) => "err: {e}",
  }
  get "/boom" (req) => "{boom(2)}"
}
`)
  const [exe] = (await buildAll([join(dir, 'srv.tin')])).values()
  const port = await freePort()
  const p = spawn(exe, ['--port', String(port)], { cwd: dir, env: { ...process.env, TIN_SERVE_PROCS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
  // one connection per request (no keep-alive), so the one base worker answers each
  const get = (path: string) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, agent: false, headers: { connection: 'close' } }, (res) => {
      let text = ''
      res.on('data', (d) => (text += d))
      res.on('end', () => resolve({ status: res.statusCode!, text }))
    }).on('error', reject).end()
  })
  try {
    await new Promise<void>((resolve, reject) => {
      let log = ''
      p.stderr.on('data', (d) => ((log += d), /listening on/.test(log) && resolve()))
      p.on('exit', () => reject(new Error(`the server exited: ${log}`)))
    })
    // each worker starts its Python once and keeps it for its next requests (which worker takes a request is the
    // server's choice: the supervisor may start another while one is busy)
    const bridge = new Map<string, string>()
    let again = 0
    for (let i = 0; i < 10; i++) {
      const [worker, python] = (await get('/who')).text.split(':')
      assert.match(python, /^\d+$/)
      if (bridge.has(worker)) {
        assert.equal(python, bridge.get(worker), `worker ${worker} started a second Python`)
        again++
      }
      bridge.set(worker, python)
    }
    assert.ok(again > 0, 'no worker answered twice')
    assert.equal((await get('/median')).text, '2.5')
    assert.equal((await get('/later')).text, 'tin!')
    assert.equal((await get('/risky')).text, 'err: negative')
    // (tin serve answers {"error": "ValueError: bad 2"}: natively a failed call is the request's panic)
    const boom = await get('/boom')
    assert.equal(boom.status, 500)
    assert.deepEqual(JSON.parse(boom.text), { error: 'panic: ValueError: bad 2' })
    // the server goes on (the worker that answers next keeps its bridge, or starts its own)
    assert.match((await get('/who')).text, /^\d+:\d+$/)
    assert.equal((await get('/median')).text, '2.5')
  } finally {
    p.kill('SIGTERM')
    await new Promise((r) => p.on('close', r))
  }
})

test('a native build refuses and accepts what tin build does: taint, free tools, server grants', { skip }, () => {
  const cases: [string, string, RegExp | null][] = [
    // a model's reply may reach Python only through approve
    ['taint.tin', 'import py "os" {\n  extern fn system(command: string): int\n}\nagent A { model: "mock" }\nfn main() {\n  print(system(A.ask("cmd?")))\n}\n', /a value from a model's reply reaches extern fn system/],
    // a free tool may not call outside code
    ['free.tin', 'import js "./m.mjs"\nextern fn later(s: string): string\n/// Echo.\ntool fn echo(s: string): string => later(s)\nagent A { model: "mock", tools: [echo] }\nfn main() { print(A("hi")) }\n', /tool 'echo' can call JavaScript/],
    // a handler that calls Python needs the py grant
    ['grant.tin', 'import py "helpers" {\n  extern fn big(n: int): int\n}\nserver Api grants [net.listen] {\n  get "/" (req) => "{big(1)}"\n}\n', /needs 'py', which server 'Api' does not grant/],
    // what an extern returns is the program's to use: a path, a program to run, a URL
    ['result.tin', 'import py "helpers" {\n  extern fn maybe(x: Option<int>): string\n}\nfn main() {\n  let p = maybe(None)\n  match readFile(p) { Ok(t) => print(t), Err(e) => print(e) }\n  match exec(p, []) { Ok(r) => print(r.stdout), Err(e) => print(e) }\n  print(fetch("https://example.com/" + p).isOk())\n}\n', null],
  ]
  for (const [name, src, refused] of cases) {
    writeFileSync(join(dir, name), src)
    const plain = run(tin, ['build', name, '-o', name + '.wasm'], dir)
    const native = run(tin, ['build', name, '--native', '-o', name + '.exe'], dir)
    assert.equal(native.status, plain.status, `${name}: ${native.err}`)
    if (refused) {
      assert.match(plain.err, refused, name)
      assert.equal(native.err, plain.err, name)
    }
  }
})
