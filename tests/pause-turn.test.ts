// pause_turn (Anthropic): a server tool loop (web search, code execution…) hit its iteration limit and the
// API paused the turn. The agent loop sends the paused reply back unchanged and the model carries on; the
// answer is the text of every request of that turn. Server tool blocks (server_tool_use with input streamed as
// input_json_delta, *_tool_result) go back exactly as they came. FIXTURE-VERIFIED: the stream follows the
// documented event shapes (platform.claude.com/docs/en/build-with-claude/streaming, …/handling-stop-reasons);
// checked with the Anthropic SDK path (tin run), the fetch path written in Tin (TIN_PROVIDER=fetch) and a
// native executable (the agent loop written in Tin).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findMbedtls, nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-pause-'))

function run(cmd: string, args: string[], env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    p.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

const search = { type: 'server_tool_use', id: 'srvtoolu_01', name: 'web_search', input: { query: 'tin language' } }
const results = {
  type: 'web_search_tool_result', tool_use_id: 'srvtoolu_01',
  content: [{ type: 'web_search_result', title: 'Tin', url: 'https://tin.ad/', encrypted_content: 'EqgfCio…', page_age: null }],
}

/** Messages API over SSE: the first request pauses after a search, the continuation answers. */
function fakeAnthropic(requests: any[]) {
  const sse = (res: ServerResponse, events: any[]) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_p' })
    for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
    res.end()
  }
  const start = (id: string) => ({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'claude-haiku-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 }, ...(id === 'msg_1' ? { container: { id: 'cntr_1', expires_at: '2026-11-16T16:00:00Z' } } : {}) } })
  const text = (index: number, t: string) => [
    { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index, delta: { type: 'text_delta', text: t } },
    { type: 'content_block_stop', index },
  ]
  const end = (reason: string) => [{ type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 5 } }, { type: 'message_stop' }]
  return createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const j = JSON.parse(body)
      requests.push(j)
      const last = j.messages[j.messages.length - 1]
      if (last.role === 'user') {
        return sse(res, [start('msg_1'), ...text(0, 'Searching. '),
          { type: 'content_block_start', index: 1, content_block: { ...search, input: {} } },
          { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"query": "tin' } },
          { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: ' language"}' } },
          { type: 'content_block_stop', index: 1 },
          { type: 'content_block_start', index: 2, content_block: results },
          { type: 'content_block_stop', index: 2 },
          ...end('pause_turn')])
      }
      sse(res, [start('msg_2'), ...text(0, 'Tin is a language for agents.'), ...end('end_turn')])
    })
  })
}

const program = `agent Researcher {
  model: "anthropic:claude-haiku-4-5"
  tokenBudget: 4000
}
fn main() {
  print(Researcher.ask("What is Tin?"))
  print(Researcher.turns())
}
`

async function against(cmd: string, args: string[], env: Record<string, string>) {
  const seen: any[] = []
  const server = fakeAnthropic(seen)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    const r = await run(cmd, args, { ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ANTHROPIC_API_KEY: 'sk-test', TIN_PROMPT_CACHE: 'off', ...env })
    return { ...r, seen }
  } finally {
    server.close()
  }
}

function check(r: { status: number | null; stdout: string; stderr: string; seen: any[] }) {
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, 'Searching. Tin is a language for agents.\n2\n')
  assert.equal(r.seen.length, 2)
  // the continuation ends with the paused reply, unchanged: no new user turn, the server tool blocks as sent
  const msgs = r.seen[1].messages
  assert.equal(msgs.length, 2)
  // the paused turn ran in a container: the continuation goes back to it (code execution files survive)
  assert.equal(r.seen[0].container, undefined)
  assert.equal(r.seen[1].container, 'cntr_1')
  assert.equal(msgs[1].role, 'assistant')
  assert.deepEqual(msgs[1].content.map((b: any) => { const { cache_control, ...rest } = b; return rest }), [{ type: 'text', text: 'Searching. ' }, search, results])
}

const f = join(dir, 'pause.tin')
writeFileSync(f, program)

test('pause_turn: the SDK path continues the paused turn', async () => {
  check(await against(tin, ['run', f], {}))
})

test('pause_turn: the provider written in Tin (TIN_PROVIDER=fetch) continues the paused turn', async () => {
  check(await against(tin, ['run', f], { TIN_PROVIDER: 'fetch' }))
})

const skip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !findMbedtls() ? 'Mbed TLS is not installed (sh scripts/install-native.sh tls)' : false
test('pause_turn: a native executable (the agent loop written in Tin) continues the paused turn', { skip }, async () => {
  const exe = join(dir, 'pause')
  const b = spawnSync(tin, ['build', '--native', f, '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  check(await against(exe, [], {}))
})
