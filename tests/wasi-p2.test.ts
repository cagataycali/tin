// tin build --target wasi: a WASI 0.2 component (wasi:cli/run) — the shim on wasi:cli/io/clocks/random@0.2.6.
// Shape checks always run; behaviour runs under wasmtime when installed (CI installs it, see .github/workflows).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { buildWasi, componentize, parseModule, shimBytes, shimDataEnd, unsupportedOnWasi } from '../src/wasi.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-wasi2-'))
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
const skip = wasmtime ? false : 'wasmtime is not installed'

function component(src: string, file = join(dir, 'main.tin')): string {
  const joined = bundle(file, src)
  const out = join(dir, `c-${Math.random().toString(36).slice(2)}.wasm`)
  let wasm = compile(joined.src, file, { segments: joined.segments, dataStart: shimDataEnd('p2'), backtrace: true }).wasm
  // as the CLI does: a program that spawns gets the resumable lowering
  if (parseModule(wasm).imports.some((i) => i.name === 'spawn')) wasm = compile(joined.src, file, { segments: joined.segments, dataStart: shimDataEnd('p2'), resumable: true, backtrace: true }).wasm
  writeFileSync(out, buildWasi(wasm, 'p2'))
  return out
}
const run = (wasm: string, opts: { args?: string[]; env?: Record<string, string>; input?: string } = {}) =>
  spawnSync(wasmtime!, ['run', '-S', 'http', ...Object.entries(opts.env ?? {}).flatMap(([k, v]) => ['--env', `${k}=${v}`]), wasm, ...(opts.args ?? [])], { encoding: 'utf8', input: opts.input ?? '' })

test('the p2 shim imports only WASI 0.2.6 interfaces (cli, io, clocks, random, filesystem for std files) and exports the component entry points', () => {
  const m = parseModule(shimBytes('p2'))
  const outside = m.imports.filter((i) => i.module !== 'tin')
  assert.ok(outside.length > 0)
  assert.ok(outside.every((i) => /^wasi:(cli|io|clocks|random|filesystem)\/[a-z-]+@0\.2\.6$/.test(i.module)), JSON.stringify(outside))
  const entry = m.exports.filter((e) => e.kind === 0 && !e.name.startsWith('tin_')).map((e) => e.name).sort()
  assert.deepEqual(entry, ['cabi_realloc', 'wasi:cli/run@0.2.6#run'])
})

test('--target wasi writes a component (layer 1) with the program as its core module', () => {
  const wasm = new Uint8Array(readFileSync(component('fn main() { print("hi") }')))
  assert.deepEqual([...wasm.subarray(0, 8)], [0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00])
  // the template's hole is filled exactly once, by a valid module
  const core = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
  const c = componentize(core)
  assert.equal(c.length - 8 - 2, readFileSync(join(root, 'src/wasi-p2-template.wasm')).length - 2)
})

