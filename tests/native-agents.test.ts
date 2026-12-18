// Agents in a native executable with a real model (src/wasi-agents.ts with providers: the agent loop and the
// providers written in Tin, wasi-shim/src/agents.rs keeping the conversation): against a scripted OpenAI-compatible server, the same
// program must print the same thing under `tin run` and natively, and send the model the same requests.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findMbedtls, nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-native-agents-'))
const skip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !findMbedtls() ? 'Mbed TLS is not installed (sh scripts/install-native.sh tls)' : false

function run(cmd: string, args: string[], env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    p.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

/** A scripted Chat Completions server: calls add(2, 3) on a new question, answers with the tool result after one. */
function fakeOpenAI(requests: any[]) {
  const sse = (res: ServerResponse, chunks: unknown[]) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
    res.end('data: [DONE]\n\n')
  }
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const j = JSON.parse(body)
      requests.push(j)
      const last = j.messages[j.messages.length - 1]
      if (j.model === 'broken') return res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"no such model"}}')
      if (j.model === 'chatty' || last.role === 'tool') {
        const said = last.role === 'tool' ? `The answer is ${last.content}.` : `You said: ${last.content}`
        return sse(res, [
          { id: 'c2', choices: [{ index: 0, delta: { role: 'assistant', content: said.slice(0, 7) } }] },
          { id: 'c2', choices: [{ index: 0, delta: { content: said.slice(7) }, finish_reason: 'stop' }] },
          { id: 'c2', choices: [], usage: { prompt_tokens: 20, completion_tokens: 5 } },
        ])
      }
      sse(res, [
        { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'add', arguments: '{"a":2,' } }] } }] },
        { id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"b":3}' } }] }, finish_reason: 'tool_calls' }] },
        { id: 'c1', choices: [], usage: { prompt_tokens: 10, completion_tokens: 3 } },
      ])
    })
  })
}

const program = `/// Adds two numbers.
tool fn add(a: int, b: int): int => a + b

agent Calc {
  model: "openai:calc-model"
  system: "You are a calculator. Use the add tool."
  tools: [add]
}

agent Echo {
  model: "openai:chatty"
}

agent Broken {
  model: "openai:broken"
}

fn main() {
  print(Calc.ask("What is 2 + 3?"))
  print("turns {Calc.turns()} tokens {Calc.tokens()}")
  print(Echo.ask("hello"))
  print(Echo.ask("again"))
  let e2 = Echo.fresh()
  print(e2.ask("fresh"))
  print(Broken.ask("x"))
}
`

test('a native agent with a tool: same output, same requests and the same failure as tin run', { skip }, async () => {
  const f = join(dir, 'agents.tin')
  writeFileSync(f, program)
  const exe = join(dir, 'agents')
  const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  if (process.platform === 'darwin') {
    const libs = spawnSync('otool', ['-L', exe], { encoding: 'utf8' }).stdout.split('\n').slice(1).map((l) => l.trim().split(' ')[0]).filter(Boolean)
    assert.deepEqual(libs, ['/usr/lib/libSystem.B.dylib'])
  }
  const seen: { node: any[]; native: any[] } = { node: [], native: [] }
  for (const host of ['node', 'native'] as const) {
    const server = fakeOpenAI(seen[host])
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const env = { OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, OPENAI_API_KEY: 'test-key' }
    try {
      const r = host === 'node' ? await run(tin, ['run', f], env) : await run(exe, [], env)
      ;(seen as any)[host + 'Out'] = r
    } finally {
      server.close()
    }
  }
  const a = (seen as any).nodeOut, n = (seen as any).nativeOut
  assert.equal(n.stdout, a.stdout)
  assert.equal(n.stderr, a.stderr)
  assert.equal(n.status, a.status)
  assert.match(a.stdout, /^The answer is 5\.\nturns 2 tokens 38\nYou said: hello\nYou said: again\nYou said: fresh\n$/)
  assert.match(a.stderr, /panic: Broken: /)
  // the model saw the same conversation: system, tools, history, the tool result
  assert.deepEqual(seen.native, seen.node)
  assert.equal(seen.node[3].messages.length, 3) // Echo's second question carries the first exchange (no system prompt)
})

test('what agents cannot do natively yet is refused at build time with the reason', { skip }, () => {
  // (agents as tools and guarded tools work now: wasi2 slice 7c)
  const cases: [string, RegExp][] = [
    ['agent A { model: "openai:x"\n  code: true }\nfn main() { print(A.ask("q")) }\n', /code: true: .*a WASI module or a native executable carries neither/],
  ]
  for (const [src, why] of cases) {
    const f = join(dir, 'no.tin')
    writeFileSync(f, src)
    const r = spawnSync(tin, ['build', f, '--native', '-o', join(dir, 'no')], { encoding: 'utf8' })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, why)
  }
})
