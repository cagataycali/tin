// src/nojs-info.ts is the docs' one list of what needs a JavaScript host: check it against what the
// builds refuse, and that the pages use it instead of their own (stale) sentences.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { agentsSource, compileNoJs, WasiAgentsError } from '../src/wasi-agents.ts'
import { NO_JS_GAPS, noJsSentence } from '../src/nojs-info.ts'
import { NOT_ON_WASI } from '../src/wasi.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

test('every gap the WASI/native linker refuses is in the docs list', () => {
  const listed = NO_JS_GAPS.map((g) => g.what).join(' | ')
  for (const reason of new Set(Object.values(NOT_ON_WASI))) {
    // answered on both (abi, p2http; std/sqlite: abi, wasisql/p2sql), or lowered to the agent runtime (or fromJson's decoders) tin build compiles in
    if (reason === 'fetch()' || reason === 'http()' || reason === 'std/sqlite' || reason.startsWith('agents (') || reason.startsWith('A.try') || reason.startsWith('A.save (') || reason.startsWith('A.restore (') || reason.startsWith('fromJson (')) continue
    const key = reason.includes('A.try') ? 'A.try' : reason.includes('save') ? 'A.save' : reason.includes('voice') ? 'voice' : reason.includes('extern') ? 'extern fn' : reason.includes('agent-written') ? 'code: true' : reason
    assert.ok(listed.includes(key), `${reason} (NOT_ON_WASI) is missing from src/nojs-info.ts`)
  }
})

test('the agent features the agent runtime refuses are in the docs list', () => {
  const src = 'agent A { model: "mock"\n  code: true }\nfn main() { print(A.ask("q")) }\n'
  const r = compile(src, 't.tin')
  assert.throws(() => agentsSource(r.meta, (id) => r.typeNames![id]), WasiAgentsError, 'code: true')
  assert.ok(NO_JS_GAPS.some((g) => g.what.includes('code: true')))
  // voice agents: a WASI build refuses them, a native one (sourceDir) has their runtime, but for gemini-live: and bedrock-sonic:
  const voice = 'voice agent V { model: "mock" }\nfn main() {\n  let s = V.open()\n  s.stop()\n}\n'
  assert.throws(() => compileNoJs(voice, 'v.tin', {}), (e: unknown) => e instanceof WasiAgentsError && /voice agent V needs audio devices/.test(e.message))
  assert.ok(NO_JS_GAPS.some((g) => g.what === 'voice agents and audio' && g.where === 'wasi'))
  assert.doesNotThrow(() => compileNoJs(voice, 'v.tin', { sourceDir: '.' }))
  for (const [model, gap] of [['gemini-live:gemini-3.8-live', 'gemini-live:'], ['bedrock-sonic:amazon.nova-sonic-v1:0', 'bedrock-sonic:']]) {
    assert.throws(() => compileNoJs(voice.replace('"mock"', `"${model}"`), 'v.tin', { sourceDir: '.' }), (e: unknown) => e instanceof WasiAgentsError && e.message.includes(gap.slice(0, -1)))
    assert.ok(NO_JS_GAPS.some((g) => g.what.includes(gap) && g.where === 'native'), gap)
  }
})

test('ref/cli and ref/language carry no list of gaps, and none says agents need JavaScript', () => {
  for (const page of ['docs/src/pages/ref/cli.astro', 'docs/src/pages/ref/language.astro']) {
    const s = readFileSync(join(root, page), 'utf8')
    assert.doesNotMatch(s, /noJsSentence|What Tin does not have|Not in Tin|Without JavaScript/, page)
    assert.doesNotMatch(s, /Agents and <code>import js<\/code> need the JavaScript host|refused, as under WASI: agents|only for programs without\s+agents/, page)
  }
  assert.match(noJsSentence(), /^Without a JavaScript host \(WASI and native\) Tin runs agents with tools/)
})

test('nothing of "Left for hosts without JavaScript" is left, and the feature rows have no such row', () => {
  // what was delivered (tool types, request spans, spawn in a server, native WebSocket routes) must not come back as a gap
  const planned = NO_JS_GAPS.filter((g) => !g.why).map((g) => g.what)
  // the WebSocket client is new, not an old gap come back; it runs natively, and WASI has no upgrade by design
  // NET: TCP / UDP sockets are new too (their WASI host is planned in the NET lane)
  for (const w of planned) assert.match(w, /robot|the mesh|^wsConnect|^TCP sockets|^UDP sockets|gemini-live/, `${w}: a planned gap outside the robot rows (tracked with the robot rows), the mesh (MESH lane, docs/design/mesh.md §7), wsConnect, sockets and gemini-live: natively`)
  assert.ok(NO_JS_GAPS.some((g) => g.what === 'WebSocket routes' && g.where === 'wasi' && g.why), 'WebSockets on WASI stay by design')
  assert.ok(!NO_JS_GAPS.some((g) => g.what === 'WebSocket routes' && g.where !== 'wasi'), 'native WebSocket routes work')
  assert.ok(!NO_JS_GAPS.some((g) => /mesh inside a server/.test(g.what)), 'a native server uses the mesh (tests/mesh-native-server.test.ts)')
  // the feature rows are internal test data: docs/src/data/truth.json
  const status = readFileSync(join(root, 'docs/src/data/truth.json'), 'utf8')
  assert.doesNotMatch(status, /"name": "Left for hosts without JavaScript"/)
  assert.match(status, /its WebSocket routes \(RFC 6455\), handlers that spawn, and the request spans tin serve makes/)
})
