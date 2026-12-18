// Which Tin host imports each WASI/native shim answers, as data (no node:*): src/wasi.ts links with it, and the tin.ad
// registry (src/pkg-analyze.ts) uses it to say which targets a package builds for without running the linker.

/**
 * Which shim (wasi-shim/, one OS backend per build):
 * - `p2`: WASI 0.2 (wasi:cli/io/clocks/random@0.2.6) — `--target wasi`, wrapped into a component by componentize();
 * - `p2serve`: a `server` (src/wasi-serve.ts) as a wasi:http/incoming-handler component for `wasmtime serve`;
 * - `p2http`: `p2` plus wasi:http/outgoing-handler — `--target wasi` for programs that use fetch() or http() (run with `wasmtime run -S http`);
 * - `wasi`: WASI preview 1 — `--target wasi --preview1`;
 * - `abi`: only the Tin Host ABI v1 `tinhost.*` imports (wasi-shim/src/host_abi.rs).
 * - `wasisql` / `p2sql`: `wasi` / `p2` with SQLite compiled in (std/sqlite; wasi-shim/build.rs), only for programs that use it.
 */
export type ShimFlavor = 'wasi' | 'p2' | 'p2http' | 'p2serve' | 'abi' | 'abiserve' | 'wasisql' | 'p2sql'

export const ROBOT = ['robot_open', 'robot_error', 'robot_set', 'robot_step', 'robot_q', 'robot_qd', 'robot_time', 'robot_base', 'robot_close', 'robot_cmd']
export const POLICY = ['policy_open', 'policy_error', 'policy_set', 'policy_act', 'policy_out', 'policy_name', 'policy_close']
/** std/mesh's host imports (src/mesh-host.ts). A native program answers them all (src/native/mesh.c), and so does a native server, through its one mesh process (src/native/mesh_ipc.c). */
export const MESH = ['mesh_peers', 'mesh_ask', 'mesh_put', 'mesh_sub', 'mesh_next', 'mesh_estop', 'mesh_serve', 'mesh_take', 'mesh_answer', 'mesh_devices', 'mesh_rpc', 'mesh_act', 'mesh_events', 'mesh_mount', 'mesh_emit', 'mesh_bt_open', 'mesh_bt_peers', 'mesh_bt_send', 'mesh_bt_receive', 'mesh_bt_serve']
export const HTTP = ['http_start', 'http_head', 'http_headers', 'http_read', 'http_error', 'http_close']
/** std/sqlite: the Host ABI shim forwards it (--native links SQLite); WASI builds do not have it yet */
export const SQLITE = ['sqlite_open', 'sqlite_answer', 'sqlite_run', 'sqlite_close']
/** ws "/p" { ... } handler routes: the hub of a native server (wasi-shim/src/hub.rs) */
/** std TCP: the Host ABI shims forward it (src/native/tcp.c) */
export const TCP = ['tcp_connect', 'tcp_listen', 'tcp_accept', 'tcp_port', 'tcp_remote', 'tcp_write', 'tcp_read', 'tcp_line', 'tcp_data', 'tcp_error', 'tcp_timeout', 'tcp_close']
/** std UDP and DNS */
export const UDP = ['udp_bind', 'udp_port', 'udp_send', 'udp_recv', 'udp_data', 'udp_from', 'udp_from_port', 'udp_error', 'udp_timeout', 'udp_close', 'dns_resolve']
/** std wsConnect, the WebSocket client: the Host ABI shims forward it (src/native/wsc.c) */
export const WSC = ['wsc_open', 'wsc_send', 'wsc_recv', 'wsc_data', 'wsc_error', 'wsc_close']
/** voice agents and audio: a native build answers them with its own runtime (src/wasi-voice.ts), WASI not at all */
export const VOICE = ['voice_new', 'voice_open', 'voice_talk', 'voice_say', 'voice_see', 'voice_send', 'voice_next', 'voice_interrupt', 'voice_stop', 'voice_save', 'audio_mic', 'audio_read', 'audio_speaker', 'audio_play', 'audio_clear', 'audio_seconds', 'audio_rate', 'audio_tone', 'audio_silence', 'audio_level']
export const WSP = ['wsp_accept', 'wsp_route', 'wsp_head', 'wsp_next', 'wsp_data', 'wsp_code', 'wsp_reason', 'wsp_send', 'wsp_close', 'wsp_sub', 'wsp_pub', 'wsp_buffered', 'wsp_done', 'wsp_panic']
/** Host imports some shims answer beyond the pure ones (the network): which, per flavor. */
export const ANSWERED_BY: Partial<Record<ShimFlavor, Set<string>>> = {
  abi: new Set(['fetch', 'fetch_ok', ...HTTP, ...ROBOT, ...SQLITE, ...TCP, ...UDP, ...MESH, ...WSC, 'wsc_poll', 'fs_wav_sizes']),
  abiserve: new Set(['fetch', 'fetch_ok', ...HTTP, ...SQLITE, ...WSP, ...TCP, ...UDP, ...MESH, ...WSC, 'ws_recv_within', 'wsc_poll', 'ws_send_bin', 'ws_max', 'ws_close']),
  p2http: new Set(['fetch', 'fetch_ok', ...HTTP]),
  p2serve: new Set(['fetch', 'fetch_ok', ...HTTP]),
  wasisql: new Set(SQLITE),
  p2sql: new Set(SQLITE),
}
/** Host imports a native executable answers that `--target wasi` cannot yet (they need the network). */
export const NATIVE_ONLY = ANSWERED_BY.abi!

