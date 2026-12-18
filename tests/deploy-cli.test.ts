import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { buildTarget, runtimeFiles } from '../src/deploy-build.ts'
import { collectSecrets, deploy } from '../src/deploy-run.ts'
import type { DeployIO } from '../src/deploy-run.ts'

const TIN = join(import.meta.dirname, '..', 'bin', 'tin')
const KEY = 'test-bedrock-key-MUST-NOT-SHIP-91c2'
const SRC = `agent Haiku {
  model: "bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0"
}
fn main() { print("hi") }
`
// the same program as a server: a deployed build gives endpoints only to the agents a server lists
const SERVED = `${SRC}server App grants [net.listen, model] { agents: [Haiku] }
`
const tmp = () => mkdtempSync(join(tmpdir(), 'tin-deploy-'))
const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]))

test('the copied runtime has no TypeScript imports and no Node built-ins', () => {
  const files = runtimeFiles()
  assert.ok(files.some((f) => f.path === 'tin/runtime.js'))
  for (const f of files) {
    assert.doesNotMatch(f.content, /from '\.\/[^']+\.ts'/, f.path)
    // serve-node.js is the Node-only HTTP + WebSocket listener; only node.js (containers) imports it
    if (f.path !== 'tin/serve-node.js') assert.doesNotMatch(f.content, /from 'node:/, f.path)
  }
})

test('tin build --target cloudrun writes a dist that serves main() with plain node, and no key in it', async () => {
  const dir = tmp()
  writeFileSync(join(dir, 'hello.tin'), 'fn main() { print("hello from tin") }\n')
  const out = execFileSync(TIN, ['build', 'hello.tin', '--target', 'cloudrun', '-o', 'out'], { cwd: dir, encoding: 'utf8', env: { ...process.env, AWS_BEARER_TOKEN_BEDROCK: KEY } })
  assert.match(out, /Google Cloud Run: app\.wasm/)
  const port = String(20000 + (process.pid % 20000))
  const p = (await import('node:child_process')).spawn(process.execPath, ['node.js'], { cwd: join(dir, 'out'), env: { ...process.env, PORT: port } })
  try {
    await new Promise((r) => p.stdout.once('data', r))
    assert.equal(await (await fetch(`http://localhost:${port}/`)).text(), 'hello from tin\n')
    assert.deepEqual(await (await fetch(`http://localhost:${port}/healthz`)).json(), { ok: true })
    assert.equal((await fetch(`http://localhost:${port}/nope`)).status, 404)
  } finally {
    p.kill()
  }
})

test('a build never contains a secret value from the environment', () => {
  process.env.AWS_BEARER_TOKEN_BEDROCK = KEY
  try {
    for (const t of ['cloudflare', 'vercel', 'cloudrun', 'azure', 'lambda'] as const) {
      const dir = tmp()
      const r = buildTarget('hello.tin', SERVED, t, dir)
      assert.ok(r.ok, t)
      for (const f of walk(dir)) assert.ok(!readFileSync(f).includes(KEY), `${t}: ${f}`)
      assert.deepEqual(r.ok && r.manifest.secrets.map((s) => s.name), ['AWS_BEARER_TOKEN_BEDROCK'])
    }
  } finally {
    delete process.env.AWS_BEARER_TOKEN_BEDROCK
  }
})

test('tin build prints target errors like compile errors and writes nothing', () => {
  const dir = tmp()
  writeFileSync(join(dir, 'code.tin'), 'agent A { model: "mock", code: true }\nfn main() { print(A("hi")) }\n')
  const r = spawnSync(TIN, ['build', 'code.tin', '--target', 'cloudflare', '-o', 'out'], { cwd: dir, encoding: 'utf8' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /^error\[target-codegen\]/)
  assert.match(r.stderr, /= fix: use --target vercel/)
  assert.deepEqual(readdirSync(dir), ['code.tin'])
})

test('tin deploy without a file or with an unknown target says what to type', () => {
  // no --target means tin.ad (cloud lane); without a file it names both forms
  const r = spawnSync(TIN, ['deploy'], { encoding: 'utf8' })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /tin deploy app.tin[\s\S]*--target cloudflare\|vercel/)
  const dir = tmp()
  writeFileSync(join(dir, 'x.tin'), 'fn main() {}\n')
  assert.match(spawnSync(TIN, ['build', 'x.tin', '--target', 'heroku'], { cwd: dir, encoding: 'utf8' }).stderr, /targets: js, wasi, server, cloudflare/)
})

function fakeIO(env: Record<string, string>, answers: Record<string, string> = {}, confirm: boolean | 'no-terminal' = true) {
  const calls: { cmd: string; args: string[]; stdin?: string }[] = []
  const asked: string[] = []
  const io: DeployIO = {
    log: () => {},
    confirm: async (q) => (asked.push(q), confirm === 'no-terminal' ? undefined : confirm),
    env: (n) => env[n],
    askSecret: async (n) => answers[n],
    run: (cmd, args, o) => {
      calls.push({ cmd, args, stdin: o.stdin })
      if (args.includes('deploy')) return { status: 0, stdout: 'Deployed\n  https://tin-hello.someone.workers.dev\n', stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    },
  }
  return { io, calls, asked }
}

test('cloudflare deploy: secrets go to wrangler secret bulk on stdin, never in argv', async () => {
  const dir = tmp()
  const r = buildTarget('hello.tin', SERVED, 'cloudflare', dir)
  assert.ok(r.ok)
  const { io, calls } = fakeIO({ AWS_BEARER_TOKEN_BEDROCK: KEY, TIN_WRANGLER: '/bin/wrangler' })
  const d = await deploy(dir, r.manifest, 'cloudflare', io)
  assert.deepEqual(d, { ok: true, url: 'https://tin-hello.someone.workers.dev' })
  assert.deepEqual(calls.map((c) => c.args.join(' ')), ['whoami', 'deploy', 'secret bulk'])
  assert.deepEqual(JSON.parse(calls[2].stdin!), { AWS_BEARER_TOKEN_BEDROCK: KEY })
  for (const c of calls) assert.ok(!c.args.join(' ').includes(KEY))
})

test('vercel deploy: each secret is added as sensitive production env on stdin', async () => {
  const dir = tmp()
  const r = buildTarget('hello.tin', SERVED, 'vercel', dir)
  assert.ok(r.ok)
  const { io, calls } = fakeIO({ TIN_VERCEL: '/bin/vercel' }, { AWS_BEARER_TOKEN_BEDROCK: KEY })
  const d = await deploy(dir, r.manifest, 'vercel', io)
  assert.equal(d.ok, true)
  const add = calls.find((c) => c.args[0] === 'env' && c.args[1] === 'add')!
  assert.deepEqual(add.args, ['env', 'add', 'AWS_BEARER_TOKEN_BEDROCK', 'production', '--sensitive'])
  assert.equal(add.stdin, KEY)
  for (const c of calls) assert.ok(!c.args.join(' ').includes(KEY))
  assert.deepEqual(calls.find((c) => c.args[0] === 'link')!.args, ['link', '--yes', '--project', 'tin-hello'])
})

test('vercel deploy: the public production alias is reported, and VERCEL_SCOPE picks the team', async () => {
  const dir = tmp()
  const r = buildTarget('hello.tin', 'fn main() { print("hi") }\n', 'vercel', dir)
  assert.ok(r.ok)
  const { io, calls } = fakeIO({ TIN_VERCEL: '/bin/vercel', VERCEL_SCOPE: 'my-team' })
  io.run = (cmd, args, o) => {
    calls.push({ cmd, args, stdin: o.stdin })
    return args[0] === 'deploy' ? { status: 0, stdout: 'https://tin-hello-1o19jro59-my-team.vercel.app\n', stderr: 'Aliased   https://tin-hello.vercel.app\n' } : { status: 0, stdout: '', stderr: '' }
  }
  assert.deepEqual(await deploy(dir, r.manifest, 'vercel', io), { ok: true, url: 'https://tin-hello.vercel.app' })
  for (const c of calls.filter((c) => c.args[0] !== 'whoami')) assert.deepEqual(c.args.slice(-2), ['--scope', 'my-team'])
})

test('secrets: the environment first, an or-set counts, a missing one stops the deploy', async () => {
  const dir = tmp()
  const r = buildTarget('hello.tin', SERVED, 'cloudflare', dir)
  assert.ok(r.ok)
  const allowed = fakeIO({ AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b' }).io
  allowed.allowAccessKeys = true
  assert.deepEqual(await collectSecrets(r.manifest, allowed), { values: { AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b' }, missing: [], skipped: [] })
  const { io, calls } = fakeIO({ TIN_WRANGLER: '/bin/wrangler' })
  const d = await deploy(dir, r.manifest, 'cloudflare', io)
  assert.equal(d.ok, false)
  assert.match(d.message!, /missing secret: AWS_BEARER_TOKEN_BEDROCK/)
  assert.equal(calls.length, 0)
})

test('B5: long-lived AWS access keys in the environment are never uploaded unless --allow-access-keys', async () => {
  const dir = tmp()
  const r = buildTarget('hello.tin', SERVED, 'cloudflare', dir)
  assert.ok(r.ok)
  const { io, calls } = fakeIO({ TIN_WRANGLER: '/bin/wrangler', AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE', AWS_SECRET_ACCESS_KEY: 'admin-secret' })
  const d = await deploy(dir, r.manifest, 'cloudflare', io)
  assert.equal(d.ok, false)
  assert.match(d.message!, /missing secret: AWS_BEARER_TOKEN_BEDROCK \(AWS_ACCESS_KEY_ID \+ AWS_SECRET_ACCESS_KEY are in your environment but not used/)
  assert.match(d.message!, /--allow-access-keys/)
  assert.equal(calls.length, 0)
  // a prompt answer for the scoped key is used instead
  const asked = fakeIO({ TIN_WRANGLER: '/bin/wrangler', AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE', AWS_SECRET_ACCESS_KEY: 'admin-secret' }, { AWS_BEARER_TOKEN_BEDROCK: 'scoped' })
  assert.equal((await deploy(dir, r.manifest, 'cloudflare', asked.io)).ok, true)
  assert.deepEqual(JSON.parse(asked.calls.find((c) => c.args[0] === 'secret')!.stdin!), { AWS_BEARER_TOKEN_BEDROCK: 'scoped' })
})

test('B5: tin deploy names every secret and the platform, and asks before uploading', async () => {
  const dir = tmp()
  const r = buildTarget('hello.tin', SERVED, 'cloudflare', dir)
  assert.ok(r.ok)
  const no = fakeIO({ TIN_WRANGLER: '/bin/wrangler', AWS_BEARER_TOKEN_BEDROCK: KEY }, {}, false)
  assert.deepEqual(await deploy(dir, r.manifest, 'cloudflare', no.io), { ok: false, message: 'stopped: nothing was uploaded' })
  assert.deepEqual(no.asked, ['upload AWS_BEARER_TOKEN_BEDROCK to Cloudflare Workers (Worker secrets)?'])
  assert.equal(no.calls.length, 0)
  const tty = fakeIO({ TIN_WRANGLER: '/bin/wrangler', AWS_BEARER_TOKEN_BEDROCK: KEY }, {}, 'no-terminal')
  const d = await deploy(dir, r.manifest, 'cloudflare', tty.io)
  assert.match(d.message!, /no terminal to ask: pass --yes/)
  const yes = fakeIO({ TIN_WRANGLER: '/bin/wrangler', AWS_BEARER_TOKEN_BEDROCK: KEY }, {}, false)
  yes.io.yes = true
  assert.equal((await deploy(dir, r.manifest, 'cloudflare', yes.io)).ok, true)
  assert.deepEqual(yes.asked, [])
})

test('tin new --template hello-agent: tests pass, and it builds for every server target with no secrets needed', () => {
  const root = tmp()
  execFileSync(TIN, ['new', 'hello', '--template', 'hello-agent'], { cwd: root })
  const dir = join(root, 'hello')
  execFileSync(TIN, ['test', 'main.tin'], { cwd: dir })
  for (const t of ['cloudflare', 'vercel', 'cloudrun', 'azure', 'lambda'] as const) {
    const r = buildTarget(join(dir, 'main.tin'), readFileSync(join(dir, 'main.tin'), 'utf8'), t, join(dir, 'deploy', t))
    assert.ok(r.ok, t)
    // the models named in the comments are not secrets it needs; the project is named after its folder
    assert.deepEqual(r.ok && [r.manifest.name, r.manifest.secrets], ['hello', []], t)
  }
  assert.match(readFileSync(join(dir, '.gitignore'), 'utf8'), /^\.env$/m)
})

test('--repo puts the platform button in DEPLOY.md, pointing at the build folder', () => {
  const root = tmp()
  execFileSync(TIN, ['new', 'hello', '--template', 'hello-agent'], { cwd: root })
  const dir = join(root, 'hello')
  const repo = 'https://github.com/someone/hello'
  const deployMd = (t: string) => {
    execFileSync(TIN, ['build', 'main.tin', '--target', t, '-o', `deploy/${t}`, '--repo', repo], { cwd: dir })
    return readFileSync(join(dir, 'deploy', t, 'DEPLOY.md'), 'utf8')
  }
  assert.ok(deployMd('cloudflare').includes('(https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2Fsomeone%2Fhello%2Ftree%2Fmain%2Fdeploy%2Fcloudflare)'))
  assert.ok(deployMd('vercel').includes('https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fsomeone%2Fhello%2Ftree%2Fmain%2Fdeploy%2Fvercel&project-name=tin-hello'))
  assert.ok(deployMd('cloudrun').includes('https://deploy.cloud.run/?git_repo=https%3A%2F%2Fgithub.com%2Fsomeone%2Fhello&dir=deploy%2Fcloudrun'))
  assert.match(deployMd('lambda'), /No one-click button: a CloudFormation quick-create link needs/)
  const bad = spawnSync(TIN, ['build', 'main.tin', '--target', 'vercel', '--repo', 'gitlab.com/x'], { cwd: dir, encoding: 'utf8' })
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /--repo wants a GitHub URL/)
})

test('--target pages: a static page that runs main() in the browser, keys typed by the visitor', () => {
  const dir = tmp()
  process.env.AWS_BEARER_TOKEN_BEDROCK = KEY
  try {
    const r = buildTarget('hello.tin', SRC, 'pages', dir)
    assert.ok(r.ok)
    assert.deepEqual(readdirSync(dir).sort(), ['.nojekyll', 'DEPLOY.md', 'app.wasm', 'index.html', 'manifest.json', 'page.js', 'tin'])
    const html = readFileSync(join(dir, 'index.html'), 'utf8')
    assert.match(html, /<input name="AWS_BEARER_TOKEN_BEDROCK" type="password" autocomplete="off"/)
    execFileSync(process.execPath, ['--check', join(dir, 'page.js')])
    const page = readFileSync(join(dir, 'page.js'), 'utf8')
    assert.doesNotMatch(page, /localStorage|sessionStorage|location/)
    for (const f of walk(dir)) assert.ok(!readFileSync(f).includes(KEY), f)
  } finally {
    delete process.env.AWS_BEARER_TOKEN_BEDROCK
  }
  const server = spawnSync(TIN, ['build', 'x.tin', '--target', 'pages'], { cwd: (() => { const d = tmp(); writeFileSync(join(d, 'x.tin'), 'agent A { model: "mock", code: true }\nfn main() { print(A("hi")) }\n'); return d })(), encoding: 'utf8' })
  assert.match(server.stderr, /error\[target-codegen\]/)
})

test('a server build: routes, agent endpoints (JSON + SSE) and /mcp from the real handler, served by node.js', async () => {
  const root = tmp()
  execFileSync(TIN, ['new', 'hello', '--template', 'hello-agent'], { cwd: root })
  const dir = join(root, 'hello')
  const r = buildTarget(join(dir, 'main.tin'), readFileSync(join(dir, 'main.tin'), 'utf8'), 'cloudrun', join(dir, 'out'))
  assert.ok(r.ok)
  assert.deepEqual(r.ok && r.manifest.routes.map((x) => `${x.method} ${x.path} ${x.kind}`), ['GET /hello http', 'POST /agents/Greeter agent', 'POST /mcp mcp'])
  assert.deepEqual(r.ok && [r.manifest.server, r.manifest.agents[0].endpoints], [{ name: 'Hello', declared: true, port: 8080 }, { http: '/agents/Greeter', mcp: '/mcp' }])
  const port = String(21000 + (process.pid % 20000))
  const p = (await import('node:child_process')).spawn(process.execPath, ['node.js'], { cwd: join(dir, 'out'), env: { ...process.env, PORT: port } })
  try {
    await new Promise((res) => p.stdout.once('data', res))
    const u = `http://localhost:${port}`
    assert.equal(await (await fetch(`${u}/hello`)).text(), 'hello is up')
    assert.equal((await (await fetch(`${u}/agents/Greeter`, { method: 'POST', body: 'hi' })).json()).text, 'mock: hi')
    const sse = await (await fetch(`${u}/agents/Greeter`, { method: 'POST', body: 'hi', headers: { accept: 'text/event-stream' } })).text()
    assert.match(sse, /^event: text\ndata: \{"text":"mock: hi"\}/)
    assert.match(sse, /event: done/)
  } finally {
    p.kill()
  }
})

test('only the models of agents a request can reach become required secrets', () => {
  const dir = tmp()
  const src = 'agent A { model: "openai:gpt-5.1" }\nagent B { model: "gemini:gemini-3-pro" }\nserver S grants [net.listen, model] { agents: [A] }\n'
  const r = buildTarget(join(dir, 's.tin'), src, 'cloudflare', join(dir, 'out'))
  assert.ok(r.ok)
  assert.deepEqual(r.ok && r.manifest.secrets.map((s) => s.name), ['OPENAI_API_KEY'])
})

// The deploy target matrix, enforced on a real program with a WebSocket voice route
const WSV = `voice agent Concierge { model: "openai-realtime:gpt-realtime-mini" }
agent Support { model: "mock" }
server Api grants [net.listen, model] {
  agents: [Support]
  get "/" (req) => "hi"
  ws "/voice" = Concierge
}
`
test('B11: a server with ws "/voice" builds for cloudflare and cloudrun only; pages refuses any server', () => {
  const expected: Record<string, string[]> = { cloudflare: [], cloudrun: [], vercel: ['target-voice'], azure: ['target-voice'], lambda: ['target-voice'], pages: ['target-http'] }
  for (const [t, codes] of Object.entries(expected)) {
    const r = buildTarget('wsv.tin', WSV, t as never, join(tmp(), 'out'))
    assert.deepEqual(r.ok ? [] : r.errors.map((e) => e.code), codes, t)
  }
})

test("B11: the cloudflare manifest lists the file's listed agents and routes; an agent-only file lists none", () => {
  const r = buildTarget('wsv.tin', WSV, 'cloudflare', join(tmp(), 'out'))
  assert.ok(r.ok)
  assert.deepEqual(r.ok && r.manifest.routes.map((x) => `${x.method} ${x.path} ${x.kind}`), ['GET / http', 'POST /agents/Support agent', 'GET /voice ws', 'POST /mcp mcp'])
  assert.deepEqual(r.ok && r.manifest.agents.map((a) => [a.name, a.voice, a.provider]), [['Concierge', true, 'openai-realtime'], ['Support', false, 'mock']])
  assert.deepEqual(r.ok && [r.manifest.needs.ws, r.manifest.needs.voice], [true, true])
  const only = buildTarget('only.tin', 'agent Hello { model: "mock" }\n', 'cloudflare', join(tmp(), 'out'))
  assert.ok(only.ok)
  assert.deepEqual(only.ok && [only.manifest.server.declared, only.manifest.routes, only.manifest.unlisted, only.note?.startsWith('note: no agent has an endpoint')], [false, [], ['Hello'], true])
})

test('tin build --target server writes the contract folder with no platform files', () => {
  const dir = tmp()
  writeFileSync(join(dir, 'only.tin'), 'agent Hello { model: "mock" }\n')
  execFileSync(TIN, ['build', 'only.tin', '--target', 'server', '-o', 'out'], { cwd: dir })
  assert.deepEqual(readdirSync(join(dir, 'out')).sort(), ['app.wasm', 'manifest.json', 'node.js', 'package.json', 'server.js', 'tin', 'worker.js'])
})
