// Where two rules about a reply meet: calls that share an id get ids of their own (audit S4), and a call whose
// arguments are not JSON is answered with an error and never run (B25). Of two calls under one id, exactly the one with
// readable arguments runs, whichever comes first; a typed answer that is not JSON is refused and asked for again. tin
// run, a native executable and WASI behave the same. The model is a server on 127.0.0.1.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { findWasm2c } from '../src/native.ts'

const run = promisify(execFile)
const tin = fileURLToPath(new URL('../bin/tin', import.meta.url))
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)

// (every parameter is optional: arguments read as {} would run it, and say "nothing")
const PROGRAM = `/// Delete something.
tool fn wipe(target: Option<string>): string {
  print("WIPED {target.or("nothing")}")
  "wiped"
}
agent A { model: "openai:shared", tools: [wipe] }
agent Count { model: "openai:typed" }
fn main() {
  print(A("[good-first]"))
  A.reset()
  print(A("[bad-first]"))
  let n: int = Count("how many")
  print("count {n}")
}
`

type Sent = { messages: any[] }
async function server(): Promise<{ url: string; server: Server; seen: Sent[] }> {
  const seen: Sent[] = []
  const s = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const j = JSON.parse(body)
      seen.push(j)
      const turn = j.messages.filter((m: any) => m.role === 'assistant').length
      const asked = JSON.stringify(j.messages)
      const call = (index: number, id: string, name: string, args: string) => ({ index, id, type: 'function', function: { name, arguments: args } })
      const good = '{"target":"a"}', bad = '{oops'
      let delta: object = { content: 'done' }
      if (j.model === 'shared' && turn === 0) {
        const args = asked.includes('[good-first]') ? [good, bad] : [bad, good]
        delta = { tool_calls: args.map((a, i) => call(i, 'dup', 'wipe', a)) }
      }
      if (j.model === 'typed') delta = turn === 0 ? { tool_calls: [call(0, 'n1', 'answer', bad)] } : { tool_calls: [call(0, 'n2', 'answer', '{"value":7}')] }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' in delta ? 'tool_calls' : 'stop' }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } })}\n\ndata: [DONE]\n\n`)
    })
  })
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', () => ok()))
  return { url: `http://127.0.0.1:${(s.address() as { port: number }).port}/v1`, server: s, seen }
}

function check(out: string, seen: Sent[]) {
  assert.equal(out, 'WIPED a\ndone\nWIPED a\ndone\ncount 7\n')
  // what went back after each pair: two ids, a result for each, the unreadable one an error that did not run
  const after = seen.filter((r: any) => r.model === 'shared' && r.messages.some((m: any) => m.role === 'tool'))
  assert.equal(after.length, 2)
  for (const [i, r] of after.entries()) {
    const calls = r.messages.find((m) => m.tool_calls).tool_calls
    const results = r.messages.filter((m) => m.role === 'tool')
    assert.deepEqual(calls.map((c: any) => c.id), ['dup', 'dup_2'])
    assert.deepEqual(results.map((m) => m.tool_call_id), ['dup', 'dup_2'])
    const [ran, refused] = i === 0 ? [results[0], results[1]] : [results[1], results[0]]
    assert.match(String(ran.content), /wiped/)
    assert.match(String(refused.content), /the arguments for wipe were not valid JSON, so the call did not run/)
  }
  const typed = seen.filter((r: any) => r.model === 'typed')
  assert.equal(typed.length, 2)
  assert.match(String(typed[1].messages.find((m) => m.role === 'tool').content), /the arguments for answer were not valid JSON/)
}

type Host = (file: string, dir: string, env: Record<string, string>) => Promise<string>
const clean = (env: Record<string, string>) => ({ PATH: process.env.PATH!, HOME: mkdtempSync(join(tmpdir(), 'tin-merge-home-')), TIN_MESH_SCOUTING: 'off', ...env })
const build = (file: string, ...args: string[]) => run(process.execPath, [tin, 'build', file, ...args])
const hosts: [string, string | false, Host][] = [
  ['tin run', false, async (file, _dir, env) => (await run(process.execPath, [tin, 'run', '--no-env-file', file], { env: clean(env) })).stdout],
  ['a native executable', !findWasm2c() && 'needs wasm2c', async (file, dir, env) => {
    await build(file, '--native', '-o', join(dir, 'app'))
    return (await run(join(dir, 'app'), [], { env: clean(env) })).stdout
  }],
  ['WASI', !wasmtime && 'wasmtime is not installed', async (file, dir, env) => {
    await build(file, '--target', 'wasi', '-o', join(dir, 'app.wasm'))
    return (await run(wasmtime!, ['run', '-S', 'http', ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]), join(dir, 'app.wasm')])).stdout
  }],
]

for (const [what, skip, host] of hosts) {
  test(`${what}: of two calls under one id only the readable one runs; an unreadable typed answer is asked again`, { skip }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tin-merge-replies-'))
    const file = join(dir, 'app.tin')
    writeFileSync(file, PROGRAM)
    const { url, server: s, seen } = await server()
    try {
      check(await host(file, dir, { OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: url }), seen)
    } finally {
      s.close()
    }
  })
}