/** Host functions that need an event loop, the network or JavaScript: not on WASI (yet). */
export const NOT_ON_WASI: Record<string, string> = {
  // agent_ask / agent_try are lowered to the agent runtime tin build compiles in (src/wasi-agents.ts compileNoJs)
  // json_decode (fromJson) is lowered to the Tin decoders tin build compiles in (src/wasi-agents.ts decodeSource)
  json_decode: 'fromJson (without its decoders: build with tin build)',
  agent_ask: 'agents (without the agent runtime: build with tin build)', agent_try: 'A.try (agents)', agent_save: 'A.save (without the agent runtime: build with tin build)', agent_restore: 'A.restore (without the agent runtime: build with tin build)',
  fetch: 'fetch()', fetch_ok: 'fetch()',
  ...Object.fromEntries(SQLITE.map((h) => [h, 'std/sqlite'])),
  ...Object.fromEntries(HTTP.map((h) => [h, 'http()'])),
  ...Object.fromEntries(VOICE.map((h) => [h, 'voice agents and audio'])),
  js_call: 'import js / extern fn', extern_call: 'extern fn', fuel: 'agent-written code',
  ...Object.fromEntries(ROBOT.map((h) => [h, 'robot worlds other than the built-in kinematic one (MuJoCo)'])),
  ...Object.fromEntries(POLICY.map((h) => [h, 'learned robot policies other than onnx("<file>.onnx") with a literal path and onnx("holosoma") (microduck, hub, remote, agidiy, cosmos, lerobot)'])),
  robot_camera: 'robot camera images (arm.camera, arm.look)',
  robot_body: 'robot scene bodies (arm.body)',
  ...Object.fromEntries(MESH.map((h) => [h, 'the mesh (std/mesh)'])),
  ...Object.fromEntries(WSC.map((h) => [h, 'wsConnect (a WebSocket client)'])),
  ...Object.fromEntries(UDP.map((h) => [h, 'UDP sockets and DNS (udpBind, resolve)'])),
  ...Object.fromEntries(TCP.map((h) => [h, 'TCP sockets (tcpConnect, tcpListen)'])),
  ...Object.fromEntries(WSP.map((h) => [h, 'ws routes with handlers (ws "/p" { ... })'])),
  // an approval question on an agent's socket (src/wasi-endpoints.ts ASK_FNS): only a native server has the socket
  ws_recv_within: 'WebSocket routes',
  // what the voice runtime of a native build uses besides (src/wasi-voice.ts)
  wsc_poll: 'voice agents and audio', fs_wav_sizes: 'voice agents and audio', ws_send_bin: 'voice agents and audio', ws_max: 'voice agents and audio', ws_close: 'voice agents and audio',

}


/** The `tin` module's import names of a wasm module (the import section only; no WebAssembly.Module, so it runs where compiling is not allowed). */
export function importNames(wasm: Uint8Array): string[] {
  let at = 8
  const u32 = () => {
    let r = 0, shift = 0, b
    do {
      b = wasm[at++]
      r += (b & 0x7f) * 2 ** shift
      shift += 7
    } while (b & 0x80)
    return r
  }
  const name = () => {
    const n = u32()
    const s = new TextDecoder().decode(wasm.subarray(at, at + n))
    at += n
    return s
  }
  const out: string[] = []
  while (at < wasm.length) {
    const id = wasm[at++]
    const size = u32()
    const end = at + size
    if (id === 2) {
      for (let n = u32(); n > 0; n--) {
        const mod = name()
        const field = name()
        const kind = wasm[at++]
        if (kind === 0) u32()
        else if (kind === 1) { at++; const f = wasm[at++]; u32(); if (f & 1) u32() }
        else if (kind === 2) { const f = wasm[at++]; u32(); if (f & 1) u32() }
        else if (kind === 3) at += 2
        else if (kind === 4) { at++; u32() }
        if (mod === 'tin') out.push(field)
      }
      return out
    }
    at = end
  }
  return out
}
