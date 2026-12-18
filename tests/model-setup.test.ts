// A missing model key or provider is an error with the fix, not a panic; a fresh install (no node_modules, no Anthropic
// SDK) still reaches Claude through the fetch provider.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'tin-model-setup-'))
const clean = () => {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: dir }
  return env
}
const file = (name: string, src: string) => (writeFileSync(join(dir, name), src), join(dir, name))

test('no key: `error:` with the fix, exit 1, no panic and no backtrace', () => {
  const f = file('a.tin', 'agent A { model: "claude-opus-5-5", system: "hi" }\nfn main() {\n  print(A("hello"))\n}\n')
  const r = spawnSync(join(root, 'bin/tin'), ['run', f], { encoding: 'utf8', env: clean() })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /^\nerror: A: no model key: set ANTHROPIC_API_KEY, or run offline with `model: "mock"`/)
  assert.doesNotMatch(r.stderr, /panic|in main/)
})

test('an unknown model name: `error:` naming how to pick a provider', () => {
  const f = file('b.tin', 'agent A { model: "frobnicate-9" }\nfn main() {\n  print(A("hello"))\n}\n')
  const r = spawnSync(join(root, 'bin/tin'), ['run', f], { encoding: 'utf8', env: clean() })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /error: A: no model provider for 'frobnicate-9': name one as provider:model \(anthropic:, openai:/)
  assert.doesNotMatch(r.stderr, /panic|only "mock"/)
})

test('a fresh install without the Anthropic SDK calls Claude through the fetch provider', async () => {
  // what install.sh unpacks: bin/, src/, package.json, and no node_modules
  const inst = mkdtempSync(join(tmpdir(), 'tin-fresh-'))
  for (const p of ['bin', 'src', 'package.json']) cpSync(join(root, p), join(inst, 'tin', p), { recursive: true })
  let hits = 0
  const server = createServer((req, res) => {
    hits++
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }))
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const port = (server.address() as any).port
  const f = file('c.tin', 'agent A { model: "claude-opus-5-5", system: "hi" }\nfn main() {\n  print(A("hello"))\n}\n')
  const r = await new Promise<{ status: number | null; err: string }>((ok) => {
    const p = spawn(join(inst, 'tin/bin/tin'), ['run', f], { env: { ...clean(), ANTHROPIC_API_KEY: 'sk-ant-test', ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}` } })
    let err = ''
    p.stderr.on('data', (d) => (err += d))
    p.on('close', (status) => ok({ status, err }))
  })
  server.close()
  assert.ok(hits >= 1, `the fetch provider called the API: ${r.err}`)
  assert.equal(r.status, 1)
  assert.doesNotMatch(r.err, /Anthropic SDK|npm install/)
  assert.match(r.err, /error: A: model call failed: not authorised/)
})
