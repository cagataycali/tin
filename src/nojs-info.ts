// What Tin cannot do yet without a JavaScript host (`tin build --target wasi`, `tin build --native`): one list,
// read by the docs (install, ref/cli, ref/language) so the pages say the same thing, and checked by
// tests/nojs-info.test.ts against what the build actually refuses (src/wasi.ts NOT_ON_WASI, src/wasi-agents.ts).

export interface NoJsGap {
  /** what it is, as a short phrase for a sentence */
  what: string
  /** where it is missing: both, or only one of the two targets */
  where: 'both' | 'wasi' | 'native'
  /** set when it is missing by design: the reason, as a short phrase (else it is planned) */
  why?: string
}

export const NO_JS_GAPS: NoJsGap[] = [
  { what: 'WebSocket routes', where: 'wasi', why: 'wasi:http 0.2 has no connection upgrade' },
  { what: 'code: true agents (agent-written code)', where: 'both', why: 'running code the model wrote needs the Tin compiler and a wasm engine inside the program' },
  { what: 'voice agents and audio', where: 'wasi', why: 'a WASI module has no WebSocket client for the realtime model and starts no programs for audio devices (natively they run)' },
  { what: 'voice agents on gemini-live:', where: 'native' },
  { what: 'voice agents on bedrock-sonic:', where: 'native', why: 'Nova Sonic streams both ways over HTTP/2 with every event signed, which only the Node host speaks' },
  { what: 'robot worlds other than the built-in kinematic one (MuJoCo)', where: 'wasi' },
  { what: 'robot worlds feetech and py', where: 'both' },
  { what: 'learned robot policies other than onnx("<file>.onnx") with a literal path and onnx("holosoma") (microduck, hub, remote, agidiy, cosmos, lerobot)', where: 'both' },
  { what: 'robot camera images (arm.camera, arm.look)', where: 'both' },
  { what: 'wsConnect (a WebSocket client)', where: 'wasi', why: 'wasi:http 0.2 has no connection upgrade' },
  { what: 'TCP sockets (tcpConnect, tcpListen)', where: 'wasi' },
  { what: 'UDP sockets and DNS (udpBind, resolve)', where: 'wasi' },
  { what: 'ws routes with handlers (ws "/p" { ... })', where: 'wasi', why: 'wasi:http 0.2 has no connection upgrade' },
  { what: 'robot scene bodies (arm.body)', where: 'both' },
  { what: 'the mesh (std/mesh)', where: 'wasi' },
  { what: 'import js / py and extern fn', where: 'wasi', why: 'a WASI module starts no programs (natively they run in a node or python3 process)' },
  { what: 'import mcp', where: 'wasi', why: 'a WASI module starts no programs, and has no HTTP client in the p1 build' },
]

/** What does work without JavaScript, for the same sentence. */
export const NO_JS_WORKS = 'agents with tools, memory, typed replies, fromJson, A.try, A.save / restore, guarded tools and agents as tools (the mock model and real ones), spawn and tasks, approve, files (with the directories the runner gives: wasmtime --dir), panics with their backtrace (a panic inside a tool fn, a division by zero included, is that tool\u2019s error for the model, as under tin run; a stack overflow still ends the program), agents made with fresh() or agent { ... } freed when the last value holding them goes, fetch() and http(), telemetry spans (console, or OTLP/HTTP JSON when the program uses the network), and servers with their agent endpoints (POST /agents/<Name>, its event stream sent as it happens, and /mcp, with the server\u2019s own tool fns beside its agents) and the request spans tin serve makes; natively, WebSocket routes, the WebSocket client (wsConnect), import mcp, the mesh inside a server, import js / py (through a node or python3 process beside the program, servers included), and voice agents on mock and openai-realtime: (sessions, talk() with WAV files or sox, and a server\u2019s voice socket) too'

/** One sentence for the docs. */
export function noJsSentence(): string {
  const where = (g: NoJsGap) => (g.where === 'both' ? '' : ` (${g.where === 'wasi' ? 'WASI' : 'native'})`)
  const list = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}` : xs[0])
  const planned = NO_JS_GAPS.filter((g) => !g.why).map((g) => g.what + where(g))
  const never = NO_JS_GAPS.filter((g) => g.why).map((g) => `${g.what}${where(g)}, because ${g.why}`)
  return `Without a JavaScript host (WASI and native) Tin runs ${NO_JS_WORKS}.${planned.length ? ` Not yet: ${list(planned)}.` : ''} Not without JavaScript, by design: ${never.join('; ')}.`
}
