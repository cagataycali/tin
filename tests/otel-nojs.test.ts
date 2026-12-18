// Telemetry without JavaScript (src/wasi-otel.ts + wasi-shim/src/otel.rs): a WASI component under wasmtime prints
// the same span tree as `tin run` with the console exporter and continues TRACEPARENT; a native executable that
// reaches the network exports OTLP/HTTP JSON to a collector (here an in-test receiver that also plays an
// OpenAI-compatible model); without OTEL_* there is no telemetry output at all.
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
const dir = mkdtempSync(join(tmpdir(), 'tin-otel-nojs-'))
const wasmtime = spawnSync('wasmtime', ['--version']).status === 0
const nativeSkip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !findMbedtls() ? 'Mbed TLS is not installed' : false

function run(cmd: string, args: string[], env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    p.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

/** "[otel] <trace8> <span> ← <parent> name attrs" lines → names indented by depth */
function consoleTree(stderr: string): string[] {
  const rows = stderr.split('\n').filter((l) => l.startsWith('[otel] ')).map((l) => {
    const m = /^\[otel\] (\w{8}) (\w{16})(?: ← (\w{16}))? (.*?)(?: [\w.]+=|$)/.exec(l)!
    return { trace: m[1], id: m[2], parent: m[3], name: m[4].replace(/ ERROR$/, '').replace(/ \d+\.\dms$/, '') }
  })
  const out: string[] = []
  const walk = (p: string | undefined, d: number) => rows.filter((r) => r.parent === p || (d === 0 && r.parent && !rows.some((x) => x.id === r.parent) && p === undefined)).forEach((r) => (out.push('  '.repeat(d) + r.name), walk(r.id, d + 1)))
  walk(undefined, 0)
  return out
}

const PROGRAM = `/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Helper {
  model: "mock"
  tools: [add]
}
fn main() {
  span("job") {
    spanAttr("#items", "3")
    print(Helper("add 2 and 3"))
  }
}
`

test('WASI: span() and agent spans under wasmtime match tin run, TRACEPARENT is continued, nothing without OTEL_*', { skip: !wasmtime && 'wasmtime is not installed' }, async () => {
  const f = join(dir, 'job.tin')
  writeFileSync(f, PROGRAM)
  const wasm = join(dir, 'job.wasm')
  const b = spawnSync(tin, ['build', f, '--target', 'wasi', '-o', wasm], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const node = await run(tin, ['run', f], { OTEL_TRACES_EXPORTER: 'console' })
  const tp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
  const w = await run('wasmtime', ['run', '--env', 'OTEL_TRACES_EXPORTER=console', '--env', `TRACEPARENT=${tp}`, wasm], {})
  assert.equal(w.status, 0, w.stderr)
  assert.equal(w.stdout, node.stdout)
  const tree = ['job', '  invoke_agent Helper', '    chat mock', '    execute_tool add', '    chat mock']
  assert.deepEqual(consoleTree(node.stderr), tree)
  assert.deepEqual(consoleTree(w.stderr), tree)
  assert.match(w.stderr, /\[otel\] 4bf92f35 \w{16} ← 00f067aa0ba902b7 job \d+\.\dms items=3/)
  assert.match(w.stderr, /chat mock .*gen_ai\.usage\.input_tokens=\d+/)
  const plain = await run('wasmtime', ['run', wasm], {})
  assert.equal(plain.stdout, node.stdout)
  assert.equal(plain.stderr, '')
})

test('native: an agent on a real (scripted) model exports its trace as OTLP/HTTP JSON; secrets are redacted', { skip: nativeSkip }, async () => {
  const traces: any[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      if (req.url === '/v1/traces') {
        traces.push({ type: req.headers['content-type'], auth: req.headers.authorization, json: JSON.parse(body) })
        return res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      }
      const j = JSON.parse(body)
      const last = j.messages[j.messages.length - 1]
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const chunks = last.role === 'tool'
        ? [{ id: 'c2', choices: [{ index: 0, delta: { role: 'assistant', content: `It is ${last.content}. key sk-test-secret-123` }, finish_reason: 'stop' }] }, { id: 'c2', choices: [], usage: { prompt_tokens: 20, completion_tokens: 5 } }]
        : [{ id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'add', arguments: '{"a":2,"b":3}' } }] }, finish_reason: 'tool_calls' }] }, { id: 'c1', choices: [], usage: { prompt_tokens: 10, completion_tokens: 3 } }]
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const f = join(dir, 'calc.tin')
  writeFileSync(f, PROGRAM.replace('model: "mock"', 'model: "openai:calc-model"'))
  const exe = join(dir, 'calc')
  const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  try {
    const r = await run(exe, [], { OPENAI_BASE_URL: `${base}/v1`, OPENAI_API_KEY: 'sk-test-secret-123', OTEL_EXPORTER_OTLP_ENDPOINT: base, OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer%20collector-token-xyz', OTEL_SERVICE_NAME: 'calc-native' })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout, 'It is 5. key sk-test-secret-123\n')
    assert.equal(r.stderr, '')
  } finally {
    server.close()
  }
  assert.equal(traces.length, 1) // one POST per finished trace
  assert.equal(traces[0].type, 'application/json')
  assert.equal(traces[0].auth, 'Bearer collector-token-xyz')
  const rs = traces[0].json.resourceSpans[0]
  assert.deepEqual(rs.resource.attributes.find((a: any) => a.key === 'service.name').value, { stringValue: 'calc-native' })
  const spans = rs.scopeSpans[0].spans
  const by = (n: string) => spans.filter((s: any) => s.name === n)
  const job = by('job')[0]
  const agent = by('invoke_agent Helper')[0]
  const chats = by('chat calc-model')
  assert.equal(agent.parentSpanId, job.spanId)
  assert.equal(chats.length, 2)
  assert.ok(chats.every((c: any) => c.parentSpanId === agent.spanId && c.kind === 3 && c.traceId === job.traceId))
  const attrs = (s: any) => Object.fromEntries(s.attributes.map((a: any) => [a.key, a.value]))
  assert.deepEqual(attrs(chats[0])['gen_ai.usage.input_tokens'], { intValue: '10' })
  assert.deepEqual(attrs(chats[0])['gen_ai.response.finish_reasons'], { arrayValue: { values: [{ stringValue: 'tool_call' }] } })
  assert.deepEqual(attrs(agent)['gen_ai.provider.name'], { stringValue: 'openai' })
  assert.deepEqual(attrs(job).items, { intValue: '3' })
  assert.equal(by('execute_tool add')[0].parentSpanId, agent.spanId)
  assert.doesNotMatch(JSON.stringify(traces.map((t) => t.json)), /sk-test-secret-123|collector-token-xyz/)
})
