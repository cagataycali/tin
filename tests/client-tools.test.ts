// clientTools: Anthropic-defined tools the program runs (memory, text editor, bash, computer). The request carries
// the API's own definition instead of the tool fn's schema; the model's tool_use comes back to `tool fn f(input: string)`
// with the API's input whole; the history keeps the API's name. FIXTURE-VERIFIED against the documented shapes
// (platform.claude.com …/memory-tool, …/text-editor-tool, …/computer-use-tool; SDK 1.8.0 types); tin run and a
// native executable must send the same requests.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { findMbedtls, nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-client-tools-'))

function run(cmd: string, args: string[], env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    p.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

const memoryCall = { type: 'tool_use', id: 'toolu_m1', name: 'memory', input: { command: 'create', path: '/memories/prefs.txt', file_text: 'likes tea\n' } }
const badCall = { type: 'tool_use', id: 'toolu_m2', name: 'memory', input: { command: 'view', path: '/memories/../secrets' } }

function fakeAnthropic(requests: any[]) {
  const sse = (res: ServerResponse, events: any[]) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
    res.end()
  }
  const start = { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 10, output_tokens: 1 } } }
  return createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const j = JSON.parse(body)
      requests.push({ body: j, beta: req.headers['anthropic-beta'] })
      if (requests.length === 1) {
        const uses = [memoryCall, badCall].flatMap((u, i) => [
          { type: 'content_block_start', index: i, content_block: { ...u, input: {} } },
          { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(u.input) } },
          { type: 'content_block_stop', index: i },
        ])
        return sse(res, [start, ...uses, { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }, { type: 'message_stop' }])
      }
      sse(res, [start, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Noted.' } }, { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }, { type: 'message_stop' }])
    })
  })
}

const program = `import "std/anthropic"

/// Claude's memory, kept in one JSON file.
tool fn remember(input: string): Result<string, string> => anthropic.memoryAt(env("MEM"), input)

/// The screen (not used in this test; shows the definition).
tool fn act(input: string): string => "done"

agent A {
  model: "claude-haiku-4-5"
  tools: [remember, act]
  clientTools: { memory: remember, computer: { tool: act, width: 1280, height: 800 } }
  cache: off
}
fn main() { print(A("remember that I like tea")) }
`

async function against(cmd: string, args: string[], mem: string) {
  const seen: any[] = []
  const server = fakeAnthropic(seen)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    const r = await run(cmd, args, { ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ANTHROPIC_API_KEY: 'sk-test', MEM: mem, TIN_APPROVE: 'all' })
    return { ...r, seen }
  } finally {
    server.close()
  }
}

function check(r: { status: number | null; stdout: string; stderr: string; seen: any[] }, mem: string) {
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, 'Noted.\n')
  const [first, second] = r.seen
  // the API's definitions, not the tool fns' schemas; computer needs its beta
  assert.deepEqual(first.body.tools, [
    { type: 'memory_20250818', name: 'memory' },
    { type: 'computer_20250124', name: 'computer', display_width_px: 1280, display_height_px: 800 },
  ])
  assert.equal(first.beta, 'computer-use-2025-01-24')
  // the history keeps the API's names and inputs; the answers are the memory tool's documented texts
  assert.deepEqual(second.body.messages[1].content, [memoryCall, badCall])
  assert.deepEqual(second.body.messages[2].content, [
    { type: 'tool_result', tool_use_id: 'toolu_m1', content: 'File created successfully at: /memories/prefs.txt', is_error: false },
    { type: 'tool_result', tool_use_id: 'toolu_m2', content: 'Error: The path /memories/../secrets is not allowed: it may not contain ..', is_error: true },
  ])
  assert.deepEqual(JSON.parse(readFileSync(mem, 'utf8')).files, { '/memories/prefs.txt': 'likes tea\n' })
}

const f = join(dir, 'client.tin')
writeFileSync(f, program)

test('clientTools: tin run sends the API definitions and runs the memory tool through the tool fn', async () => {
  const mem = join(dir, 'mem-node.json')
  check(await against(tin, ['run', f], mem), mem)
})

const skip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !findMbedtls() ? 'Mbed TLS is not installed (sh scripts/install-native.sh tls)' : false
test('clientTools: a native executable does the same', { skip }, async () => {
  const exe = join(dir, 'client')
  const b = spawnSync(tin, ['build', '--native', f, '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const mem = join(dir, 'mem-native.json')
  check(await against(exe, [], mem), mem)
})

function err(src: string): string {
  try {
    compile(src)
    return 'compiled'
  } catch (e: any) {
    return e.message
  }
}

test('clientTools: compile errors say what to write', () => {
  const agent = (opt: string, tools = 'm') => `/// d\ntool fn m(input: string): string => ""\n/// d\ntool fn w(q: string): string => q\nagent A {\n  model: "claude-haiku-4-5"\n  tools: [${tools}]\n  ${opt}\n}\nfn main() { print(A("q")) }\n`
  assert.match(err(agent('clientTools: { memry: m }')), /unknown Anthropic-defined tool 'memry'/)
  assert.match(err(agent('clientTools: { memory: m }', 'w')), /'m' is not in this agent's tools/)
  assert.match(err(agent('clientTools: { memory: w }', 'w')), /must take the API's input whole: `tool fn w\(input: string\)`/)
  assert.match(err(agent('clientTools: { computer: m }')), /give the screen size/)
  assert.match(err(agent('clientTools: { computer: { tool: m, width: 10, depth: 3 } }')), /unknown setting 'depth'/)
  assert.match(err(agent('clientTools: { textEditor: { tool: m, version: "2023" } }')), /version is one of "20250728"/)
  assert.match(err(agent('clientTools: { textEditor: { tool: m, version: "20250124", maxCharacters: 5 } }')), /needs version "20250728"/)
  assert.match(err(agent('clientTools: { bash: m }').replace('claude-haiku-4-5', 'openai:gpt-5.1')), /Anthropic Messages API features, not openai's/)
  assert.equal(err(agent('clientTools: { bash: m, textEditor: { tool: m, version: "20250124" } }')), 'compiled')
})
