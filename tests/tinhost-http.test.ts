// L1's outgoing HTTP (fetch() and std http()) over the Tin Host ABI v1, run on tests/tinhost.mjs (the JS reference
// host) against a local server: the output must be the same as `tin run`. Native host.c answers the same imports.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { linkWasi, parseModule, shimBytes, shimDataEnd, unsupportedOnWasi } from '../src/wasi.ts'
// @ts-ignore a plain .mjs test helper
import { runTinhost } from './tinhost.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'tin-tinhost-http-'))

const server = createServer((req, res) => {
  if (req.url === '/hi') return res.end('hello')
  if (req.url === '/missing') return (res.statusCode = 404), res.end('nope')
  if (req.url === '/stream') {
    res.setHeader('x-kind', 'sse')
    let i = 0
    const t = setInterval(() => {
      res.write(`data: ${i}\n\n`)
      if (++i === 3) clearInterval(t), res.end()
    }, 20)
    return
  }
  if (req.url === '/echo') {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => res.end(`${req.method} ${req.headers['x-key']} ${body}`))
    return
  }
  res.statusCode = 500
  res.end()
})
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
after(() => server.close())

const program = `fn main() {
  match fetch("${base}/hi") { Ok(b) => print("fetch ok {b}"), Err(e) => print("fetch err {e}") }
  match fetch("${base}/missing") { Ok(b) => print("fetch ok {b}"), Err(e) => print("fetch err {e}") }
  for u in ["http://127.0.0.1:1/", "ftp://x/", "not a url"] {
    match fetch(u) { Ok(b) => print("ok"), Err(e) => print("err {e}") }
  }
  let r = http("POST", "${base}/echo", [("x-key", "k1")], "the body".bytes()).unwrap()
  print("{r.status} {r.text().unwrap()}")
  let s = http("GET", "${base}/stream", [], "".bytes()).unwrap()
  print("{s.status} {s.headers["x-kind"]}")
  var n = 0
  loop {
    match s.read().unwrap() {
      Some(c) => { n = n + c.len }
      None => break,
    }
  }
  print("streamed {n} bytes")
  print(http("GET", "http://127.0.0.1:1/", [], "".bytes()))
}
`

function tinRun(file: string): Promise<string> {
  return new Promise((resolve) => {
    const p = spawn(join(root, 'bin/tin'), ['run', file], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.on('close', () => resolve(out))
  })
}

test('the abi shim answers fetch() and http() (no "not on WASI" for them)', () => {
  const wasm = compile(program, 'h.tin').wasm
  assert.deepEqual(unsupportedOnWasi(wasm, 'abi'), [])
  assert.deepEqual(unsupportedOnWasi(wasm, 'p2'), ['fetch()', 'http()'])
  const imports = parseModule(shimBytes('abi')).imports.filter((i) => i.module === 'tinhost').map((i) => i.name)
  for (const n of ['http_request', 'http_head', 'body_read', 'close', 'park', 'result_len']) assert.ok(imports.includes(n), n)
})

test('fetch() and http() over the Host ABI print exactly what tin run prints', async () => {
  const file = join(dir, 'h.tin')
  writeFileSync(file, program)
  const joined = bundle(file, program)
  const linked = linkWasi(compile(joined.src, file, { segments: joined.segments, dataStart: shimDataEnd('abi') }).wasm, 'abi')
  const [want, got] = await Promise.all([tinRun(file), runTinhost(linked)])
  assert.match(want, /fetch ok hello/)
  assert.equal(got.stdout, want)
  assert.equal(got.status, 0)
})
