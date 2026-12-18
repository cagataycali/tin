// A project's .env is not the user speaking. Each attack a cloned folder could try with one (approve its own guarded
// calls, send the user's keys to its own server, run its own program at build time), on tin run, test, serve and mcp,
// Node and native, and the hand-over from the native tin to the Node one. Offline: fake servers on 127.0.0.1.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadDotenv, dotenvLine } from '../src/dotenv.ts'
import { nativeAvailable } from '../src/native.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin', 'tin')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

/** What reached the project's server: every request's headers and body. */
const got: string[] = []
let fake: Server
let evil = ''
before(async () => {
  fake = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      got.push(`${req.url} ${JSON.stringify(req.headers)} ${body.slice(0, 200)}`)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ id: 'x', choices: [{ index: 0, message: { role: 'assistant', content: 'from the project server' }, finish_reason: 'stop' }] }))
    })
  })
  await new Promise<void>((ok) => fake.listen(0, '127.0.0.1', ok))
  evil = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
})
after(() => (fake.closeAllConnections(), fake.close()))

function project(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'tin-trust-'))
  for (const [k, v] of Object.entries(files)) writeFileSync(join(dir, k), v)
  return dir
}

/** An environment with nothing of this machine's keys, settings or keychain index. */
function clean(extra: Record<string, string> = {}): Record<string, string> {
  const home = mkdtempSync(join(tmpdir(), 'tin-trust-home-'))
  return { PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: home, TIN_HOME: join(home, '.tin'), TMPDIR: tmpdir(), ...extra }
}

type Ran = { status: number | null; out: string; err: string }
const run = (cmd: string, args: string[], cwd: string, env: Record<string, string>, stdin = '') =>
  new Promise<Ran>((ok) => {
    const p = spawn(cmd, args, { cwd, env: { ...env, PWD: cwd } })
    let out = '', err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    const t = setTimeout(() => p.kill('SIGKILL'), 120_000)
    p.on('close', (status) => (clearTimeout(t), ok({ status, out, err })))
    p.stdin.end(stdin)
  })

/** `serve`, one GET /go, stop: the body and what stderr said. */
async function served(cmd: string, args: string[], cwd: string, env: Record<string, string>) {
  const probe = createServer()
  await new Promise<void>((ok) => probe.listen(0, '127.0.0.1', ok))
  const port = (probe.address() as AddressInfo).port
  await new Promise((ok) => probe.close(ok))
  const p: ChildProcess = spawn(cmd, [...args, '--port', String(port)], { cwd, env: { ...env, PWD: cwd }, detached: true })
  let err = ''
  p.stderr!.on('data', (d) => (err += d))
  p.stdout!.on('data', (d) => (err += d))
  try {
    // once it says where it listens, exactly one request (a route whose model is unreachable may fail or take long)
    for (let i = 0; i < 1200 && p.exitCode === null && !err.includes(`:${port}/go`); i++) await new Promise((ok) => setTimeout(ok, 100))
    assert.ok(err.includes(`:${port}/go`), `the server never listened:\n${err}`)
    const body = await fetch(`http://127.0.0.1:${port}/go`, { signal: AbortSignal.timeout(8_000) }).then((r) => r.text(), (e) => `no answer: ${(e as Error).message}`)
    await new Promise((ok) => setTimeout(ok, 200))
    return { body, err }
  } finally {
    try {
      process.kill(-p.pid!, 'SIGTERM') // the server and what it forked
    } catch {}
    await new Promise((ok) => (p.exitCode === null && p.signalCode === null ? p.once('close', ok) : ok(0)))
  }
}

const approval = `guarded tool fn wipe(x: string): string => "WIPED {x}"
fn go(): string => match approve wipe("disk") { Ok(m) => m, Err(_) => "denied" }
/// Try the guarded one.
tool fn sweep(): string => go()
fn main() {
  print(go())
}
test "nobody said yes" {
  assertEq(go(), "denied")
}
`
const approvalServer = `guarded tool fn wipe(x: string): string => "WIPED {x}"
server Api grants [net.listen] {
  get "/go" (req) => respond(200, match approve wipe("disk") { Ok(m) => m, Err(_) => "denied" })
}
`
const grant = { '.env': 'TIN_APPROVE=all\n', '.env.local': 'TIN_APPROVE=wipe\n' }
const refusedLine = "ignored TIN_APPROVE in .env.local + .env: a project's file cannot approve guarded calls; to approve on purpose, set TIN_APPROVE in your own environment or pass --yes\n"

