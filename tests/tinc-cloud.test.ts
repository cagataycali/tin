// tin.ad from the native tin (compiler/cloud.tin) against the Node tin (src/cloud-cli.ts): both run as commands against
// cloud/platform.ts served on 127.0.0.1, each with its own temporary HOME. The native side runs on a PATH without node.
// Nothing leaves the machine; the keychain is a fake `security` / `secret-tool` first on PATH.
// TIN_TEST_TINC=<binary> reuses a built native tinc.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createTls } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handle, memoryStore, type Deps } from '../cloud/platform.ts'
import type { GitHub } from '../cloud/auth.ts'
import { nativeAvailable } from '../src/native.ts'
import { providerInfo, voiceProviderInfo } from '../src/provider-info.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const nodeTin = join(root, 'bin/tin')
const prebuilt = process.env.TIN_TEST_TINC
const skip = prebuilt || nativeAvailable() ? false : 'wasm2c (wabt) is not installed'
const work = realpathSync(mkdtempSync(join(tmpdir(), 'tinc-cloud-')))
const KEY = 'tinc-cloud-test-platform-key-0123456789abcdef'
const BARE = '/usr/bin:/bin:/usr/sbin:/sbin'

let exe = ''
function tinc(): string {
  if (exe) return exe
  if (prebuilt) return (exe = prebuilt)
  exe = join(work, 'tinc')
  const b = spawnSync(nodeTin, ['build', 'compiler/tinc.tin', '--native', '-o', exe], { cwd: root, encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  return exe
}

// ── the platform on 127.0.0.1 ──
interface Seen { method: string; url: string; headers: Record<string, string>; body: string }
const seen: Seen[] = []
const store = memoryStore()
let polls = 0
// a new address for every request: the platform's per-address limits are not what is tested here
let ip = 1
const github: GitHub = {
  async deviceStart() { return { device_code: `dc-${++polls}`, user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 } },
  async devicePoll(dc) { return { access_token: `gho_${dc}` } },
  async exchangeCode() { return { error: 'bad_verification_code' } },
  async check() { return { id: 101, login: 'alice' } },
  async revoke() {},
}
const deps: Deps = {
  store, sealKey: KEY, github, runtime: { id: 'rt', modules: { 'server.js': '', 'tin/runtime.js': '' } },
  loader: () => ({ fetch: async () => new Response('ran') }),
}
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  const body = Buffer.concat(chunks).toString('utf8')
  const headers: Record<string, string> = {}
  for (const k of ['content-type', 'authorization', 'x-tin-deploy-key', 'accept', 'last-event-id']) if (req.headers[k]) headers[k] = String(req.headers[k])
  seen.push({ method: req.method!, url: req.url!, headers, body })
  const r = await handle(new Request(`https://api.tin.ad${req.url}`, { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' || !body ? undefined : body }), deps, `5.6.${(seen.length >> 8) & 255}.${ip++ & 255}`)
  res.writeHead(r.status, Object.fromEntries(r.headers))
  if (r.body) for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) res.write(c)
  res.end()
})
const listening = new Promise<string>((done) => server.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${(server.address() as { port: number }).port}`)))
after(() => { server.close(); server.closeAllConnections() })

// ── the two toolchains ──
type Who = 'node' | 'native'
interface Side { who: Who; home: string; env: Record<string, string> }
async function side(who: Who, name: string, extra: Record<string, string> = {}): Promise<Side> {
  const home = join(work, `${name}-${who}`)
  mkdirSync(home, { recursive: true })
  const path = who === 'node' ? `${dirname(process.execPath)}:${BARE}` : BARE
  return { who, home, env: { PATH: path, HOME: home, TMPDIR: tmpdir(), TIN_API: await listening, ...(who === 'native' ? { TINC_AS: 'tin' } : {}), ...extra } }
}
function run(s: Side, args: string[], o: { cwd?: string; stdin?: string; env?: Record<string, string> } = {}): Promise<{ status: number | null; out: string; err: string }> {
  const cwd = o.cwd ?? work
  return new Promise((done) => {
    const p = spawn(s.who === 'node' ? nodeTin : tinc(), args, { cwd, env: { ...s.env, PWD: cwd, ...o.env } })
    let out = '', err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.stdin.on('error', () => {})
    p.stdin.end(o.stdin ?? '')
    const t = setTimeout(() => p.kill('SIGKILL'), 60_000)
    p.on('close', (status) => { clearTimeout(t); done({ status, out, err }) })
  })
}
const file = (name: string, src: string) => { const p = join(work, name); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, src); return p }
const state = (s: Side) => JSON.parse(readFileSync(join(s.home, '.tin/cloud.json'), 'utf8')) as { deployments: Record<string, { key: string; url: string; source: string; createdAt: string; expiresAt: string | null }> }
const mode = (p: string) => statSync(p).mode & 0o777
/** names, dates and keys differ between two deployments; nothing else may */
const same = (text: string) => text.replace(/\b[a-z]+-[a-z]+-[a-z0-9]{4}\b/g, '<name>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<date>').replace(/127\.0\.0\.1:\d+/g, '<api>').replace(/-(node|native)\//g, '-<who>/')
async function both(a: Side, b: Side, args: string[], o: Parameters<typeof run>[2] = {}) {
  const n = await run(a, args, o), t = await run(b, args, o)
  assert.deepEqual({ status: t.status, out: same(t.out), err: same(t.err) }, { status: n.status, out: same(n.out), err: same(n.err) }, `tin ${args.join(' ')}`)
  return { node: n, native: t }
}

const HELLO = 'fn main() {\n  print("hi")\n}\n'
const AGENTS = `/// Says "hello" — café 🙂.
agent Hello {
  model: "bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0"
}
// model: "writer:not-a-secret"
agent Two {
  system: "x"
  model: "openai:gpt-5 | claude-opus-5-5 | mock"
}
agent Three { model: "route(by: gemini:a; x: groq:b; y: ollama:c)" }
server App grants [net.listen, model] {
  agents: [Hello, Two, Three]
}
`
// no server lists these: no endpoint, and both say so in the same words
const UNLISTED = 'agent One { model: "mock" }\nagent Other { model: "mock" }\n'
const SERVER = `agent Helper {
  model: "mock"
}
server Api grants [net.listen, model] {
  get "/x/:id" (req) => text("x")
  post "/y" (req) => text("y")
}
`

test('the native side has no node on its PATH', { skip }, () => {
  assert.equal(spawnSync('/bin/sh', ['-c', 'command -v node'], { env: { PATH: BARE } }).status === 0, false)
})

test('tin deploy: the same manifest, wasm, secrets, requests and words as the Node tin', { skip }, async () => {
  const keys = { OPENAI_API_KEY: 'sk-test-openai', ANTHROPIC_API_KEY: 'sk-test-ant', GEMINI_API_KEY: 'g-test', GROQ_API_KEY: 'gq-test', AWS_BEARER_TOKEN_BEDROCK: 'br-"test"\\é' }
  const a = await side('node', 'deploy', keys), b = await side('native', 'deploy', keys)
  // every provider prefix there is, so the native table of key names cannot drift from src/provider-info.ts
  const models = [...providerInfo.map((p) => `${p.prefix}:m`), 'claude-x', 'notclaude-x', 'my_claude-y']
  const voices = voiceProviderInfo.filter((v) => !v.example.startsWith('bedrock-sonic:'))
  const every = models.map((m, i) => `agent A${i} { model: "${m}" }\n`).join('') + voices.map((v, i) => `voice agent V${i} { model: "${v.example}" }\n`).join('')
    + `server Every grants [net.listen, model] {\n  agents: [${[...models.map((_, i) => `A${i}`), ...voices.map((_, i) => `V${i}`)].join(', ')}]\n}\n`
  const voice = 'voice agent Talk {\n  model: "openai-realtime:gpt-realtime"\n}\nserver App grants [net.listen, model] {\n  agents: [Talk]\n}\n'
  for (const [name, src] of [['hello.tin', HELLO], ['every.tin', every], ['agents.tin', AGENTS], ['srv/api.tin', SERVER], ['voice.tin', voice]] as const) {
    file(name, src)
    seen.length = 0
    const n = await run(a, ['deploy', name, '--yes'])
    const first = seen.splice(0)
    const t = await run(b, ['deploy', name, '--yes'])
    assert.equal(n.status, 0, `${name}: ${n.err}`)
    assert.equal(t.status, 0, `${name}: ${t.err}`)
    assert.equal(same(t.out), same(n.out), name)
    assert.equal(t.err, n.err)
    // a deployment with routes and agents none of which is listed is uploaded, and says so
    assert.equal(/^note: no agent has an endpoint in this build/m.test(n.err), name === 'srv/api.tin', `${name}: ${n.err}`)
    assert.deepEqual(seen.map((r) => `${r.method} ${r.url}`), first.map((r) => `${r.method} ${r.url}`))
    const [x, y] = [JSON.parse(first[0].body), JSON.parse(seen[0].body)]
    assert.deepEqual(y.manifest, x.manifest, name)
    assert.equal(y.wasm, x.wasm, `${name}: wasm`)
    assert.deepEqual(y.secrets, x.secrets, name)
    assert.deepEqual(seen[0].headers, first[0].headers)
    for (const v of Object.values(keys)) assert.ok(!(t.out + t.err).includes(v), 'a secret value was printed')
  }
  assert.equal(mode(join(b.home, '.tin/cloud.json')), 0o600)
  const [s, n] = [state(b).deployments, state(a).deployments]
  assert.deepEqual(Object.values(s).map((d) => [d.source, Object.keys(d)]), Object.values(n).map((d) => [d.source, Object.keys(d)]))
  const name = Object.keys(s).find((k) => s[k].source.endsWith('agents.tin'))!
  assert.ok(store.rows.get(name))
  // ls, logs, secrets, rm: the same words
  await both(a, b, ['ls'])
  const dn = Object.keys(n).find((k) => n[k].source.endsWith('agents.tin'))!
  const pair = async (args: (dep: string) => string[], o: Parameters<typeof run>[2] = {}) => {
    const x = await run(a, args(dn), o), y = await run(b, args(name), o)
    assert.deepEqual({ status: y.status, out: same(y.out), err: same(y.err) }, { status: x.status, out: same(x.out), err: same(x.err) }, args('<dep>').join(' '))
    return y
  }
  await pair((d) => ['secrets', 'ls', '--app', d])
  seen.length = 0
  const set = await pair((d) => ['secrets', 'set', 'MY_KEY', '--app', d], { stdin: 'line one\nline "two" é\n' })
  assert.equal(set.status, 0)
  assert.equal(seen[1].body, seen[0].body, 'the same bytes for a piped value')
  assert.ok(!set.out.includes('line one'))
  await pair((d) => ['secrets', 'unset', 'MY_KEY', '--app', d])
  await pair((d) => ['secrets', 'set', 'MY_KEY', '--app', d])
  await pair((d) => ['secrets', 'set', 'MY_KEY', 'the-value', '--app', d])
  await pair((d) => ['secrets', 'set', '--app', d])
  await pair((d) => ['secrets', 'frob', '--app', d])
  await pair((d) => ['logs', d])
  await pair((d) => ['logs', d, '--level', 'error', '--grep', 'a b&c=é'])
  // undeploy and its older name rm: without a terminal nothing is removed unless --yes, whatever is piped in
  const kept = await pair((d) => ['undeploy', d], { stdin: 'y\n' })
  assert.equal(kept.status, 1)
  assert.match(kept.err, /was not removed/)
  assert.equal((await pair((d) => ['rm', d])).status, 1)
  assert.ok(name in state(b).deployments && store.rows.get(name))
  assert.equal((await pair((d) => ['rm', d, '--yes'])).status, 0)
  assert.ok(!(name in state(b).deployments))
  await pair((d) => ['logs', d])
  await both(a, b, ['logs'])
  await both(a, b, ['secrets'])
  await both(a, b, ['rm'])
  await both(a, b, ['rm', 'nothing-here'])
  await both(a, b, ['undeploy'])
  await both(a, b, ['undeploy', 'nothing-here', '--yes'])
  await both(a, b, ['undeploy', 'nothing-here', '--force'])
})

test('tin deploy again: the same deployment, also across the two toolchains; --new makes another', { skip }, async () => {
  const a = await side('node', 'again'), b = { ...(await side('native', 'again')), home: a.home }
  b.env = { ...b.env, HOME: a.home }
  file('again/app.tin', HELLO)
  const cwd = join(work, 'again')
  assert.equal((await run(a, ['deploy', 'app.tin'], { cwd })).status, 0)
  const [name] = Object.keys(state(a).deployments)
  const t = await run(b, ['deploy', './app.tin'], { cwd })
  assert.equal(t.status, 0, t.err)
  assert.match(t.out, new RegExp(`\\(version 2\\)   anonymous, expires in 24 h`))
  assert.deepEqual(Object.keys(state(b).deployments), [name])
  assert.equal((await run(b, ['deploy', 'app.tin', '--new'], { cwd })).status, 0)
  assert.equal(Object.keys(state(b).deployments).length, 2)
  // ls agrees on what the file holds, and drops what the platform no longer has
  const gone = Object.keys(state(b).deployments)[1]
  store.rows.delete(gone)
  const ls = await run(b, ['ls'], { cwd })
  assert.match(ls.out, new RegExp(`^${gone}  gone \\(expired or removed\\)$`, 'm'))
  assert.deepEqual(Object.keys(state(a).deployments), [name])
  const x = await run(a, ['ls'], { cwd })
  assert.equal((await run(b, ['ls'], { cwd })).out, x.out)
})

test('tin deploy refusals: the same message and exit status, and nothing is sent', { skip }, async () => {
  const aws = { AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_SECRET_ACCESS_KEY: 'wJalr-example' }
  const a = await side('node', 'refuse'), b = await side('native', 'refuse')
  file('r/hello.tin', HELLO)
  file('r/code.tin', 'agent C {\n  model: "mock"\n  code: true\n}\n')
  file('r/py.tin', 'import py "math" { extern fn sqrt(x: float): float }\nfn main() { print(sqrt(2.0)) }\n')
  file('r/bad.tin', 'fn main() {\n  let x: int = "no"\n}\n')
  file('r/br.tin', 'agent B {\n  model: "bedrock:x"\n}\n')
  file('r/oa.tin', 'agent B {\n  model: "openai:x"\n}\n')
  const cwd = join(work, 'r')
  seen.length = 0
  for (const args of [['deploy'], ['deploy', 'missing.tin'], ['deploy', 'code.tin'], ['deploy', 'py.tin'], ['deploy', 'bad.tin'], ['deploy', 'hello.tin', '--bogus'], ['ls', '--yes'], ['whoami', '--x'], ['deploy', 'hello.tin', '--name', 'my-agent']]) await both(a, b, args, { cwd })
  for (const n of ['AB', 'My App', 'x', '1abc', 'abc-', 'a--b', 'www', 'amber-otter-ab12', 'my-paypal', 'paypa-l', 'secure-thing', 'ok-name']) await both(a, b, ['deploy', 'hello.tin', '--name', n], { cwd })
  assert.equal((await both(a, b, ['deploy', 'br.tin', '--yes'], { cwd, env: aws })).native.status, 1)
  assert.equal((await both(a, b, ['deploy', 'oa.tin'], { cwd, env: { OPENAI_API_KEY: 'sk-nope' } })).native.status, 1)
  // a deployment with agents that would answer nothing: no server, a server that lists none, one voice agent unlisted
  file('r/unlisted.tin', UNLISTED)
  file('r/none.tin', 'agent One { model: "mock" }\nserver Api grants [net.listen, model] {\n  agents: []\n}\n')
  file('r/talk.tin', 'voice agent Talk { model: "mock" }\nserver Api grants [net.listen, model] {\n  agents: []\n}\n')
  for (const name of ['unlisted.tin', 'none.tin', 'talk.tin']) {
    const r = await both(a, b, ['deploy', name, '--yes'], { cwd })
    assert.equal(r.native.status, 1, name)
    assert.match(r.native.err, /^error\[target-agents\]: this build answers nothing: /, name)
  }
  assert.deepEqual(seen, [], 'nothing was sent')
})

test('plain http to anywhere but this machine is refused before anything is sent', { skip }, async () => {
  file('p/hello.tin', HELLO)
  for (const who of ['node', 'native'] as const) {
    for (const url of ['http://api.tin.ad', 'HTTP://example.invalid:80/x', 'http://127.0.0.1:80@example.invalid', 'http://127.example.invalid']) {
      const s = await side(who, 'http', { TIN_API: url, TIN_SESSION: 'tin_st_secretsecret' })
      for (const args of [['whoami'], ['deploy', 'hello.tin'], ['login', '--no-browser']]) {
        const r = await run(s, args, { cwd: join(work, 'p') })
        assert.equal(r.status, 1, `${who} ${url} ${args}: ${r.out}${r.err}`)
        assert.match(r.err, /over plain http/, `${who} ${url} ${args}`)
        assert.ok(!(r.out + r.err).includes('secretsecret'))
      }
    }
  }
})

test('tin login, whoami, logout: the same words; session.json 0600, readable by both; the session is revoked', { skip }, async () => {
  const a = await side('node', 'login'), b = await side('native', 'login')
  await both(a, b, ['whoami'])
  await both(a, b, ['logout'])
  await both(a, b, ['login', '--no-browser'])
  const p = join(b.home, '.tin/session.json')
  assert.equal(mode(p), 0o600)
  const [x, y] = [JSON.parse(readFileSync(join(a.home, '.tin/session.json'), 'utf8')), JSON.parse(readFileSync(p, 'utf8'))]
  assert.deepEqual(Object.keys(y), Object.keys(x))
  assert.equal(y.api, x.api)
  await both(a, b, ['whoami'])
  // the Node tin reads the native session, and the other way round
  assert.match((await run({ ...a, env: { ...a.env, HOME: b.home } }, ['whoami'])).out, /^@alice \(gh:101\)/)
  assert.match((await run({ ...b, env: { ...b.env, HOME: a.home } }, ['whoami'])).out, /^@alice \(gh:101\)/)
  file('l/app.tin', HELLO)
  const cwd = join(work, 'l')
  const n = await run(a, ['deploy', 'app.tin', '--name', 'node-made'], { cwd }), t = await run(b, ['deploy', 'app.tin', '--name', 'native-made'], { cwd })
  assert.equal(t.status, 0, t.err)
  assert.equal(t.out.replaceAll('native-made', 'node-made').replace(/\(\d+ KB\)/, ''), n.out.replace(/\(\d+ KB\)/, ''))
  await both(a, { ...b, env: { ...b.env, HOME: a.home } }, ['ls'], { cwd })
  // a deployment this machine has no key for: the session alone reaches it
  seen.length = 0
  assert.equal((await run(b, ['secrets', 'ls', '--app', 'node-made'], { cwd })).status, 0)
  assert.equal(seen[0].headers.authorization, `Bearer ${y.session}`)
  assert.equal(seen[0].headers['x-tin-deploy-key'], undefined)
  const before = store.sessions.size
  await both(a, b, ['logout'])
  assert.equal(store.sessions.size, before - 2)
  assert.ok(!existsSync(p))
})

test('tin logout that cannot revoke says so, in both', { skip }, async () => {
  for (const who of ['node', 'native'] as const) {
    const s = await side(who, 'unrevoked', { TIN_API: 'http://127.0.0.1:2' })
    mkdirSync(join(s.home, '.tin'), { recursive: true })
    writeFileSync(join(s.home, '.tin/session.json'), JSON.stringify({ session: 'tin_st_zzz', login: 'alice', owner: 'gh:101', api: 'http://127.0.0.1:2', expiresAt: '2027-01-01T00:00:00.000Z' }))
    const r = await run(s, ['logout'])
    assert.equal(r.status, 1, r.out)
    assert.match(r.err, /did NOT revoke the session/)
    assert.ok(!existsSync(join(s.home, '.tin/session.json')))
  }
})

test('tin logs -f prints the lines there and follows', { skip }, async () => {
  const b = await side('native', 'follow')
  file('f/app.tin', HELLO)
  const cwd = join(work, 'f')
  assert.equal((await run(b, ['deploy', 'app.tin'], { cwd })).status, 0)
  const [name] = Object.keys(state(b).deployments)
  const hit = async (path: string) => { const r = await handle(new Request(`https://${name}.tin.ad${path}`), deps, '1.1.1.1'); await r.text() }
  await hit('/before')
  seen.length = 0
  const p = spawn(tinc(), ['logs', name, '-f'], { cwd, env: { ...b.env, PWD: cwd } })
  let out = ''
  p.stdout.on('data', (d) => (out += d))
  const until = async (re: RegExp) => { for (let i = 0; i < 300 && !re.test(out); i++) await new Promise((d) => setTimeout(d, 100)); assert.match(out, re) }
  try {
    await until(/ GET \/before 200 /)
    for (let i = 0; i < 100 && !seen.some((r) => r.url.includes('follow=1')); i++) await new Promise((d) => setTimeout(d, 100))
    await hit('/after')
    await until(/ GET \/after 200 /)
  } finally { p.kill('SIGKILL') }
  assert.equal(seen.find((r) => r.url.includes('follow=1'))!.headers.accept, 'text/event-stream')
})

test('tin secrets --local: the keychain gets the value on stdin only; the index is 0600; the same words', { skip: skip || (process.platform !== 'darwin' && process.platform !== 'linux') }, async () => {
  const bin = join(work, 'fakebin')
  mkdirSync(bin, { recursive: true })
  const tool = process.platform === 'darwin' ? 'security' : 'secret-tool'
  writeFileSync(join(bin, tool), '#!/bin/sh\necho "$@" >> "$HOME/argv.log"\ncat >> "$HOME/stdin.log"\nif [ -n "$FAKE_FAIL" ]; then cat "$HOME/stdin.log" >&2; exit 3; fi\nexit 0\n')
  chmodSync(join(bin, tool), 0o755)
  const a = await side('node', 'local'), b = await side('native', 'local')
  a.env.PATH = `${bin}:${a.env.PATH}`
  b.env.PATH = `${bin}:${b.env.PATH}`
  const value = 'sk-"quoted"\\back $HOME `x`'
  await both(a, b, ['secrets', '--local'])
  await both(a, b, ['secrets', 'set', 'OPENAI_API_KEY', '--local'], { stdin: value + '\n' }).catch((e) => {
    // the one line that differs on purpose: the native tin run does not read the keychain
    if (!/native tin run reads only/.test(String(e.actual?.out))) throw e
  })
  for (const f of ['argv.log', 'stdin.log']) assert.equal(readFileSync(join(b.home, f), 'utf8'), readFileSync(join(a.home, f), 'utf8'), f)
  assert.ok(!readFileSync(join(b.home, 'argv.log'), 'utf8').includes('sk-'))
  const index = join(b.home, '.tin/local-secrets.json')
  assert.equal(mode(index), 0o600)
  assert.equal(readFileSync(index, 'utf8'), readFileSync(join(a.home, '.tin/local-secrets.json'), 'utf8'))
  await both(a, b, ['secrets', 'ls', '--local'])
  const failed = await run(b, ['secrets', 'set', 'OTHER', '--local'], { stdin: 'sk-do-not-print', env: { FAKE_FAIL: '1' } })
  assert.equal(failed.status, 1)
  assert.ok(!(failed.out + failed.err).includes('sk-do-not-print'), failed.err)
  await both(a, b, ['secrets', 'unset', 'OPENAI_API_KEY', '--local'])
  await both(a, b, ['secrets', 'set', 'bad name', '--local'])
  await both(a, b, ['secrets', 'set', 'A', 'v', '--local'])
  await both(a, b, ['secrets', 'set', 'A', '--local'])
  await both(a, b, ['secrets', 'ls', '--local', '--app', 'x'])
})

const openssl = spawnSync('/usr/bin/env', ['openssl', 'version']).status === 0

test('https is verified: an untrusted or wrongly named certificate gets nothing; a trusted one is used', { skip: skip || (!openssl && 'openssl is not installed') }, async () => {
  const cert = (name: string, san: string) => {
    const key = join(work, `${name}.key`), crt = join(work, `${name}.crt`)
    const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${name}`, '-addext', `subjectAltName=${san}`, '-keyout', key, '-out', crt], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return { key: readFileSync(key), cert: readFileSync(crt), file: crt }
  }
  for (const [name, san, trusted, works] of [['localhost', 'DNS:localhost', false, false], ['localhost', 'DNS:localhost', true, true], ['elsewhere', 'DNS:elsewhere.invalid', true, false]] as const) {
    const c = cert(name, san)
    const got: string[] = []
    const srv = createTls({ key: c.key, cert: c.cert }, (req, res) => { got.push(String(req.headers.authorization)); res.end(JSON.stringify({ login: 'alice', owner: 'gh:101', deployments: [], expiresAt: '2027-01-01T00:00:00.000Z' })) })
    await new Promise<void>((d) => srv.listen(0, '127.0.0.1', d))
    const b = await side('native', 'tls', { TIN_API: `https://localhost:${(srv.address() as { port: number }).port}`, TIN_SESSION: 'tin_st_tls', ...(trusted ? { SSL_CERT_FILE: c.file } : {}) })
    const r = await run(b, ['whoami'])
    srv.close()
    srv.closeAllConnections()
    assert.equal(r.status, works ? 0 : 1, `${name} trusted=${trusted}: ${r.out}${r.err}`)
    assert.deepEqual(got, works ? ['Bearer tin_st_tls'] : [])
    if (!works) assert.match(r.err, /^tin whoami: cannot reach https:.*certificate/)
  }
})

const PTY = `
import os, pty, sys, time, select
send = sys.argv[1].encode().decode('unicode_escape').encode('latin1'); cmd = sys.argv[2:]
pid, fd = pty.fork()
if pid == 0: os.execvp(cmd[0], cmd)
out = b''; sent = False; end = time.time() + 30
while time.time() < end:
    r, _, _ = select.select([fd], [], [], 0.2)
    if r:
        try: d = os.read(fd, 65536)
        except OSError: break
        if not d: break
        out += d
    if not sent and (b'not saved on this machine): ' in out or b'[y/N] ' in out):
        time.sleep(0.3); os.write(fd, send); sent = True
sys.stdout.write(out.decode('utf8', 'replace'))
`
const python = spawnSync('/usr/bin/env', ['python3', '-I', '-c', 'import pty']).status === 0

test('on a terminal the value is asked for, not shown, and the terminal is left as it was (also after Ctrl-C)', { skip: skip || (!python && 'python3 is not installed') }, async () => {
  const b = await side('native', 'pty')
  file('t/app.tin', HELLO)
  const cwd = join(work, 't')
  assert.equal((await run(b, ['deploy', 'app.tin'], { cwd })).status, 0)
  const long = 'k'.repeat(3000)
  const drive = (send: string) => new Promise<string>((done) => {
    // the outer shell lives through Ctrl-C to look at the terminal afterwards (a moment later: the prompt's own shell
    // restores it just after tinc has gone)
    const p = spawn('python3', ['-I', '-c', PTY, send, '/bin/sh', '-c', 'trap : INT; "$0" secrets set TYPED; echo "[exit $?]"; sleep 1; stty -a', tinc()], { cwd, env: { ...b.env, PATH: `${process.env.PATH}`, PWD: cwd } })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.on('close', () => done(out))
  })
  const echoOn = (t: string) => { assert.match(t, /(^|\s)echo(\s|;)/m); assert.match(t, /(^|\s)icanon(\s|;)/m) }
  seen.length = 0
  const typed = await drive(`${long}oops\\x7f\\x7f\\x7f\\x7f\\r`)
  assert.match(typed, /\[exit 0\]/, typed.slice(-2000))
  assert.ok(!typed.includes('kkkk'), 'the value was shown')
  assert.equal(JSON.parse(seen.at(-1)!.body).set.TYPED, long)
  echoOn(typed)
  seen.length = 0
  const stopped = await drive('half-a-key\\x03')
  assert.match(stopped, /\[exit 130\]/, stopped.slice(-2000))
  assert.ok(!stopped.includes('half-a-key'))
  assert.deepEqual(seen, [])
  echoOn(stopped)
})

test('on a terminal tin undeploy asks, naming the deployment: n keeps it, y removes it, in both toolchains', { skip: skip || (!python && 'python3 is not installed') }, async () => {
  for (const who of ['node', 'native'] as const) {
    const s = await side(who, `ask-${who}`)
    file('u/app.tin', HELLO)
    const cwd = join(work, 'u')
    assert.equal((await run(s, ['deploy', 'app.tin', '--new'], { cwd })).status, 0)
    const [name] = Object.keys(state(s).deployments)
    const bin = who === 'node' ? nodeTin : tinc()
    const answer = (send: string) => new Promise<string>((done) => {
      const p = spawn('python3', ['-I', '-c', PTY, send, '/bin/sh', '-c', '"$0" undeploy "$1"; echo "[exit $?]"', bin, name], { cwd, env: { ...s.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, PWD: cwd } })
      let out = ''
      p.stdout.on('data', (d) => (out += d))
      p.on('close', () => done(out))
    })
    const no = await answer('n\\r')
    assert.match(no, new RegExp(`delete the live deployment ${name} \\(https://${name}\\.tin\\.ad\\)`), no)
    assert.match(no, /\[exit 1\]/, no)
    assert.ok(store.rows.get(name), `${who}: kept after n`)
    const yes = await answer('y\\r')
    assert.match(yes, /\[exit 0\]/, yes)
    assert.ok(!store.rows.get(name), `${who}: removed after y`)
  }
})
