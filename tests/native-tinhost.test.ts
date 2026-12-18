// src/native/tinhost.c — the native answer to the Host ABI v1 (`tinhost.*`) —
// driven from small C programs (tests/native/th-*.c) exactly as the L1 runtime drives it:
// non-blocking http_request / http_head / body_read with park(2), and the per-connection server.
// Skipped without a C compiler or Mbed TLS (sh scripts/install-native.sh tls).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findMbedtls } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const nat = join(root, 'src/native')
const dir = mkdtempSync(join(tmpdir(), 'tin-tinhost-'))
const tls = findMbedtls()
const cc = process.env.CC ?? 'cc'
const hasCc = spawnSync(cc, ['--version'], { stdio: 'ignore' }).status === 0
const skip = !hasCc ? 'no C compiler' : !tls ? 'Mbed TLS is not installed (sh scripts/install-native.sh tls)' : false

function build(name: string): string {
  const out = join(dir, name)
  const lib = (l: string) => join(tls!, 'lib', `libmbed${l}.a`)
  const r = spawnSync(cc, ['-O2', '-Wall', '-Werror', '-DTIN_TLS', `-I${nat}`, `-I${join(tls!, 'include')}`, '-o', out,
    join(root, 'tests/native', `${name}.c`), join(nat, 'tinhost.c'), lib('tls'), lib('x509'), lib('crypto')], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return out
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (out += d))
    p.on('close', () => resolve(out))
  })
}

const big = Buffer.from('y'.repeat(200_000) + 'ü')
function hash(b: Buffer): number {
  let h = 0
  for (const x of b) h = (Math.imul(h, 31) + x) >>> 0
  return h
}

function handler(req: IncomingMessage, res: ServerResponse) {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    if (req.url === '/big') return res.writeHead(200, { 'content-length': big.length, 'x-kind': 'big' }).end(big)
    if (req.url === '/echo') return res.writeHead(201, { 'x-got': `${req.method} ${req.headers['x-test']} ${body}` }).end()
    if (req.url === '/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      let i = 0
      const t = setInterval(() => {
        res.write(`data: ${i}\n\n`)
        if (++i === 4) clearInterval(t), res.end()
      }, 20)
      return
    }
    res.writeHead(404).end('nope')
  })
}

test('tinhost client: streaming bodies, request body + headers, errors', { skip }, async () => {
  const client = build('th-client')
  const server = createServer(handler)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    const out = await run(client, [
      'GET', `${base}/big`, '',
      'POST', `${base}/echo`, 'a=1',
      'GET', `${base}/sse`, '',
      'GET', `${base}/missing`, '',
      'GET', 'http://127.0.0.1:1/', '',
      'GET', 'http://nope.invalid/', '',
      'GET', 'ftp://x/', '',
    ])
    assert.match(out, new RegExp(`status 200\n[^]*x-kind: big\n[^]*body ${big.length} bytes, hash ${hash(big)}\n`))
    assert.match(out, /status 201\n[^]*x-got: POST 1 a=1\n/)
    const sse = Buffer.from('data: 0\n\ndata: 1\n\ndata: 2\n\ndata: 3\n\n')
    assert.match(out, new RegExp(`body ${sse.length} bytes, hash ${hash(sse)}\n`))
    assert.match(out, /status 404\n[^]*body 4 bytes/)
    assert.match(out, /error -7: port 1 is blocked for fetch/)
    assert.match(out, /error -3: cannot resolve host 'nope\.invalid'/)
    assert.match(out, /error -8: /)
  } finally {
    server.close()
  }
})

test('tinhost server: request line, body, streamed SSE response, concurrent connections', { skip }, async () => {
  const bin = build('th-server')
  const p = spawn(bin, [], { env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'ignore', 'pipe'] })
  try {
    const port = await new Promise<number>((resolve, reject) => {
      let err = ''
      p.stderr.on('data', (d) => {
        err += d
        const m = /listening on http:\/\/localhost:(\d+)/.exec(err)
        if (m) resolve(Number(m[1]))
      })
      p.on('exit', () => reject(new Error(err)))
    })
    const r = await fetch(`http://127.0.0.1:${port}/ask?q=1`, { method: 'POST', body: 'hello=world' })
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('content-type'), 'text/event-stream')
    assert.equal(await r.text(), 'data: POST /ask?q=1 body=11\n\ndata: tick 0\n\ndata: tick 1\n\ndata: tick 2\n\n')
    // one process per connection: 10 at once take about as long as one (~300 ms each)
    const t0 = Date.now()
    const all = await Promise.all(Array.from({ length: 10 }, (_, i) => fetch(`http://127.0.0.1:${port}/p${i}`).then((x) => x.text())))
    all.forEach((t, i) => assert.ok(t.startsWith(`data: GET /p${i} body=0`), t))
    assert.ok(Date.now() - t0 < 2500, `10 concurrent requests took ${Date.now() - t0} ms`)
  } finally {
    p.kill()
  }
})
