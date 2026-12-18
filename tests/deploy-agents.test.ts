// A build (tin build for any target, tin deploy to tin.ad or a platform; tinc the same) gives endpoints only to the
// agents a server lists in `agents: [...]`: nothing is reachable by default. The local development server (tin serve,
// tinc serve) keeps giving every agent endpoints without the list.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { createHandler } from '../src/serve.ts'
import { buildTarget } from '../src/deploy-build.ts'
import { buildForCloud } from '../src/cloud-cli.ts'
import { readMeta } from '../src/runtime.ts'
import { nativeAvailable } from '../src/native.ts'
import { formatTargetErrors } from '../src/deploy.ts'

const tin = join(fileURLToPath(new URL('..', import.meta.url)), 'bin/tin')
const tmp = () => mkdtempSync(join(tmpdir(), 'tin-deploy-agents-'))
const write = (src: string) => {
  const file = join(tmp(), 'a.tin')
  writeFileSync(file, src)
  return file
}

const AGENTS = `agent Public { model: "mock" }
agent Internal { model: "mock" }
agent Chat { model: "mock" }
`
const LISTED = `${AGENTS}server Api grants [net.listen, model] {
  agents: [Public]
  get "/x" => "x"
  ws "/chat" = Chat
}
`
const UNLISTED = `${AGENTS}server Api grants [net.listen, model] {
  get "/ask" (req) => Internal(req.query.getOr("q", "hi"))
  ws "/chat" = Chat
}
`

