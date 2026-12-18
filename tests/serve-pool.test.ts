// src/serve-pool.ts: plain routes reuse wasm memories, and no request can tell (every answer the same as with a
// fresh memory each time); agent servers and anything that may outlive its call are never pooled.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../src/compiler.ts'
import { createHandler } from '../src/serve.ts'
import { poolable } from '../src/serve-pool.ts'

const build = (src: string) => compile(src, 'main.tin', { serve: true }).wasm

// /fill/:n allocates n numbers and sums them; /big grows memory past its first pages; /boom panics mid-route;
// /seen answers from a fresh array, so leftovers from an earlier request would show up in it
const SRC = `server S grants [net.listen(8080)] {
  get "/fill/:n" (req) => {
    let n = parseInt(req.params.getOr("n", "0")).or(0)
    var xs: int[] = []
    for i in 0..n { xs.push(i * 7 % 13) }
    var s = 0
    for x in xs { s += x }
    "sum {s} of {xs.len}"
  }
  get "/big" (req) => {
    var xs: int[] = []
    for i in 0..300000 { xs.push(i) }
    "big {xs.len}"
  }
  get "/boom" (req) => {
    let xs = [1, 2]
    "never {xs[5]}"
  }
  get "/seen" (req) => {
    var xs: int[] = filled(64, 0)
    var nonzero = 0
    for x in xs { if x != 0 { nonzero += 1 } }
    "nonzero {nonzero}"
  }
}
`

async function answers(pooled: boolean, paths: string[]): Promise<string[]> {
  const wasm = build(SRC)
  const h = createHandler({ wasm: new WebAssembly.Module(wasm as BufferSource), ...(pooled ? { wasmBytes: wasm } : {}), log: () => {} })
  const out: string[] = []
  for (const p of paths) {
    const r = await h.fetch(new Request(`http://x${p}`))
    out.push(`${r.status} ${await r.text()}`)
  }
  return out
}

test('a plain server pools its memory; a route that asks an agent or spawns a task does not, even next to plain ones', () => {
  assert.ok(poolable(build(SRC))!.local.has('route:0'))
  const agent = poolable(build('agent A { model: "mock" }\nserver S grants [net.listen(8080), model] {\n  get "/" (req) => "plain"\n  post "/ask" (req) => A(req.body)\n}\n'))!
  assert.deepEqual([agent.local.has('route:0'), agent.local.has('route:1')], [true, false])
  const tasks = poolable(build('fn work(x: int): int => x + 1\nserver S grants [net.listen(8080)] {\n  get "/" (req) => {\n    let t = spawn work(1)\n    "t"\n  }\n}\n'))
  assert.equal(tasks?.local.has('route:0') ?? false, false)
})

test('a server with an agent keeps instances for its plain routes only: every answer is a fresh instance\'s', async () => {
  const src = 'agent A { model: "mock" }\n' + SRC.replace('server S grants [net.listen(8080)] {', 'server S grants [net.listen(8080), model] {\n  post "/ask" (req) => A(req.body)')
  const wasm = build(src)
  const make = (pooled: boolean) => createHandler({ wasm: new WebAssembly.Module(wasm as BufferSource), ...(pooled ? { wasmBytes: wasm } : {}), log: () => {} })
  const paths = ['/fill/40', '/seen', 'ask', '/fill/7', '/boom', '/seen', 'ask', '/fill/300']
  const run = async (h: ReturnType<typeof make>) => {
    const out: string[] = []
    for (const p of paths) {
      const r = p === 'ask' ? await h.fetch(new Request('http://x/ask', { method: 'POST', body: 'add 2 and 3' })) : await h.fetch(new Request(`http://x${p}`))
      out.push(`${r.status} ${await r.text()}`)
    }
    return out
  }
  assert.deepEqual(await run(make(true)), await run(make(false)))
})

test('pooled memories are indistinguishable from fresh ones: the same answers, request for request', async () => {
  const paths: string[] = []
  for (let i = 0; i < 40; i++) paths.push(['/fill/' + (i * 37) % 500, '/seen', '/boom', '/big', '/fill/3', '/seen'][i % 6])
  const fresh = await answers(false, paths)
  const pooled = await answers(true, paths)
  assert.deepEqual(pooled, fresh)
  assert.ok(pooled.every((a) => !a.startsWith('200 nonzero') || a === '200 nonzero 0'), 'no leftover bytes reach a new array')
  assert.ok(pooled.some((a) => a.startsWith('500')), 'the panic route answered 500')
})

test('a reused memory starts zeroed; one that grew is never reused', () => {
  const p = poolable(build(SRC))!
  const m = p.take()
  new Uint8Array(m.buffer).fill(7, 0, 4096)
  p.give(m)
  const again = p.take()
  assert.equal(again, m)
  assert.ok(new Uint8Array(again.buffer).every((b) => b === 0))
  again.grow(1)
  p.give(again)
  assert.notEqual(p.take(), again)
})

test('a kept instance is put back to the bytes and globals of a fresh one; one whose memory grew is not kept', async () => {
  const { instantiate } = await import('../src/runtime.ts')
  const p = poolable(build(SRC))!
  const req = (path: string, params: Record<string, string> = {}) => ({ method: 'GET', path, params, query: {}, headers: {}, body: '', bodyBytes: new Uint8Array(0) })
  const memA = p.take()
  const a = await instantiate(p.module, { memory: memA })
  const fresh = new Uint8Array(memA.buffer).slice()
  assert.equal(await a.callRoute(0, req('/fill/400', { n: '400' })), 'sum 2395 of 400')
  assert.notDeepEqual(new Uint8Array(memA.buffer), fresh, 'the route wrote to its memory')
  assert.equal(a.recycle(), true)
  assert.deepEqual(new Uint8Array(memA.buffer), fresh)
  // again, the same answer from the same instance
  assert.equal(await a.callRoute(0, req('/fill/400', { n: '400' })), 'sum 2395 of 400')
  assert.equal(a.recycle(), true)
  assert.equal(await a.callRoute(1, req('/big')), 'big 300000')
  assert.equal(a.recycle(), false, 'its memory grew')
  // a module without __heap (not from the pool) is never recycled
  const plain = await instantiate(new WebAssembly.Module(build(SRC) as BufferSource))
  assert.equal(plain.recycle(), false)
})
