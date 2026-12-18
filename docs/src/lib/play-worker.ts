// The playground's engine: the real Tin compiler and runtime, in a Web Worker.
// A worker keeps the page responsive, and lets "Stop" kill a runaway program.

import { compile, CompileError } from '../../../src/compiler.ts'
import { describeError, hasJSPI, instantiate, TinPanic } from '../../../src/runtime.ts'
import { formatReport } from '../../../src/caps.ts'
import { envModels } from '../../../src/env-models.ts'
import type { ModelResolver } from '../../../src/models.ts'
import { isTinModel, standInModels } from '../../../src/stand-in.ts'
import { telemetryFromEnv } from '../../../src/otel.ts'
import { voiceModels } from '../../../src/voice-models.ts'
import { clientSecretConnect } from '../../../src/openai-realtime.ts'
import { scrub } from './voice-panel.ts'
import { routing } from '../../../src/routing.ts'
import { shownText } from '../../../src/approve-policy.ts'
import { bundlePlay, endpoints, isServer, MESH_NOTE, serveInTab, tabMesh, usesMesh } from './play-host.ts'
// the Tin model on this tab's GPU: WebLLM is imported only when a run picks it
import { webgpuProblem, webModelFetch, webSize, WEB_DEFAULT } from './tin-webgpu.ts'
import { workerVoiceHost } from '../../../src/voice-worker.ts'
// robots in a MuJoCo world: the engine loads only when a program declares `{ world: mujoco }`
import { browserRobotHost } from '../../../src/robot-browser.ts'
import mujocoWasm from '@mujoco/mujoco/mujoco.wasm?url'
// learned policies (onnx(...)): onnxruntime-web loads only when a program runs one
import ortWasm from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url'
// the same editor core as `tin lsp`: every error, hover types and docs, completion
import { analyze, complete, completionSource, hover } from '../../../src/analysis.ts'
import type { Analysis } from '../../../src/analysis.ts'

/** The files beside the open example, for `import "./other.tin"`. */
type Beside = { dir?: string; files?: Record<string, string> }
type Message =
  | ({ type: 'check'; id: number; src: string } & Beside)
  | ({ type: 'hover'; id: number; src: string; offset: number } & Beside)
  | ({ type: 'complete'; id: number; src: string; offset: number } & Beside)
  | { type: 'request'; method: string; path: string; body: string }
  | { type: 'run'; dir?: string; files?: Record<string, string>; src: string; file?: string; approve: 'ask' | 'yes' | 'no'; replay?: unknown; modelEnv?: Record<string, string>; voiceKeys?: { openai?: string; gemini?: string }; otelEnv?: Record<string, string>; test?: boolean; compileOnly?: boolean; reach?: string }
  | { type: 'reply'; id: number; value: string | boolean }

// the model stays loaded for as long as the worker lives: a second run of the same worker starts at once
let webFetch: typeof fetch | undefined

/**
 * The models a run's agents use. Tin names (and no model: line) are answered on this tab's GPU when the page asked for it
 * (TIN_WEBGPU, with TIN_WEB_SIZE for the visitor's pick), else by the offline mock (src/stand-in.ts), and the page is told
 * so. Other names go to the visitor's provider.
 */
async function runModels(env: Record<string, string> | undefined): Promise<ModelResolver> {
  let why: string | undefined
  const gpu = env?.TIN_WEBGPU && !(why = await webgpuProblem())
  if (why) post({ type: 'model-note', text: `[the Tin model can't run here: ${why}]\n` })
  const others: ModelResolver = env
    ? envModels((name) => env[name], gpu ? { fetch: (webFetch ??= webModelFetch((p) => post({ type: 'model-progress', ...p }))) } : {})
    : (wanted) => { throw new Error(`no model is set up here for '${wanted}': add a key under More, or use model: "tin:0.8b"`) }
  let said = false
  const standIn = standInModels(() => { if (!said) post({ type: 'mock' }); said = true }, others)
  // routing: `a | b` falls back and `route(by: …)` picks, as under tin run
  return routing((wanted) => {
    // an agent with no model: line uses the visitor's provider when they set one up
    if (wanted === '' && env?.TIN_MODEL && !isTinModel(env.TIN_MODEL)) return others(env.TIN_MODEL)
    if (!isTinModel(wanted) || !gpu) return standIn(wanted)
    const r = others(env!.TIN_WEB_SIZE ? `tin:${env!.TIN_WEB_SIZE}` : wanted || `tin:${WEB_DEFAULT}`)
    // the trace names the model that ran, not the CLI's build id the `tin` provider resolves to
    return r && { ...r, model: `tin:${webSize(r.model)} (in this tab)` }
  })
}