const built = (src: string) => {
  const dir = join(tmp(), 'out')
  const r = buildTarget('app.tin', src, 'cloudrun', dir)
  assert.ok(r.ok, r.ok ? '' : formatTargetErrors('app.tin', 'cloudrun', r.errors))
  const handler = createHandler({ wasm: new WebAssembly.Module(readFileSync(join(dir, 'app.wasm'))), log: () => {} })
  return { r, handler }
}
const served = (src: string) => createHandler({ wasm: new WebAssembly.Module(compile(src, 'app.tin', { serve: true }).wasm as BufferSource), log: () => {} })
type Handler = ReturnType<typeof served>
const post = (h: Handler, path: string, body: unknown = 'hi') => h.fetch(new Request('http://x' + path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }))
const upgrade = (h: Handler, path: string) => h.wants(new Request('http://x' + path, { headers: { upgrade: 'websocket' } }))
/** The tools /mcp lists; none where there is no /mcp at all (404), which is what a server with nothing to offer answers. */
const mcpNames = async (h: Handler) => {
  const r = await post(h, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  if (r.status === 404) return []
  const names = ((await r.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name)
  assert.ok(names.length, '/mcp answers only where it has a tool')
  return names
}

test('a deployed build serves the listed agent and nothing else', async () => {
  const { r, handler: h } = built(LISTED)
  assert.equal((await post(h, '/agents/Public')).status, 200)
  for (const name of ['Internal', 'Chat']) {
    assert.equal((await post(h, `/agents/${name}`)).status, 404, name)
    assert.equal(upgrade(h, `/agents/${name}/ws`), false, name)
    const call = (await (await post(h, '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: { prompt: 'hi' } } })).json()) as { error?: { message: string } }
    assert.match(call.error!.message, /unknown tool/)
  }
  assert.equal(upgrade(h, '/agents/Public/ws'), true)
  // the ws route the program wrote still reaches its agent
  assert.equal(upgrade(h, '/chat'), true)
  assert.deepEqual(await mcpNames(h), ['Public'])
  const index = (await (await h.fetch(new Request('http://x/'))).json()) as { agents: { name: string }[] }
  assert.deepEqual(index.agents.map((a) => a.name), ['Public'])
  const m = r.ok ? r.manifest : undefined!
  assert.deepEqual(m.routes.map((x) => `${x.method} ${x.path}`), ['GET /x', 'POST /agents/Public', 'GET /chat', 'POST /mcp'])
  assert.deepEqual(m.agents.map((a) => [a.name, a.endpoints.http]), [['Public', '/agents/Public'], ['Chat', undefined]])
  assert.deepEqual(m.unlisted, ['Internal', 'Chat'])
})

test('without agents: [...], a deployed build has no agent endpoints; its routes still ask agents', async () => {
  const { r, handler: h } = built(UNLISTED)
  for (const name of ['Public', 'Internal', 'Chat']) {
    assert.equal((await post(h, `/agents/${name}`)).status, 404, name)
    assert.equal(upgrade(h, `/agents/${name}/ws`), false, name)
  }
  assert.deepEqual(await mcpNames(h), [])
  assert.equal(await (await h.fetch(new Request('http://x/ask?q=yo'))).text(), 'mock: yo')
  assert.equal(upgrade(h, '/chat'), true)
  assert.deepEqual(r.ok && r.manifest.routes.map((x) => x.kind), ['http', 'ws'])
})

test('tin serve is unchanged: every agent has endpoints without the list', async () => {
  const h = served(UNLISTED)
  for (const name of ['Public', 'Internal', 'Chat']) assert.equal((await post(h, `/agents/${name}`)).status, 200, name)
  assert.deepEqual(await mcpNames(h), ['Public', 'Internal', 'Chat'])
  const listed = served(LISTED)
  assert.equal((await post(listed, '/agents/Chat')).status, 200, 'a ws route agent keeps its endpoints under tin serve')
  assert.equal((await post(listed, '/agents/Internal')).status, 404)
  const bare = served(AGENTS)
  assert.equal((await post(bare, '/agents/Internal')).status, 200)
})

const NOTE = /^note: no agent has an endpoint in this build: a build exposes only the agents a server lists, e\.g\. `server App grants \[net\.listen, model\] \{ agents: \[Hello, Other\] \}` \(tin serve exposes all\)$/m
const BARE = 'agent Hello { model: "mock" }\nagent Other { model: "mock" }\nfn main() { print(Hello("hi")) }\n'
// builds read nothing from HOME but --native's tools; a deploy gets an empty HOME, so no real key or login is near it
const run = (dir: string, ...args: string[]) => spawnSync(tin, args, { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: args[0] === 'deploy' ? dir : process.env.HOME } })

test('an agent file with no server is built with no endpoint and one line says what to add; it is not deployed to a platform', async () => {
  const { r, handler: h } = built(BARE)
  assert.deepEqual(r.ok && [r.manifest.server.declared, r.manifest.routes, r.manifest.agents, r.manifest.unlisted, r.manifest.secrets], [false, [], [], ['Hello', 'Other'], []])
  for (const name of ['Hello', 'Other']) assert.equal((await post(h, `/agents/${name}`)).status, 404, name)
  assert.deepEqual(await mcpNames(h), [])
  const dir = tmp()
  writeFileSync(join(dir, 'only.tin'), BARE)
  for (const target of ['cloudflare', 'server']) {
    const b = run(dir, 'build', 'only.tin', '--target', target, '-o', `out-${target}`)
    assert.equal(b.status, 0, b.stderr)
    assert.match(b.stderr, NOTE)
    assert.equal(b.stderr.trim().split('\n').length, 1, b.stderr)
    assert.doesNotMatch(b.stdout, /no endpoint for/)
  }
  const d = run(dir, 'deploy', 'only.tin', '--target', 'cloudflare', '--yes')
  assert.equal(d.status, 1)
  assert.match(d.stderr, /error\[target-agents\]: this build answers nothing/)
  assert.match(d.stderr, /server App grants \[net\.listen, model\] \{ agents: \[Hello, Other\] \}/)
  assert.doesNotMatch(d.stdout, /deploying/)
  const fixed = built(`${BARE}server App grants [net.listen, model] { agents: [Hello] }\n`)
  assert.equal((await post(fixed.handler, '/agents/Hello')).status, 200)
  assert.equal(fixed.r.ok && fixed.r.note, undefined)
})

test('a platform build says which agents have no endpoint', () => {
  const dir = tmp()
  writeFileSync(join(dir, 'a.tin'), LISTED)
  const r = run(dir, 'build', 'a.tin', '--target', 'cloudflare')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /no endpoint for: Internal, Chat \(a build serves the agents listed in `agents: \[\.\.\.\]`\)/)
  const s = run(dir, 'build', 'a.tin', '--target', 'server', '-o', 'out')
  assert.equal(s.status, 0, s.stderr)
  assert.match(s.stdout, /no endpoint for: Internal, Chat/)
})

test('the note names the declared server, and a ws route counts as an endpoint', () => {
  const noList = `${AGENTS}server Api grants [net.listen, model] {\n  get "/ask" (req) => Internal("hi")\n}\n`
  assert.equal(buildForCloud(write(noList), noList).ok && (buildForCloud(write(noList), noList) as { note?: string }).note, 'note: no agent has an endpoint in this build: a build exposes only the agents a server lists, add `agents: [Public, Internal, Chat]` to server Api (tin serve exposes all)')
  for (const src of [UNLISTED, LISTED]) assert.equal((buildForCloud(write(src), src) as { note?: string }).note, undefined)
})

const NOTHING = (file: string, fix: string) => `error[target-agents]: this build answers nothing: a build gives endpoints only to the agents a server lists in \`agents: [...]\` (tin serve gives them to every agent)\n  --> ${file} (tin.ad, which runs on Cloudflare Workers)\n  = fix: ${fix} (list only the agents anyone who can reach the server may ask)`

test('tin deploy to tin.ad refuses a server with agents that would answer nothing, as tin deploy --target does', () => {
  const bare = write(BARE)
  assert.deepEqual(buildForCloud(bare, BARE), { ok: false, message: NOTHING(bare, 'add a server that lists them: `server App grants [net.listen, model] { agents: [Hello, Other] }`') })
  const none = `${AGENTS}server Api grants [net.listen, model] {\n  agents: []\n}\n`
  const file = write(none)
  assert.deepEqual(buildForCloud(file, none), { ok: false, message: NOTHING(file, 'add `agents: [Public, Internal, Chat]` to server Api') })
  // a route, a ws route, a served tool or a listed agent is something to answer
  for (const more of ['  get "/x" => "x"\n', '  ws "/c" = Chat\n', '  tools: [add]\n', '  agents: [Public]\n']) {
    const src = `/// Add.\ntool fn add(a: int, b: int): int => a + b\n${AGENTS}server Api grants [net.listen, model] {\n${more}}\n`
    const b = buildForCloud(write(src), src)
    assert.ok(b.ok, b.ok ? '' : `${more}: ${b.message}`)
  }
})

test('/mcp is 404 on a server with no tool to offer, and lists the served tools where it has some but no agent is listed', async () => {
  const none = served(`${AGENTS}server Api grants [net.listen, model] {\n  agents: []\n  get "/x" => "x"\n}\n`)
  for (const method of ['GET', 'POST', 'DELETE']) assert.equal((await none.fetch(new Request('http://x/mcp', { method }))).status, 404, method)
  assert.equal(((await (await none.fetch(new Request('http://x/'))).json()) as { mcp?: string }).mcp, undefined)
  const tools = served(`/// Add.\ntool fn add(a: int, b: int): int => a + b\n${AGENTS}server Api grants [net.listen, model] {\n  agents: []\n  tools: [add]\n}\n`)
  assert.deepEqual(await mcpNames(tools), ['add'])
})

test('tin deploy to tin.ad builds the same way: only listed agents, in the manifest and in the module', async () => {
  for (const [src, agents] of [[LISTED, ['Public']], [UNLISTED, []]] as const) {
    const b = buildForCloud(write(src), src)
    assert.ok(b.ok, b.ok ? '' : b.message)
    if (!b.ok) continue
    assert.deepEqual(b.manifest.agents.map((a) => a.name), agents)
    assert.deepEqual(b.manifest.routes.filter((r) => r.kind === 'agent').map((r) => r.agent), agents)
    // the module itself lists only those, so any host of it exposes no other
    const server = readMeta(new WebAssembly.Module(b.wasm as BufferSource)).server!
    assert.deepEqual(server.agents, agents)
    assert.equal(b.note, undefined)
    assert.equal(b.manifest.server.declared, true)
  }
})

test('tin build (a module for a JavaScript host): the module lists only the listed agents, or is marked when it has no server', async () => {
  const main = 'fn main() { print("up") }\n'
  const build = (src: string) => {
    const dir = tmp()
    writeFileSync(join(dir, 'a.tin'), src)
    const b = run(dir, 'build', 'a.tin', '-o', 'a.wasm')
    assert.equal(b.status, 0, b.stderr)
    const wasm = new WebAssembly.Module(readFileSync(join(dir, 'a.wasm')))
    return { stderr: b.stderr, meta: readMeta(wasm), handler: createHandler({ wasm, log: () => {} }) }
  }
  const listed = build(LISTED + main)
  assert.deepEqual(listed.meta.server!.agents, ['Public'])
  const none = build(`${AGENTS}server Api grants [net.listen, model] {\n  get "/x" => "x"\n}\n${main}`)
  assert.deepEqual(none.meta.server!.agents, [])
  assert.match(none.stderr, /^note: no agent has an endpoint in this build: .*add `agents: \[Public, Internal, Chat\]` to server Api/m)
  const bare = build(BARE)
  assert.deepEqual([bare.meta.server, bare.meta.deployed], [undefined, true])
  assert.equal((await post(bare.handler, '/agents/Hello')).status, 404)
})

const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), '/opt/homebrew/bin/wasmtime', '/usr/local/bin/wasmtime'].find((p) => existsSync(p))
const NOWS = `agent Public { model: "mock" }
agent Internal { model: "mock" }
server Api grants [net.listen, model] {
  agents: [Public]
  get "/x" => "x"
}
`
const hosts: [string, string[], string | false, (out: string, port: number) => [string, string[]]][] = [
  ['wasi', ['--target', 'wasi'], !wasmtime && 'needs wasmtime', (out, port) => [wasmtime!, ['serve', '--addr', `127.0.0.1:${port}`, '-S', 'cli', out]]],
  ['native', ['--native'], !nativeAvailable() && 'needs wasm2c and a C compiler', (out) => [out, []]],
]
for (const [what, flags, skip, command] of hosts) {
  test(`tin build ${flags.join(' ')}: the server answers only for the listed agent, and an agent-only file for none`, { skip }, async () => {
    for (const [src, open] of [[NOWS, ['Public']], [NOWS.replace('  agents: [Public]\n', ''), []], [BARE.replace('fn main() { print(Hello("hi")) }\n', ''), []]] as const) {
      const dir = tmp()
      writeFileSync(join(dir, 'a.tin'), src)
      const out = join(dir, what === 'native' ? 'a.out' : 'a.wasm')
      const b = run(dir, 'build', ...flags, 'a.tin', '-o', out)
      assert.equal(b.status, 0, b.stderr)
      assert.equal(/^note: no agent has an endpoint/m.test(b.stderr), !open.length, b.stderr)
      const port = 23000 + Math.floor(Math.random() * 20000)
      const [cmd, args] = command(out, port)
      const p = spawn(cmd, args, { env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port) }, stdio: 'ignore' })
      try {
        const base = `http://127.0.0.1:${port}`
        for (let i = 0; i < 200; i++) {
          if (await fetch(`${base}/healthz`).then((r) => r.ok, () => false)) break
          await new Promise((r) => setTimeout(r, 50))
        }
        const names = ['Public', 'Internal', 'Hello', 'Other'].filter((n) => src.includes(`agent ${n} `))
        for (const name of names) {
          const r = await fetch(`${base}/agents/${name}`, { method: 'POST', body: 'hi' })
          assert.equal(r.status, (open as readonly string[]).includes(name) ? 200 : 404, `${name} in ${src}`)
        }
        const mcp = await fetch(`${base}/mcp`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
        // with nothing to offer, these hosts have no /mcp at all (src/wasi-endpoints.ts), as with `agents: []` before
        if (!open.length) assert.equal(mcp.status, 404, src)
        else assert.deepEqual(((await mcp.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name), open)
      } finally {
        p.kill()
      }
    }
  })
}

test('a new hello-agent project lists its agent, so it deploys as before', async () => {
  const root = tmp()
  assert.equal(spawnSync(tin, ['new', 'hello', '--template', 'hello-agent'], { cwd: root }).status, 0)
  const src = readFileSync(join(root, 'hello', 'main.tin'), 'utf8')
  const { handler: h } = built(src)
  assert.equal((await post(h, '/agents/Greeter')).status, 200)
})

test('tin new: the default and hello-agent projects deploy as they are; the harness, whose agent has a shell, is refused with what to add', async () => {
  // a stand-in for tin.ad on 127.0.0.1 that records what is uploaded and accepts nothing (a dry deploy)
  const sent: { url: string; agents: string[] }[] = []
  const api = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      sent.push({ url: `${req.method} ${req.url}`, agents: JSON.parse(body || '{}').manifest?.agents.map((a: { name: string }) => a.name) })
      res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"dry run"}')
    })
  })
  await new Promise<void>((ok) => api.listen(0, '127.0.0.1', () => ok()))
  try {
    const home = tmp()
    // an empty HOME and no keys: nothing of this machine's login is near it
    const env = { PATH: process.env.PATH, HOME: home, TIN_API: `http://127.0.0.1:${(api.address() as { port: number }).port}` }
    const deploy = (dir: string) => new Promise<{ status: number; err: string }>((done) => execFile(tin, ['deploy', 'main.tin', '--yes'], { cwd: dir, env }, (e, _out, err) => done({ status: e ? Number(e.code) : 0, err })))
    for (const [template, agent] of [['agent', 'Helper'], ['hello-agent', 'Greeter'], ['harness', undefined]] as const) {
      assert.equal(spawnSync(tin, ['new', template, '--template', template], { cwd: home, env }).status, 0, template)
      const src = readFileSync(join(home, template, 'main.tin'), 'utf8')
      sent.length = 0
      const r = await deploy(join(home, template))
      assert.equal(r.status, 1, r.err)
      if (agent) {
        // built, and only the listed agent goes up
        assert.deepEqual(sent, [{ url: 'POST /v1/deployments', agents: [agent] }], r.err)
        assert.match(r.err, /dry run/)
        assert.match(src, /^\/\/ Listed here, \w+ can be asked by anyone who can reach the app once it is served or deployed\.\nserver /m)
      } else {
        assert.deepEqual(sent, [], 'nothing is uploaded')
        assert.match(r.err, /^error\[target-agents\]: this build answers nothing: [^\n]*\n  --> main\.tin \(tin\.ad[^\n]*\n  = fix: add a server that lists them: `server App grants \[net\.listen, model\] \{ agents: \[\w+\] \}`/)
        assert.doesNotMatch(src, /^server /m)
      }
    }
  } finally {
    api.close()
  }
})

// the shape the docs give a program that is also deployed: a main, and a server listing the agent
const MAIN_AND_SERVER = `${BARE.replace('fn main() { print(Hello("hi")) }\n', '')}server App grants [net.listen, model] { agents: [Hello] }\nfn main() { print(Hello("hi")) }\n`
for (const [what, flags, skip, command] of hosts) {
  test(`tin build ${flags.join(' ')}: a program with a main and a server that lists its agent builds, and runs its main`, { skip }, () => {
    const dir = tmp()
    writeFileSync(join(dir, 'a.tin'), MAIN_AND_SERVER)
    const out = join(dir, what === 'native' ? 'a.out' : 'a.wasm')
    const b = run(dir, 'build', ...flags, 'a.tin', '-o', out)
    assert.equal(b.status, 0, b.stderr)
    const [cmd, args] = what === 'native' ? command(out, 0) : [wasmtime!, ['run', out]]
    const p = spawnSync(cmd, args, { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, TIN_MESH_SCOUTING: 'off' } })
    assert.deepEqual([p.status, p.stdout], [0, 'mock: hi\n'], p.stderr)
  })
}
