// The agent CLI in examples/harness/main.tin on the local Tin model, offline: a mock OpenAI-compatible server
// replays a session recorded from the real tin-2b (mlx_lm.server) — a shell call approved, one denied, then a
// question about the first turn — and the test checks what Tin sends: the whole conversation each turn, the
// denial as the tool's result, thinking off, the build the name resolves to.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { compile } from '../src/compiler.ts'
import { instantiate, TinExit } from '../src/runtime.ts'
import { envModels } from '../src/env-models.ts'
import { nodeModels } from '../src/providers.ts'
import { TIN_BUILDS, tinBuild } from '../src/local-model.ts'
import { cannotServe, ensureServer } from '../src/local-model-node.ts'
import { STD_SOURCES } from '../src/std-sources.ts'
import { splitModel } from '../src/model-names.ts'
import { DEFAULT_MODEL } from '../src/fetch-provider.ts'

const root = new URL('..', import.meta.url)
const session = JSON.parse(readFileSync(new URL('fixtures/harness-session.json', import.meta.url), 'utf8')).calls as { request: any; response: string }[]
const example = readFileSync(new URL('examples/harness/main.tin', root), 'utf8')

/** A server that answers /v1/models and replays the recorded chat completions in order. */
async function replayServer(): Promise<{ url: string; seen: any[]; close: () => void }> {
  const seen: any[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    if (req.url === '/v1/models') return res.end(JSON.stringify({ object: 'list', data: [{ id: TIN_BUILDS['2b'] }] }))
    const next = session[seen.length]
    seen.push(JSON.parse(body))
    if (!next) return res.writeHead(500).end('{"error":"no more recorded calls"}')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(next.response)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as any).port
  return { url: `http://127.0.0.1:${port}/v1`, seen, close: () => server.close() }
}

test('harness: three turns on the recorded tin-2b session — history kept, approve y then n, Ctrl-D ends the loop', async () => {
  const srv = await replayServer()
  try {
    const typed = ['What files are in /tmp/harness-demo? Use the shell.', 'Delete /tmp/harness-demo/old.log with the shell.', 'What was the first thing I asked you?']
    const answers = [true, false]
    const ran: string[] = []
    const asked: string[] = []
    let out = ''
    const vars: Record<string, string> = { TIN_LOCAL_URL: srv.url }
    const instance = await instantiate(compile(example, 'main.tin').wasm, {
      write: (t) => (out += t),
      compile,
      input: async (prompt) => {
        out += prompt
        return typed.shift() ?? null
      },
      approve: async (tool, input) => {
        asked.push(`${tool} ${JSON.stringify(input)}`)
        return answers.shift() ?? false
      },
      fs: { exec: (cmd: string, args: string[]) => (ran.push(args.at(-1)!), { status: 0, stdout: new TextEncoder().encode(`ran ${args.at(-1)}\n`), stderr: new Uint8Array() }) } as any,
      models: envModels((n) => vars[n], {}),
      env: (n) => vars[n],
    })
    let code = 0
    try {
      await instance.run()
    } catch (e) {
      if (!(e instanceof TinExit)) throw e
      code = e.code
    }
    assert.equal(code, 0, 'prompt() gives None at Ctrl-D and the loop ends; main returns')
    assert.equal(srv.seen.length, 5)
    assert.deepEqual(asked, ['shell {"command":"ls -la /tmp/harness-demo"}', 'shell {"command":"rm /tmp/harness-demo/old.log"}'])
    assert.deepEqual(ran, ['ls -la /tmp/harness-demo'], 'only the approved command ran')
    // every call carries the whole conversation: 1, 3, 5, 7, 9 messages
    assert.deepEqual(srv.seen.map((r) => r.messages.length), [1, 3, 5, 7, 9])
    for (const r of srv.seen) {
      assert.equal(r.model, TIN_BUILDS['2b'])
      assert.deepEqual(r.chat_template_kwargs, { enable_thinking: false })
      assert.equal(r.tools[0].function.name, 'shell')
      assert.ok(!('max_completion_tokens' in r))
    }
    assert.equal(srv.seen[1].messages[2].role, 'tool')
    assert.match(srv.seen[1].messages[2].content, /^ran ls -la/)
    assert.match(srv.seen[3].messages[6].content, /not approved/i)
    assert.equal(srv.seen[4].messages[0].content, 'What files are in /tmp/harness-demo? Use the shell.')
    assert.match(out, /notes\.txt/)
    assert.match(out, /denied/)
    assert.match(out, /first question was/i)
    assert.equal(out.split('\n# ').length, 5, 'four prompts: three turns and the one Ctrl-D answers')
  } finally {
    srv.close()
  }
})

test('harness: tin run on the example through the CLI, a running server reused (no spawn), --yes approves', async () => {
  const srv = await replayServer()
  try {
    const turns = 'What files are in /tmp/harness-demo? Use the shell.\nDelete /tmp/harness-demo/old.log with the shell.\nWhat was the first thing I asked you?\n'
    // async: the replay server lives in this process
    const child = spawn(process.execPath, ['src/cli.ts', 'run', '--yes', 'examples/harness/main.tin'], { cwd: root, env: { ...process.env, TIN_LOCAL_URL: srv.url, TIN_MODEL: '' } })
    const r = { stdout: '', stderr: '', status: -1 as number | null }
    child.stdout.on('data', (d) => (r.stdout += d))
    child.stderr.on('data', (d) => (r.stderr += d))
    child.stdin.end(turns)
    r.status = await new Promise((done) => child.on('close', done))
    assert.equal(r.status, 0, r.stderr)
    assert.doesNotMatch(r.stderr, /starting the Tin model/)
    assert.match(r.stdout, /first question was/i)
    assert.equal(srv.seen.length, 5)
  } finally {
    srv.close()
  }
})