// the visitor's voice keys, in this worker's memory only: nothing sent to the page may carry one
let secrets: string[] = []
const post = (msg: any, transfer?: Transferable[]) => {
  for (const f of ['message', 'text', 'line', 'output'] as const) if (secrets.length && typeof msg[f] === 'string') msg[f] = scrub(msg[f], secrets)
  ;(self as unknown as Worker).postMessage(msg, transfer ?? [])
}
/** Voice agents' providers, with the keys typed into the voice section (never the program's, never the text agents'). */
function voiceFor(keys: { openai?: string; gemini?: string }) {
  secrets = [keys.openai, keys.gemini].filter((k): k is string => !!k)
  const env: Record<string, string | undefined> = { OPENAI_API_KEY: keys.openai, GEMINI_API_KEY: keys.gemini }
  return voiceModels((name) => env[name], { openaiConnect: (key, model) => clientSecretConnect(key, model, { note: (text) => post({ type: 'out', text: `[${text}]\n` }) }) })
}
// talking agents: mic() and speaker() are the page's, through messages (audio APIs are page-only)
let audio: ReturnType<typeof workerVoiceHost> | undefined
const replies = new Map<number, (value: any) => void>()
let nextAsk = 0

/**
 * Ask the page something only it can do (prompt the user), and wait for the answer. `signal` aborted: nobody waits any
 * more (the asking task was stopped), so the page is told to close the question (`ask-gone`) and the answer is no.
 */
function askPage<T>(kind: 'input' | 'approve', prompt: string, detail?: unknown, signal?: AbortSignal): Promise<T> {
  const id = ++nextAsk
  post({ type: 'ask', id, kind, prompt, detail })
  return new Promise((resolve) => {
    replies.set(id, resolve)
    signal?.addEventListener('abort', () => {
      if (!replies.delete(id)) return
      post({ type: 'ask-gone', id })
      resolve(false as T)
    }, { once: true })
  })
}

function build(src: string, beside: Beside, tests = false, file = 'playground.tin') {
  const t0 = performance.now()
  const joined = bundlePlay(file, src, beside.dir, beside.files)
  const result = compile(joined.src, file, { tests, segments: joined.segments, serve: isServer(src) })
  return { result, ms: performance.now() - t0 }
}

let last: { src: string; a: Analysis } | undefined
function analyzed(src: string, beside: Beside): Analysis {
  let joined: { src: string; segments?: ReturnType<typeof bundlePlay>['segments'] } = { src }
  try { joined = bundlePlay('playground.tin', src, beside.dir, beside.files) } catch {}
  return analyze(joined.src, 'playground.tin', { segments: joined.segments })
}
const analysisOf = (src: string, beside: Beside): Analysis => (last?.src === src ? last.a : (last = { src, a: analyzed(src, beside) }).a)
// the server of this run, once its program is being served
let server: ReturnType<typeof serveInTab> | undefined