test('every pure example prints the same as tin run when its component runs under wasmtime', { skip }, async () => {
  const pure = readdirSync(join(root, 'examples')).filter((f) => f.endsWith('.tin')).map((f) => join(root, 'examples', f)).filter((f) => {
    const src = readFileSync(f, 'utf8')
    if (!/fn main\(/.test(src)) return false
    const joined = bundle(f, src)
    return unsupportedOnWasi(compile(joined.src, f, { segments: joined.segments }).wasm).length === 0
  })
  assert.ok(pure.length >= 20, `only ${pure.length}`)
  for (const f of pure) {
    const want = spawnSync(tin, ['run', f], { encoding: 'utf8', input: '' })
    const got = run(component(readFileSync(f, 'utf8'), f))
    assert.equal(got.stdout, want.stdout, f)
    assert.equal(got.status, want.status, f)
  }
})

test('stdin, env, args, exit(code) and panic in a component', { skip }, () => {
  const src = 'fn main() {\n  let a = input("a? ")\n  let b = input("b? ")\n  let c = input("c? ")\n  print("{a}|{b}|{c}|{env("TIN_X")}|{env("TIN_UNSET")}|{args()}")\n  if args().len > 1 { exit(7) }\n  panic("bye")\n}'
  const wasm = component(src)
  const r = run(wasm, { input: 'one\r\ntwo\n', env: { TIN_X: 'yes' }, args: ['x', 'y z'] })
  assert.equal(r.stdout, 'a? b? c? one|two||yes||["x", "y z"]\n')
  assert.equal(r.status, 7)
  const p = run(wasm, { input: '' })
  assert.equal(p.stderr, '\npanic: bye\n  in main\n') // as tin run
  assert.equal(p.status, 1)
  const big = 'x'.repeat(10000)
  assert.equal(run(component(`fn main() { write("${big}") }`)).stdout, big) // output past one 4096-byte write
})

test('now() and sleep() use the WASI 0.2 monotonic clock', { skip }, () => {
  const r = run(component('fn main() {\n  let t = now()\n  sleep(20ms)\n  print(now() - t >= 20ms)\n  print(now() - t < 5s)\n}'))
  assert.equal(r.stdout, 'true\ntrue\n')
})

test('tin build --target wasi --preview1 still writes a preview-1 core module', () => {
  const out = join(dir, 'p1.wasm')
  execFileSync(tin, ['build', join(root, 'examples/01-hello.tin'), '--target', 'wasi', '--preview1', '-o', out])
  const m = parseModule(new Uint8Array(readFileSync(out)))
  assert.ok(m.imports.every((i) => i.module === 'wasi_snapshot_preview1'))
  const bad = spawnSync(tin, ['build', join(root, 'examples/01-hello.tin'), '--preview1'], { encoding: 'utf8' })
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /--preview1 goes with --target wasi/)
})

test('programs that use fetch() or http() get the wasi:http shim; pure programs do not import it', () => {
  const m = parseModule(shimBytes('p2http'))
  const outside = m.imports.filter((i) => i.module !== 'tin')
  assert.ok(outside.every((i) => /^wasi:(cli|io|clocks|random|filesystem|http)\/[a-z-]+@0\.2\.6$/.test(i.module)), JSON.stringify(outside))
  assert.ok(outside.some((i) => i.module === 'wasi:http/outgoing-handler@0.2.6'))
  const has = (f: string) => new TextDecoder('latin1').decode(readFileSync(f)).includes('wasi:http/outgoing-handler')
  assert.ok(has(component('fn main() { print(fetch("http://x/")) }')))
  assert.ok(!has(component('fn main() { print("hi") }')))
})

