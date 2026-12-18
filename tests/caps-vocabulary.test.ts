// One name for the capability to fetch: `net.fetch`, in `tin caps`, server grants and tin.lock. Records written before
// say `net`. These tests hold that the one name is as strict as the two were.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, compile, CompileError } from '../src/compiler.ts'
import { capNames, Capabilities, CAPABILITY } from '../src/caps.ts'
import { GRANTS } from '../src/server-check.ts'
import { readLock } from '../src/pkg.ts'

const rejected = (src: string) => {
  try {
    compile(src, 'app.tin')
  } catch (e) {
    if (e instanceof CompileError) return e.diagnostic
    throw e
  }
  assert.fail('compiled:\n' + src)
}

const WAYS: [string, string][] = [
  ['fetch', 'fetch("https://example.com/").or("")'],
  ['http', 'match http("GET", "https://example.com/", [], "".bytes()) { Ok(_) => "ok", Err(e) => e }'],
  ['wsConnect', 'str(wsConnect("wss://example.com/", []).isOk())'],
]

test('every host call that fetches is net.fetch, and no capability is called net', () => {
  for (const h of ['fetch', 'http_start', 'wsc_open']) assert.equal(CAPABILITY[h], 'net.fetch', h)
  assert.ok(!Object.values(CAPABILITY).includes('net'))
  assert.deepEqual(GRANTS['net.fetch'].caps, ['net.fetch'])
  for (const g of Object.values(GRANTS)) assert.ok(!g.caps.includes('net'))
})

for (const [name, call] of WAYS) {
  test(`a server that gains ${name} is refused unless it grants net.fetch; no other net grant covers it`, () => {
    for (const grants of ['net.listen', 'net.listen, net.connect', 'net.listen, env, model']) {
      const d = rejected(`server Api grants [${grants}] {\n  get "/p" (req) => ${call}\n}\n`)
      assert.match(d.message, /the handler of GET \/p needs 'net\.fetch', which server 'Api' does not grant/, grants)
    }
    compile(`server Api grants [net.listen, net.fetch] {\n  get "/p" (req) => ${call}\n}\n`, 'app.tin')
  })
}

test('an agent whose server tool searches the web reports net.fetch', () => {
  const c = new Capabilities(check('agent R {\n  model: "claude-opus-5-5"\n  serverTools: { webSearch: {} }\n}\nfn main() { print(R("x")) }\n', 'app.tin'))
  assert.deepEqual(c.report().agents[0].capabilities, ['model', 'net.fetch'])
})

test('grants [net] is still refused, with the one name as its fix', () => {
  const src = 'server Api grants [net.listen, net] {\n  get "/p" (req) => "x"\n}\n'
  const d = rejected(src)
  assert.match(d.message, /unknown capability 'net' in grants/)
  assert.equal(d.fix?.text, 'net.fetch')
  assert.equal(src.slice(d.fix!.start, d.fix!.end), 'net')
})

test('a tin.lock written with `net` reads as net.fetch and nothing else', () => {
  assert.deepEqual(capNames(['env', 'net', 'net.connect']), ['env', 'net.fetch', 'net.connect'])
  assert.deepEqual(capNames(['net', 'net.fetch']), ['net.fetch'])
  assert.deepEqual(capNames(['network', 'net.listen', 'db']), ['network', 'net.listen', 'db'])
  const d = mkdtempSync(join(tmpdir(), 'tin-caps-lock-'))
  writeFileSync(join(d, 'tin.lock'), '[[package]]\nname = "a"\nsource = "path+../a"\nchecksum = "sha256:x"\ncaps = ["env", "net"]\n')
  assert.deepEqual(readLock(d)![0].caps, ['env', 'net.fetch'])
})
