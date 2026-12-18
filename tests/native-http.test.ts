// fetch() in a native executable (src/native/http.c + Mbed TLS) against local servers:
// the same program must print the same thing under `tin run` and natively.
// Skipped without wasm2c or Mbed TLS (sh scripts/install-native.sh installs both).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttps } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findMbedtls, nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-native-http-'))
const skip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !findMbedtls() ? 'Mbed TLS is not installed (sh scripts/install-native.sh tls)' : false

// async: the test's own server must keep answering while the child runs
function run(cmd: string, args: string[], env: Record<string, string> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    p.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

const big = 'x'.repeat(300_000) + 'é' // more than the first buffers, multi-byte at the end

function handler(req: IncomingMessage, res: ServerResponse) {
  if (req.url === '/hello') return res.end('hello from the server\n')
  if (req.url === '/big') return res.writeHead(200, { 'content-length': Buffer.byteLength(big) }).end(big)
  if (req.url === '/chunked') {
    // chunked transfer encoding, written in pieces with pauses between them
    res.writeHead(200, { 'content-type': 'text/plain' })
    let i = 0
    const t = setInterval(() => {
      res.write(`part ${i} `)
      if (++i === 5) clearInterval(t), res.end('done')
    }, 15)
    return
  }
  if (req.url === '/empty') return res.writeHead(200).end()
  res.writeHead(404).end('no such page')
}

async function listen(server: ReturnType<typeof createHttp>): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return (server.address() as AddressInfo).port
}

function program(base: string): string {
  const f = join(dir, 'fetch.tin')
  writeFileSync(f, `fn main() {
  for path in ["/hello", "/chunked", "/empty", "/nope"] {
    match fetch("${base}" + path) {
      Ok(body) => print("{path}: {body.len} bytes: {body}")
      Err(e) => print("{path}: error {e}")
    }
  }
  match fetch("${base}/big") {
    Ok(body) => print("/big: {body.len} bytes, ends {body.slice(body.len - 3, body.len)}")
    Err(e) => print("/big: error {e}")
  }
}
`)
  return f
}

test('native fetch prints what tin run prints (http: length, chunked, empty, 404, big)', { skip }, async () => {
  const server = createHttp(handler)
  const port = await listen(server)
  try {
    const f = program(`http://127.0.0.1:${port}`)
    const exe = join(dir, 'fetch')
    const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    const want = await run(tin, ['run', f])
    assert.equal(want.status, 0, want.stderr)
    assert.match(want.stdout, /\/chunked: 39 bytes: part 0 part 1 part 2 part 3 part 4 done\n/)
    assert.match(want.stdout, /\/nope: error HTTP 404\n/)
    const got = await run(exe, [])
    assert.equal(got.stderr, '')
    assert.equal(got.stdout, want.stdout)
    assert.equal(got.status, 0)
  } finally {
    server.close()
  }
})

test('native fetch errors read exactly as under tin run (refused, bad scheme, bad URL, blocked port)', { skip }, async () => {
  const s = createHttp(handler)
  const port = await listen(s)
  s.close() // nothing listens on this port now
  const f = join(dir, 'unreachable.tin')
  writeFileSync(f, `fn main() {
  for url in ["http://127.0.0.1:${port}/", "ftp://example.com/", "nope", "http://127.0.0.1:6000/x"] {
    match fetch(url) {
      Ok(body) => print("ok {body}")
      Err(e) => print("err {e}")
    }
  }
}
`)
  const exe = join(dir, 'unreachable')
  assert.equal(spawnSync(tin, ['build', f, '--native', '-o', exe]).status, 0)
  const want = `err connection refused by 127.0.0.1:${port}
err unsupported URL scheme in 'ftp://example.com/' (only http and https)
err invalid URL 'nope'
err port 6000 is blocked for fetch (http://127.0.0.1:6000/x)
`
  assert.equal((await run(tin, ['run', f])).stdout, want)
  assert.equal((await run(exe, [])).stdout, want)
})

const hasOpenssl = spawnSync('openssl', ['version']).status === 0
test('native fetch over TLS: trusts SSL_CERT_FILE roots, refuses an untrusted certificate', { skip: skip || (!hasOpenssl && 'openssl is not installed') }, async () => {
  const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem')
  const g = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-nodes', '-keyout', key, '-out', cert,
    '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { encoding: 'utf8' })
  assert.equal(g.status, 0, g.stderr)
  const server = createHttps({ key: readFileSync(key), cert: readFileSync(cert) }, handler)
  let handshakes = 0
  server.on('secureConnection', () => handshakes++)
  const port = await listen(server as any)
  try {
    const f = program(`https://localhost:${port}`)
    const exe = join(dir, 'fetch-tls')
    assert.equal(spawnSync(tin, ['build', f, '--native', '-o', exe]).status, 0)
    const got = await run(exe, [], { SSL_CERT_FILE: cert })
    assert.equal(got.stderr, '')
    // five requests, one TLS handshake: each response read to its end leaves the connection for the next (keep-alive)
    assert.equal(handshakes, 1)
    assert.match(got.stdout, /^\/hello: 22 bytes: hello from the server\n/)
    assert.match(got.stdout, /\/chunked: 39 bytes: part 0 part 1 part 2 part 3 part 4 done\n/)
    assert.match(got.stdout, /\/big: 300002 bytes, ends xé\n/)
    // the OS roots do not include this self-signed certificate: same words as Node
    const refused = await run(exe, [], { SSL_CERT_FILE: '' })
    assert.match(refused.stdout, /^\/hello: error TLS certificate for localhost is not trusted: its issuer is not trusted\n/)
    const node = await run(tin, ['run', f])
    assert.equal(node.stdout, refused.stdout)
  } finally {
    server.close()
  }
})

test('--target wasi builds fetch() (wasi:http); --preview1 refuses it and points at --native', () => {
  const f = join(dir, 'w.tin')
  writeFileSync(f, 'fn main() { print(fetch("http://127.0.0.1:1/").or("x")) }\n')
  const ok = spawnSync(tin, ['build', f, '--target', 'wasi', '-o', join(dir, 'w.wasm')], { encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  const r = spawnSync(tin, ['build', f, '--target', 'wasi', '--preview1', '-o', join(dir, 'w1.wasm')], { encoding: 'utf8' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /--target wasi does not support fetch\(\) yet \(tin build --native does\)/)
})

test('a native program that never fetches links no TLS', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  const f = join(dir, 'plain.tin')
  writeFileSync(f, 'fn main() { print("hi") }\n')
  const exe = join(dir, 'plain')
  // works even where Mbed TLS is missing
  const r = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8', env: { ...process.env, TIN_MBEDTLS: join(dir, 'none') } })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(spawnSync(exe, { encoding: 'utf8' }).stdout, 'hi\n')
})