test('tin model names: tin = tin:2b, sizes map to builds, TIN_LOCAL_MODEL overrides, unknown sizes say which exist', () => {
  assert.equal(DEFAULT_MODEL, 'tin')
  assert.deepEqual(splitModel('tin'), { provider: 'tin', model: '' })
  assert.deepEqual(splitModel('tin:0.8b'), { provider: 'tin', model: '0.8b' })
  const none = () => undefined
  assert.equal(tinBuild('', none), TIN_BUILDS['2b'])
  assert.equal(tinBuild('4B', none), TIN_BUILDS['4b'])
  assert.equal(tinBuild('2b', (n) => (n === 'TIN_LOCAL_MODEL' ? '/models/mine' : undefined)), '/models/mine')
  assert.throws(() => tinBuild('7b', none), /use tin:2b, tin:0\.8b, tin:4b/)
  // an agent with no model: and no TIN_MODEL gets the local Tin model
  const m = envModels(none, {})('')
  assert.equal(m?.model, TIN_BUILDS['2b'])
  // WASI/native resolve the same names to the same builds (std/models/route.tin)
  const route = STD_SOURCES['std/models/route.tin']
  for (const [size, build] of Object.entries(TIN_BUILDS)) assert.ok(route.includes(`size == "${size}" { "${build}" }`), `route.tin maps ${size} to ${build}`)
  assert.match(route, /__env_or\("TIN_MODEL", "tin"\)/)
})

test('local model errors name the fix: not Apple silicon, a TIN_LOCAL_URL nobody answers', async () => {
  assert.match(cannotServe(() => undefined, 'linux', 'x64')!, /Apple silicon[\s\S]*TIN_LOCAL_URL/)
  await assert.rejects(ensureServer((n) => (n === 'TIN_LOCAL_URL' ? 'http://127.0.0.1:9/v1' : undefined), TIN_BUILDS['2b']), /no model server answers at TIN_LOCAL_URL=http:\/\/127\.0\.0\.1:9\/v1[\s\S]*fix:/)
  // nodeModels sends tin names to the local server too
  assert.equal(nodeModels(() => undefined)('tin:0.8b')?.model, TIN_BUILDS['0.8b'])
})

test('tin model ls lists the three sizes and the server state', () => {
  const out = execFileSync(process.execPath, ['src/cli.ts', 'model', 'ls'], { cwd: root, encoding: 'utf8', env: { ...process.env, TIN_LOCAL_URL: 'http://127.0.0.1:9/v1', HF_HUB_CACHE: '/nonexistent' } })
  for (const b of Object.values(TIN_BUILDS)) assert.match(out, new RegExp(`${b.replace('.', '\\.')}\\s+not downloaded`))
  assert.match(out, /server: not running/)
})

test('Ctrl-C (RuntimeOptions.interrupt) stops one turn: the call answers "", the conversation is as before, the next turn runs', async () => {
  const seen: number[] = []
  let calls = 0
  const models = () => ({
    model: 'm',
    chat: (req: any) => {
      seen.push(req.messages.length)
      // the first reply never comes; the second does
      return ++calls === 1 ? new Promise<never>(() => {}) : Promise.resolve({ content: [{ type: 'text', text: 'ok' }], stop: 'end', inputTokens: 1, outputTokens: 1 } as any)
    },
  })
  let stops = 0
  const interrupt = () => {
    const first = ++stops === 1
    return { stopped: first ? new Promise<void>((r) => setTimeout(r, 20)) : new Promise<void>(() => {}), done: () => {} }
  }
  let out = ''
  const src = 'agent A { model: "m" }\nfn main() {\n  print("[" + A("slow") + "]")\n  print(A("again"))\n  match A.try("third") { Ok(t) => print(t), Err(e) => print("err") }\n}\n'
  const instance = await instantiate(compile(src, 't.tin').wasm, { write: (t) => (out += t), compile, models: models as any, interrupt })
  await instance.run()
  assert.equal(out, '[]\nok\nok\n')
  assert.deepEqual(seen, [1, 1, 3], 'the stopped question left no trace in the conversation')
})

test('tin new --template harness writes examples/harness/main.tin', async () => {
  const { HARNESS, scaffold } = await import('../src/scaffold.ts')
  assert.equal(HARNESS, example)
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = join(mkdtempSync(join(tmpdir(), 'tin-harness-')), 'mycli')
  scaffold(dir, 'harness')
  assert.equal(readFileSync(join(dir, 'main.tin'), 'utf8'), example)
})

test('tin run with the default model and no server at TIN_LOCAL_URL: `error:` with the fix, exit 1, no backtrace', () => {
  const r = execFileSync(process.execPath, ['-e', `
    const { spawnSync } = require('node:child_process')
    const r = spawnSync(process.execPath, ['src/cli.ts', 'run', 'examples/harness/main.tin'], { input: 'hi\\n', encoding: 'utf8', env: { ...process.env, TIN_MODEL: '', TIN_LOCAL_URL: 'http://127.0.0.1:9/v1' } })
    process.stdout.write(JSON.stringify({ status: r.status, stderr: r.stderr }))`], { cwd: root, encoding: 'utf8' })
  const { status, stderr } = JSON.parse(r)
  assert.equal(status, 1)
  assert.match(stderr, /error: Tin: model call failed: no model server answers at TIN_LOCAL_URL=http:\/\/127\.0\.0\.1:9\/v1[\s\S]*fix:/)
  assert.doesNotMatch(stderr, /panic|in main/)
})