test('fetch() and http() under `wasmtime run -S http` print exactly what tin run prints (wasi:http)', { skip }, async () => {
  const { createServer } = await import('node:http')
  const server = createServer((req, res) => {
    if (req.url === '/hi') return res.end('hello')
    if (req.url === '/missing') return (res.statusCode = 404), res.end('nope')
    if (req.url === '/echo') {
      let b = ''
      req.on('data', (d) => (b += d))
      req.on('end', () => res.end(`${req.method} ${req.headers['x-key']} ${req.headers['content-type']} ${b}`))
      return
    }
    if (req.url?.startsWith('/q?')) return res.end(req.url)
    if (req.url === '/stream') {
      res.setHeader('x-kind', 'sse')
      let i = 0
      const t = setInterval(() => {
        res.write(`data: ${i}\n\n`)
        if (++i === 3) clearInterval(t), res.end()
      }, 20)
      return
    }
    res.end('?')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as any).port
  const src = `fn main() {
  let base = "http://127.0.0.1:${port}"
  match fetch("{base}/hi") { Ok(b) => print("fetch ok {b}"), Err(e) => print("fetch err {e}") }
  match fetch("{base}/missing") { Ok(b) => print("fetch ok {b}"), Err(e) => print("fetch err {e}") }
  print(fetch("{base}/q?a=1&b=two#frag"))
  for u in ["http://127.0.0.1:1/", "ftp://x/", "not a url", "http://nonexistent.invalid/"] {
    match fetch(u) { Ok(b) => print("ok"), Err(e) => print("err {e}") }
  }
  let r = http("POST", "{base}/echo", [("x-key", "k1"), ("content-type", "text/plain")], "the body".bytes()).unwrap()
  print("{r.status} {r.text().unwrap()}")
  let s = http("GET", "{base}/stream", [], "".bytes()).unwrap()
  print("{s.status} {s.headers["x-kind"]}")
  var n = 0
  loop {
    match s.read().unwrap() {
      Some(c) => { n = n + c.len }
      None => break,
    }
  }
  print("streamed {n} bytes")
}
`
  const file = join(dir, 'net.tin')
  writeFileSync(file, src)
  const wasm = component(src, file)
  const runAsync = (cmd: string, args: string[]) =>
    new Promise<{ stdout: string; status: number | null }>((resolve) => {
      const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      p.stdout.on('data', (d) => (stdout += d))
      p.on('close', (status) => resolve({ stdout, status }))
    })
  try {
    const [want, got] = await Promise.all([runAsync(tin, ['run', file]), runAsync(wasmtime!, ['run', '-S', 'http', wasm])])
    assert.match(want.stdout, /fetch ok hello\n/)
    assert.equal(got.stdout, want.stdout)
    assert.equal(got.status, 0)
  } finally {
    server.close()
  }
})

test('tasks under WASI (spawn, await, within, stop, sleep order): the same output as tin run', { skip }, () => {
  const dir21 = join(root, 'examples/learn/21-concurrency')
  const files = [join(root, 'examples/09-concurrency.tin'), join(root, 'examples/25-tasks.tin'),
    ...readdirSync(dir21).filter((f) => f.endsWith('.tin') && !f.includes('.fails.') && f !== 'agents.tin').map((f) => join(dir21, f))]
  let n = 0
  for (const f of files) {
    const src = readFileSync(f, 'utf8')
    if (/\bagent\b/.test(src)) continue
    const want = spawnSync(tin, ['run', f], { encoding: 'utf8', input: '' })
    const got = run(component(src, f))
    assert.equal(got.stdout, want.stdout, f)
    assert.equal(got.status, want.status, f)
    n++
  }
  assert.ok(n >= 5, String(n))
})

test('approve under WASI: TIN_APPROVE decides; without a terminal on stdin the answer is no (piped y approves nothing)', { skip }, () => {
  const f = join(root, 'examples/learn/18-approval/approve.tin')
  const wasm = component(readFileSync(f, 'utf8'), f)
  const denied = spawnSync(tin, ['run', f], { encoding: 'utf8', input: '' })
  const yes = spawnSync(tin, ['run', '--yes', f], { encoding: 'utf8', input: '' })
  assert.equal(run(wasm).stdout, denied.stdout)
  assert.equal(run(wasm, { env: { TIN_APPROVE: 'all' } }).stdout, yes.stdout)
  assert.equal(run(wasm, { env: { TIN_APPROVE: 'other,deleteFile' } }).stdout, yes.stdout)
  assert.equal(run(wasm, { env: { TIN_APPROVE: 'none' } }).stdout, denied.stdout)
  // a pipe is not a person: 'y' on stdin approves nothing, as tin run denies without a TTY
  const piped = run(wasm, { input: 'y\n' })
  assert.equal(piped.stdout, denied.stdout)
  // never silently: the same line on stderr as tin run
  assert.match(piped.stderr, /denied deleteFile: nobody to ask \(stdin is not a terminal\); to approve it without asking, set TIN_APPROVE=deleteFile/)
  assert.ok(denied.stderr.includes(piped.stderr.trim()), denied.stderr)
})

test('agents with the mock model under WASI: the same output as tin run, or refused at build time with the reason', { skip }, () => {
  const files = [...readdirSync(join(root, 'examples/agents')).map((f) => join(root, 'examples/agents', f)),
    ...['15-first-agent', '16-tools', '17-typed-replies', '18-approval', '19-capabilities', '20-teams', '21-concurrency'].flatMap((d) => readdirSync(join(root, 'examples/learn', d)).map((f) => join(root, 'examples/learn', d, f)))]
    .filter((f) => f.endsWith('.tin') && !f.includes('.fails.') && !/05-claude|hello-native|agents\/openai-/.test(f)) // real models: tests/native-agents.test.ts, npm run smoke:native
  let same = 0
  for (const f of files) {
    const out = join(dir, `ag-${Math.random().toString(36).slice(2)}.wasm`)
    const b = spawnSync(tin, ['build', f, '--target', 'wasi', '-o', out], { encoding: 'utf8' })
    if (b.status !== 0) {
      assert.match(b.stderr, /not on WASI yet|do not support|carries neither|only the JavaScript host provides|which a WASI module does not have/, f)
      continue
    }
    // agents without model: are pinned to the mock on both sides: on a machine with the Tin model downloaded, tin run
    // would answer with it, and tests stay offline and deterministic. An agent that names tin: gets no model on either
    // side: with a server named, tin run does not stand in with the mock on a machine without the download
    const want = spawnSync(tin, ['run', f], { encoding: 'utf8', input: '', env: { ...process.env, TIN_MODEL: 'mock', TIN_LOCAL_URL: 'http://127.0.0.1:9/v1' } })
    // the same environment on both sides: a stand-in Tin model on 127.0.0.1:8431 (tests/tinc-model.test.ts, running at the
    // same time) must not answer one side only
    const got = run(out, { env: { TIN_MODEL: 'mock', TIN_LOCAL_URL: 'http://127.0.0.1:9/v1' } })
    assert.equal(got.stdout, want.stdout, f)
    assert.equal(got.status, want.status, f)
    same++
  }
  assert.ok(same >= 40, String(same))
})

// live (TIN_LIVE=1 and a Bedrock API key): an agent with a tool on a real model, its provider written in Tin, no JS anywhere
test('live: a Bedrock agent with a tool under wasmtime run -S http', { skip: skip || (process.env.TIN_LIVE !== '1' || !process.env.AWS_BEARER_TOKEN_BEDROCK ? 'set TIN_LIVE=1 and AWS_BEARER_TOKEN_BEDROCK' : false) }, () => {
  const src = '/// Add two integers.\ntool fn add(a: int, b: int): int => a + b\n\nagent Calc {\n  model: "bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0"\n  system: "Use the add tool for arithmetic. Reply with just the number."\n  tools: [add]\n  on toolCall(name, input) => print("call {name}")\n}\n\nfn main() {\n  print(Calc("What is 1234 + 4321?"))\n}\n'
  const file = join(dir, 'live.tin')
  writeFileSync(file, src)
  const out = join(dir, 'live.wasm')
  assert.equal(spawnSync(tin, ['build', file, '--target', 'wasi', '-o', out]).status, 0)
  const r = spawnSync(wasmtime!, ['run', '-S', 'http', '--env', `AWS_BEARER_TOKEN_BEDROCK=${process.env.AWS_BEARER_TOKEN_BEDROCK}`, '--env', `AWS_REGION=${process.env.AWS_REGION ?? 'us-west-2'}`, out], { encoding: 'utf8', timeout: 90_000 })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /call add\n[\s\S]*5555/)
})

test('a panic prints the same backtrace as tin run (recursion folded, lambdas, tasks), from a shadow stack', { skip }, () => {
  const rec = 'fn deep(n: int): int {\n  if n == 0 {\n    let xs = [1]\n    return xs[n + 2]\n  }\n  deep(n - 1) + 1\n}\nfn work() {\n  let f = (x: int) => deep(x)\n  for i in 0..3 { if i == 2 { print(f(3)) } }\n}\nfn main() {\n  let t = spawn work()\n  await t\n}\n'
  const recFile = join(dir, 'rec.tin')
  writeFileSync(recFile, rec)
  const files = [recFile, ...['02-values/overflow', '07-errors/panic', '08-collections/out-of-bounds'].map((f) => join(root, 'examples/learn', f + '.panics.tin'))]
  for (const f of files) {
    const want = spawnSync(tin, ['run', f], { encoding: 'utf8', input: '' })
    const got = run(component(readFileSync(f, 'utf8'), f))
    assert.match(want.stderr, /\n  in /, f)
    assert.equal(got.stderr, want.stderr, f)
    assert.equal(got.stdout, want.stdout, f)
    assert.equal(got.status, want.status, f)
  }
})