self.onmessage = async (event: MessageEvent<Message>) => {
  const msg = event.data
  if (audio?.handle(msg)) return
  if (msg.type === 'reply') {
    replies.get(msg.id)?.(msg.value)
    replies.delete(msg.id)
    return
  }
  if (msg.type === 'request') {
    try {
      if (msg.method === 'WS') server?.message(msg.path, msg.body)
      else await server?.request(msg.method, msg.path, msg.body)
    } catch (e) {
      post({ type: 'out', text: `${describeError(e)}\n` })
    }
    return
  }
  if (msg.type === 'check') {
    try {
      const { result, ms } = build(msg.src, msg)
      post({ type: 'checked', id: msg.id, ok: true, bytes: result.wasm.length, ms })
    } catch (e) {
      if (e instanceof CompileError) {
        // the compiler's own list, or the editor core's (which also gets past a syntax error's line)
        let diagnostics = e.diagnostics
        try {
          const found = analysisOf(msg.src, msg).diagnostics
          if (found.length && found[0].message === e.diagnostic.message) diagnostics = found
        } catch {}
        post({ type: 'checked', id: msg.id, ok: false, message: e.message, diagnostic: e.diagnostic, diagnostics })
      } else post({ type: 'checked', id: msg.id, ok: false, message: String((e as Error)?.message ?? e) })
    }
    return
  }
  if (msg.type === 'hover') {
    let h
    try {
      h = hover(analysisOf(msg.src, msg), msg.offset)
    } catch {}
    post({ type: 'hovered', id: msg.id, hover: h })
    return
  }
  if (msg.type === 'complete') {
    let items: { label: string; kind: string; detail: string; doc?: string }[] = []
    try {
      const patched = completionSource(msg.src, msg.offset)
      const base = patched === msg.src ? analysisOf(msg.src, msg) : analyzed(patched, msg)
      items = complete(base.parsed ? base : analysisOf(msg.src, msg), msg.offset, msg.src).slice(0, 200)
    } catch {}
    post({ type: 'completed', id: msg.id, items })
    return
  }
  // run. A file with test blocks and no main (or a link that asks for it) runs like `tin test`.
  const testMode = msg.test || (/^test\s+"/m.test(msg.src) && !/^fn\s+main\s*\(/m.test(msg.src))
  let wasm: Uint8Array
  try {
    // a snippet run in its chapter keeps its own file name, so an error points where the page says
    const { result, ms } = build(msg.src, msg, testMode, msg.file)
    wasm = result.wasm
    const env = msg.modelEnv
    audio = workerVoiceHost(post, { models: voiceFor(msg.voiceKeys ?? {}), events: (e) => { if (e.type !== 'audio' && e.type !== 'usage') post({ type: 'voice-event', event: e }) } })
    // telemetry: spans to the trace pane (console) and/or an OTLP endpoint with fetch; each span goes out as it ends
    const oe = msg.otelEnv
    const telemetry = oe ? telemetryFromEnv((name) => oe[name], { simple: true, service: 'tin-playground', writeErr: (s) => post({ type: 'trace', line: s.trimEnd() }) }) : undefined
    const models = await runModels(msg.modelEnv)
    const mesh = usesMesh(msg.src) ? tabMesh() : undefined
    if (mesh) post({ type: 'out', text: MESH_NOTE })
    const instance = await instantiate(wasm, {
      mesh,
      telemetry,
      // each frame is the scene at one moment of simulated time, for the page's canvas
      robots: browserRobotHost({ wasmUrl: mujocoWasm, ortWasmUrl: ortWasm, onFrame: (f) => post({ type: 'frame', w: f.w, h: f.h, t: f.t, robot: f.robot, rgba: f.rgba }, [f.rgba.buffer]) }),
      voice: audio.host,
      write: (text) => post({ type: 'out', text }),
      trace: (line) => post({ type: 'trace', line }),
      input: (prompt) => askPage<string>('input', prompt),
      approve: async (tool, input, context) => {
        if (msg.approve !== 'ask') return msg.approve === 'yes'
        return askPage<boolean>('approve', `Allow ${tool}(${shownText(JSON.stringify(input))})?`, { tool, input }, context?.signal)
      },
      replay: msg.replay as any,
      // bring your own key: it lives in this worker's memory and goes only to the chosen provider
      models,
      // the reply as it streams (the provider's deltas), tool calls and results, as they happen
      events: (event) => post({ type: 'agent-event', event }),
      compile,
    })
    post({
      type: 'compiled',
      bytes: wasm.length,
      ms,
      wasm,
      tools: instance.toolSpecs(),
      caps: formatReport(result.capabilities.report()),
      // `tin caps --reach <name>`: who can reach one function (learn snippets run it in the page)
      reach: msg.reach ? result.capabilities.whoReaches(msg.reach) ?? null : undefined,
      jspi: hasJSPI,
    })
    const t0 = performance.now()
    // a `tin caps` / `tin tools` snippet: the report is the result, so don't run main
    if (msg.compileOnly) return post({ type: 'done', ms: 0 })
    if (isServer(msg.src) && result.meta.server) {
      // like `tin serve`, without a port: a guarded tool is asked about on an agent's socket (an approve message, answered
      // by typing {"type":"approve","id":"a1","ok":true} into it) and denied on a request (src/serve-approve.ts)
      server = serveInTab({
        wasm: new WebAssembly.Module(wasm as BufferSource), wasmBytes: wasm, models: () => models, telemetry: telemetry ?? null,
        log: (line) => post({ type: 'out', text: line + '\n' }), runtime: { events: (event) => post({ type: 'agent-event', event }), trace: (line) => post({ type: 'trace', line }), compile, mesh },
      }, (e) => post(e))
      post({ type: 'serving', endpoints: endpoints(result.meta) })
      return
    }
    if (testMode) {
      // like `tin test`: each test block in a fresh instance; a test fails if it panics
      const tests = result.meta.tests ?? []
      let failed = 0
      for (const t of tests) {
        let output = ''
        try {
          const fresh = await instantiate(wasm, {
            write: (text) => (output += text),
            replay: msg.replay ? structuredClone(msg.replay) as any : undefined,
            approve: async (tool, input, context) => (msg.approve === 'ask' && msg.modelEnv?.TIN_WEBGPU ? askPage<boolean>('approve', `Allow ${tool}(${shownText(JSON.stringify(input))})?`, { tool, input }, context?.signal) : msg.approve === 'yes'),
            models,
            mesh,
            compile,
          })
          await fresh.run(t.export)
          post({ type: 'out', text: `✔ ${t.name}\n` })
        } catch (e) {
          failed++
          let text = `✖ ${t.name}\n    ${describeError(e)}\n`
          if (output) text += output.trimEnd().split('\n').map((l) => '    | ' + l).join('\n') + '\n'
          post({ type: 'out', text })
        }
      }
      post({ type: 'out', text: `\n${tests.length - failed} passed, ${failed} failed\n` })
      post({ type: 'done', ms: performance.now() - t0 })
      return
    }
    try {
      await instance.run()
      await telemetry?.shutdown(3000)
      post({ type: 'done', ms: performance.now() - t0 })
    } catch (e) {
      post({ type: 'failed', kind: e instanceof TinPanic ? 'panic' : 'runtime error', message: describeError(e), ms: performance.now() - t0 })
    }
  } catch (e) {
    if (e instanceof CompileError) post({ type: 'compile-error', message: e.message, diagnostic: e.diagnostic })
    // an import that cannot be joined says why in its own words
    else post({ type: 'compile-error', message: /import/.test((e as Error)?.message) ? String((e as Error).message) : 'internal compiler error: ' + String((e as Error)?.stack ?? e) })
  }
}
