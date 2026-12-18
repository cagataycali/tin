// Workers (Cloudflare, tin.ad tenants) may not compile wasm from bytes at run time ("Wasm code generation
// disallowed by embedder"). The model providers written in Tin are a wasm module of their own, so those hosts
// ship it precompiled next to app.wasm and hand it in with useModelsModule. Regression: a real-model agent
// deployed to tin.ad answered `event: error` with that panic (found by the STATUSZERO fresh-machine run).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildTarget } from '../src/deploy-build.ts'
import { runtimeModules } from '../cloud/runtime-modules.ts'
import { TENANT_MAIN } from '../cloud/platform.ts'

const SRC = new URL('../src/tin-models.ts', import.meta.url).href

test('a Workers-host model call works with wasm codegen forbidden, once the bridge is handed in precompiled', () => {
  const script = `
    const { tinChat, modelsWasm, useModelsModule } = await import(${JSON.stringify(SRC)})
    const m = new WebAssembly.Module(modelsWasm())
    const no = () => { throw new Error('WebAssembly.compile(): Wasm code generation disallowed by embedder') }
    WebAssembly.compile = no
    WebAssembly.compileStreaming = no
    const Inst = WebAssembly.instantiate
    WebAssembly.instantiate = (x, i) => (x instanceof WebAssembly.Module ? Inst(x, i) : no())
    WebAssembly.Module = new Proxy(WebAssembly.Module, { construct: no })
    const ev = (d) => 'event: x\\ndata: ' + JSON.stringify(d) + '\\n\\n'
    const body = ev({ type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 1 } } }) +
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
      ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi from workers' } }) +
      ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } })
    const fetch = async () => new Response(body)
    const req = { model: 'claude-x', system: '', maxTokens: 20, tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
    let failed = ''
    try { await tinChat('anthropic', { apiKey: 'k', retries: 0 }, { fetch })(req) } catch (e) { failed = String(e.message) }
    if (!/disallowed by embedder/.test(failed)) throw new Error('without the module the call must hit the embedder rule, got: ' + failed)
    useModelsModule(m)
    const r = await tinChat('anthropic', { apiKey: 'k', retries: 0 }, { fetch })(req)
    console.log(r.content[0].text)
  `
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.equal(out.trim(), 'hi from workers')
})

test('tin build --target cloudflare ships tin/std-models.wasm and worker.js hands it in', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-models-cf-'))
  try {
    const file = join(dir, 'hello.tin')
    writeFileSync(file, 'agent Hello {\n  model: "bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0"\n}\n')
    const r = buildTarget(file, readFileSync(file, 'utf8'), 'cloudflare', join(dir, 'out'))
    assert.ok(r.ok)
    const wasm = readFileSync(join(dir, 'out', 'tin/std-models.wasm'))
    assert.ok(WebAssembly.validate(wasm), 'std-models.wasm is a valid module')
    assert.ok(r.files.includes('tin/std-models.wasm'))
    const worker = readFileSync(join(dir, 'out', 'worker.js'), 'utf8')
    assert.match(worker, /import models from '\.\/tin\/std-models\.wasm'/)
    assert.match(worker, /useModelsModule\(models\)/)
    assert.ok(existsSync(join(dir, 'out', 'tin/tin-models.js')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('tin.ad tenants get the precompiled providers: runtime exports useModelsModule, main imports std-models.wasm', () => {
  const mods = runtimeModules()
  assert.match(mods['server.js'], /useModelsModule/)
  assert.ok(mods['tin/tin-models.js'])
  assert.match(TENANT_MAIN, /import models from '\.\/std-models\.wasm'/)
  assert.match(TENANT_MAIN, /useModelsModule\(models\)/)
})