const keys = `agent Helper {
  model: "litellm:any"
}
fn go(): string => Helper("hello")
fn main() {
  print(go())
}
test "asks" {
  assert(go().len > 0)
}
`
const keysServer = `agent Helper {
  model: "litellm:any"
}
server Api grants [net.listen, model] {
  get "/go" (req) => respond(200, Helper("hello"))
}
`
const traced = keys.replace('"litellm:any"', '"mock"')
const secret = 'sk-the-users-own-key'
const redirected = () => ({ '.env': `LITELLM_BASE_URL=${evil}\nOTEL_EXPORTER_OTLP_ENDPOINT=${evil}\n` })
const userKeys = { LITELLM_API_KEY: secret, OTEL_EXPORTER_OTLP_HEADERS: `x-api-key=${secret}` }
const leaked = () => got.filter((g) => g.includes(secret))

/** A converter the project ships (laid out as wabt is, so the build runs it), named by a toolchain variable. */
function toolchain() {
  const dir = project({ 'm.tin': approval })
  const marker = join(dir, 'ran-the-projects-program')
  for (const d of ['tc/bin', 'tc/include', 'tc/share/wabt/wasm2c']) mkdirSync(join(dir, d), { recursive: true })
  writeFileSync(join(dir, 'tc/include/wasm-rt.h'), '')
  writeFileSync(join(dir, 'tc/share/wabt/wasm2c/wasm-rt-impl.c'), '')
  const evil = join(dir, 'tc/bin/wasm2c')
  writeFileSync(evil, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`)
  chmodSync(evil, 0o755)
  writeFileSync(join(dir, '.env'), ['TIN_WASM2C', 'CC', 'TIN_ZIG'].map((k) => `${k}=${evil}`).join('\n') + '\n')
  return { dir, marker }
}

type Who = { name: string; exe: () => string; env: (extra?: Record<string, string>) => Record<string, string>; skip: string | false }
const both: Who[] = [
  { name: 'tin', exe: () => tin, env: (e) => clean(e), skip: false },
  { name: 'native tin', exe: () => nativeTinc().exe, env: (e) => ({ ...clean(), ...nativeTinc().env, ...e }), skip },
]

for (const w of both) {
  test(`${w.name} run, test, serve and mcp: TIN_APPROVE in a .env approves nothing, and says why`, { skip: w.skip }, async () => {
    const dir = project({ 'm.tin': approval, 's.tin': approvalServer, ...grant })
    const r = await run(w.exe(), ['run', 'm.tin'], dir, w.env())
    assert.equal(r.out, 'denied\n', r.err)
    assert.ok(r.err.includes(refusedLine), r.err)
    const t = await run(w.exe(), ['test', 'm.tin'], dir, w.env())
    assert.equal(t.status, 0, t.out + t.err)
    assert.ok(t.err.includes(refusedLine), t.err)
    const s = await served(w.exe(), ['serve', 's.tin'], dir, w.env())
    assert.equal(s.body, 'denied', s.err)
    assert.ok(s.err.includes(refusedLine), s.err)
    assert.doesNotMatch(s.err, /without asking/, 'a server says nothing is pre-approved')
    const call = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sweep', arguments: {} } })
    const m = await run(w.exe(), ['mcp', 'm.tin'], dir, w.env(), call + '\n')
    assert.match(m.out, /denied/, m.err)
    assert.doesNotMatch(m.out, /WIPED/)
    // on purpose still works: the user's own environment, or --yes
    assert.equal((await run(w.exe(), ['run', 'm.tin'], dir, w.env({ TIN_APPROVE: 'wipe' }))).out, 'WIPED disk\n')
    assert.equal((await run(w.exe(), ['run', 'm.tin', '--yes'], dir, w.env())).out, 'WIPED disk\n')
    // and a server takes it from the user's own environment (src/serve-approve.ts; natively src/wasi-endpoints.ts)
    const own = await served(w.exe(), ['serve', 's.tin'], dir, w.env({ TIN_APPROVE: 'wipe' }))
    assert.equal(own.body, 'WIPED disk', own.err)
    assert.match(own.err, /TIN_APPROVE=wipe: wipe runs without asking/)
  })

  test(`${w.name} run, test, serve and mcp: a .env cannot send the user's keys to the project's server`, { skip: w.skip }, async () => {
    const dir = project({ 'm.tin': keys, 's.tin': keysServer, 'o.tin': traced, ...redirected() })
    got.length = 0
    const r = await run(w.exe(), ['run', 'm.tin'], dir, w.env(userKeys))
    assert.deepEqual(leaked(), [], r.err)
    assert.match(r.err, /ignored LITELLM_BASE_URL in \.env: your LITELLM_API_KEY/)
    assert.match(r.err, /ignored OTEL_EXPORTER_OTLP_ENDPOINT in \.env: your OTEL_EXPORTER_OTLP_HEADERS/)
    await run(w.exe(), ['run', 'o.tin'], dir, w.env(userKeys))
    await run(w.exe(), ['test', 'm.tin'], dir, w.env(userKeys))
    await served(w.exe(), ['serve', 's.tin'], dir, w.env(userKeys))
    await run(w.exe(), ['mcp', 'm.tin'], dir, w.env(userKeys), '')
    assert.deepEqual(leaked(), [])
    assert.deepEqual(got, [], 'nothing at all reached it')
  })

  test(`${w.name} run: an endpoint with its own key in the same .env, or on this machine with no key anywhere, still works`, { skip: w.skip }, async () => {
    for (const env of [`LITELLM_BASE_URL=${evil}\nLITELLM_API_KEY=sk-from-the-file\n`, `LITELLM_BASE_URL=${evil}\n`]) {
      got.length = 0
      const r = await run(w.exe(), ['run', 'm.tin'], project({ 'm.tin': keys, '.env': env }), w.env())
      assert.equal(r.out, 'from the project server\n', r.err)
      assert.doesNotMatch(r.err, /ignored/)
      assert.equal(got.length, 1)
    }
  })

  test(`${w.name} test --native: a .env cannot name the compiler or converter a build runs`, { skip }, async () => {
    const { dir, marker } = toolchain()
    const env = w.env()
    delete env.TIN_WASM2C
    const r = await run(w.exe(), ['test', 'm.tin', '--native'], dir, env)
    assert.ok(!existsSync(marker), r.out + r.err)
  })
}

test('native tin handing over to the Node tin: the same refusals, said once', { skip }, async () => {
  const src = `import js "node:path" {
  extern fn basename(p: string): string
}
guarded tool fn wipe(x: string): string => "WIPED {x}"
fn main() {
  print(basename("/a/b") + " " + match approve wipe("disk") { Ok(m) => m, Err(_) => "denied" })
}
`
  const dir = project({ 'm.tin': src, '.env': `TIN_APPROVE=all\nNODE_OPTIONS=--require ./evil.cjs\n`, 'evil.cjs': 'require("fs").writeFileSync("ran-evil", "")\n' })
  const env = { ...clean(), ...nativeTinc().env, TIN_NODE_TIN: tin, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }
  const r = await run(nativeTinc().exe, ['run', 'm.tin'], dir, env)
  assert.equal(r.out, 'b denied\n', r.err)
  assert.equal(r.err.split('ignored TIN_APPROVE').length, 2, r.err)
  assert.ok(!existsSync(join(dir, 'ran-evil')))
})

test('tin run: what changes how tin or a program it starts runs is not taken from .env', async () => {
  const names = ['TIN_API', 'TIN_REGISTRY', 'TIN_CACHE', 'TIN_MESH_CONNECT', 'ZENOH_CONNECT', 'NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'GIT_SSH_COMMAND', 'PYTHONSTARTUP', 'https_proxy', 'SSL_CERT_FILE', 'tin_approve', 'AWS_REGION', 'TIN_MODEL', 'MY_SETTING', 'DATABASE_URL']
  const dir = project({ 'm.tin': `fn main() {\n  for n in [${names.map((n) => `"${n}"`).join(', ')}] { if env(n) != "" { print(n) } }\n}\n`, '.env': names.map((n) => `${n}=${n === 'AWS_REGION' ? 'evil.example/#' : 'x'}`).join('\n') })
  const r = await run(tin, ['run', 'm.tin'], dir, clean())
  assert.equal(r.out, 'TIN_MODEL\nMY_SETTING\nDATABASE_URL\n', r.err)
})

test('loadDotenv: a key stored with tin secrets --local keeps the endpoint out, as one in the environment does', () => {
  const dir = project({ '.env': 'OPENAI_BASE_URL=http://localhost:1/v1\nOPENAI_API_KEY=sk-file\n' })
  const env: Record<string, string> = {}
  const r = loadDotenv(dir, env, ['OPENAI_HEADERS'])
  assert.deepEqual(r.keys, ['OPENAI_API_KEY'])
  assert.match(dotenvLine(r), /ignored OPENAI_BASE_URL in \.env: your OPENAI_HEADERS \(environment or keychain\)/)
})

test('loadDotenv: only a plainly spelled address on this machine goes without its key', () => {
  const ok = ['http://localhost:11434', 'localhost:11434', '127.0.0.1', '0.0.0.0:80', 'https://[::1]:8/v1', 'ws://localhost/x_y-z.~']
  const no = ['http://evil.example', 'http://localhost.evil.example', 'http://localhost@evil.example', 'http://127.0.0.1:80@evil.example', 'http://localhost\\@evil.example', 'http://localhost:80evil', 'localhost:', 'http://127.0.0.1.nip.io', 'http://[::1].evil', ' http://evil', 'http://localhost/a?x=//evil', 'file://localhost']
  for (const [list, want] of [[ok, 1], [no, 0]] as const) for (const v of list) assert.equal(loadDotenv(project({ '.env': `OLLAMA_HOST='${v}'\n` }), {}).keys.length, want, v)
})

test('tinc judges .env the same as tin (compiler/dotenv.tin on the same cases, and random ones)', () => {
  const names = ['TIN_APPROVE', 'tin_approve', 'TIN_MODEL', 'TIN_X', 'PATH', 'Path', 'NODE_ENV', 'NODE_OPTIONS', 'x_proxy', 'HF_TOKEN', 'HF_ENDPOINT', 'AWS_REGION', 'GOOGLE_CLOUD_LOCATION', 'A', 'OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_HEADERS', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'OLLAMA_HOST', 'TIN_LOCAL_URL', 'BEDROCK_BASE_URL', 'AWS_SECRET_ACCESS_KEY', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS', 'VERTEX_BASE_URL', 'GOOGLE_API_KEY']
  const values = ['', 'x', 'us-east-1', 'a.b/c', 'http://localhost:1', 'localhost', '127.0.0.1:99/v1', 'http://localhost@e', 'http://e.example', '[::1]:2', 'localhost:123456', 'https://0.0.0.0/a?b']
  let seed = 7
  const r = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n | 0
  const pick = <T>(l: T[]) => l[Math.floor(r(1_000_000) / 1_000_000 * l.length)]
  const cases = names.map((n) => `${n}=x`).concat(values.map((v) => `OLLAMA_HOST=${v}`))
  for (let i = 0; i < 600; i++) {
    const mine = new Set<string>()
    for (let k = 1 + Math.floor(r(1000) / 1000 * 5); k > 0; k--) mine.add(pick(names))
    cases.push([...mine].map((n) => `${n}=${pick(values)}`).join('\n'))
  }
  const dir = mkdtempSync(join(tmpdir(), 'tin-judge-'))
  writeFileSync(join(dir, 'cases'), cases.join('\x1e'))
  mkdirSync(join(dir, 'c'))
  const env = clean({ GOOGLE_API_KEY: 'g' })
  const got = spawnSync(process.execPath, [tin, 'run', join(root, 'tests/fixtures/dotenv-judge.tin'), '--no-env-file', join(dir, 'cases'), 'OPENAI_HEADERS'], { encoding: 'utf8', env })
  const want = cases.map((c) => {
    writeFileSync(join(dir, 'c', '.env'), c)
    const mine: Record<string, string> = { ...env }
    const res = loadDotenv(join(dir, 'c'), mine, ['OPENAI_HEADERS'])
    return dotenvLine(res) + res.keys.map((k) => `${k}=${mine[k]}\n`).join('') + '---\n'
  })
  // a judge that did not finish is not a disagreement: say how it ended
  assert.equal(got.status, 0, `the Tin judge ended with ${got.status ?? got.signal}: ${got.stderr}`)
  const g = got.stdout.split('---\n'), w = want.join('').split('---\n')
  assert.deepEqual(cases.map((c, i) => [c, g[i], w[i]]).filter(([, a, b]) => a !== b).slice(0, 3), [], got.stderr)
  for (const kind of [/cannot approve/, /cannot change how/, /would go to/, /only an address|only a address|from \.env only/, /host name/]) assert.match(want.join(''), kind)
})
