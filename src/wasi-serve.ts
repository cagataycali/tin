// A `server` without JavaScript: the router and the response encoding that src/serve.ts does in JS for
// Node/Workers, written as Tin source and compiled into the module, so a WASI component (wasi:http
// incoming-handler, `wasmtime serve`) or a native executable can answer requests with no JS host.
//
// compileWasiServer compiles twice: the first pass gives each route's return type (meta.types), the second
// adds `__tin_serve(method, target, headers, body): string` — routing in src/serve.ts's order, the Request
// value, and the result turned into a response exactly as serve.ts toResponse does (string → text/plain,
// Response as given, void → 204, Result → 200/400, anything else → JSON.stringify(v, null, 2) + "\n").
// The answer is one string: "status\n" + "name: value\n" lines + "\n" + body (an agent endpoint's event stream is written
// as it happens instead, and its answer only ends it: src/wasi-endpoints.ts).
//
// The server's own endpoints (GET /, /agents/<Name>, /mcp) come from src/wasi-endpoints.ts, and so does how its guarded
// calls are decided (APPROVE_FNS): approve f() calls it (APPROVE_VIA), and so does the agent loop (serverGuards).
// A native server's voice agents talk on their sockets (src/wasi-voice.ts VOICE_SOCKET, as src/serve.ts voiceSocket).
// Refused at build time with a reason: ws routes (wasi:http 0.2 has no WebSocket), and on WASI voice agents with an
// endpoint; natively, voice agents on gemini-live: or bedrock-sonic:.

import { compile, type CompileOptions, type CompileResult } from './compiler.ts'
import type { TypeDesc } from './ir.ts'
import { agentsSource, catchesPanics, decodeSource, mockModelCount, noJsLast, NOT_APPROVED } from './wasi-agents.ts'
import { otelSource } from './wasi-otel.ts'
import { endpointsSource, servedTools } from './wasi-endpoints.ts'
import { allAnswered, hasInterop, interopFlags } from './wasi-interop.ts'
import { VOICE_SOCKET, voiceExports, voiceModels, voiceRefusal, voiceSource } from './wasi-voice.ts'
import { tokenize } from './lexer.ts'
import { toolAnnotations } from './mcp-server.ts'

export class WasiServeError extends Error {}

type Meta = CompileResult['meta']

/** Routes in matching order: more static segments first, then declaration order (serve.ts ordered()). */
function ordered<T extends { path: string }>(routes: T[]): { r: T; i: number }[] {
  // more fixed segments first; with as many, a route without a *rest before one with it
  const statics = (p: string) => 2 * p.split('/').filter((s) => s && !s.startsWith(':') && !s.startsWith('*')).length + (p.includes('/*') ? 0 : 1)
  return routes.map((r, i) => ({ r, i })).sort((a, b) => statics(b.r.path) - statics(a.r.path) || a.i - b.i)
}

const q = (s: string) => JSON.stringify(s).replace(/\{/g, '\\{')

/** The Tin source of the dispatcher for this server (meta from a first compile). */
/** `hints`: each agent's MCP tool annotations, `toolHints` each served tool fn's (src/wasi-endpoints.ts). */
export function serveSource(meta: Meta, typeName: (id: number) => string, native = false, hints: Record<string, Record<string, unknown>> = {}, toolHints: Record<string, Record<string, unknown>> = {}): string {
  // no server declared: every agent has endpoints and there are no routes, as with tin serve (implicitServer)
  if (!meta.server && !meta.agents.length) throw new WasiServeError('this program has no server and no agents')
  const server = meta.server ?? { name: 'App', grants: ['net.listen'], agents: meta.agents.map((a) => a.name), tools: [], routes: [], ws: [] }
  meta = { ...meta, server }
  if (server.ws.length && !native) throw new WasiServeError(`ws routes need a WebSocket, which wasi:http 0.2 does not have (${server.ws.map((w) => `ws "${w.path}"`).join(', ')}); use --target node, cloudflare or cloudrun`)
  const wsh = server.wsh ?? []
  if (wsh.length && !native) throw new WasiServeError(`a ws route with handlers (${wsh.map((w) => `ws "${w.path}"`).join(', ')}) needs a WebSocket upgrade, which wasi:http 0.2 cannot do (the proxy world has no 101 Switching Protocols); build with --native, or run it with tin serve`)
  if (!native) for (const a of meta.agents) if (a.voice && server.agents.includes(a.name)) throw new WasiServeError(`voice agent ${a.name} has an endpoint; voice needs a WebSocket, which wasi:http 0.2 does not have; build with --native, or use tin serve or tin deploy`)
  const types = meta.types as TypeDesc[]
  const enc = new Map<number, string>() // type id -> encoder fn name
  const fns: string[] = []
  const encoder = (id: number): string => {
    const have = enc.get(id)
    if (have) return have
    const name = `__tin_j${id}`
    enc.set(id, name)
    const t = types[id]
    const T = typeName(id)
    let body: string
    switch (t.k) {
      case 'int':
      case 'float':
      case 'duration':
      case 'frequency':
      case 'angle':
        body = `Num(float(v))`
        break
      case 'i64':
        body = `Str(str(v))`
        break
      case 'bool':
        body = `Bool(v)`
        break
      case 'char':
        body = `Str(str(v))`
        break
      case 'string':
        body = `Str(v)`
        break
      case 'void':
        body = `Null`
        break
      case 'array': {
        const e = encoder(t.elem)
        body = `{\n  var out: Json[] = []\n  for x in v { out.push(${e}(x)) }\n  Arr(out)\n}`
        break
      }
      case 'struct': {
        if (t.std === 'set') {
          const elem = (types[(types[t.fields[0].type] as any).fields.find((f: any) => f.name === '__keys').type] as any).elem
          const e = encoder(elem)
          body = `{\n  var out: Json[] = []\n  for x in v.values() { out.push(${e}(x)) }\n  Arr(out)\n}`
        } else if (t.std) {
          const kf = t.fields.find((f) => f.name === '__keys')!
          const vf = t.fields.find((f) => f.name === '__vals')!
          const kt = (types[kf.type] as { elem: number }).elem
          const vt = (types[vf.type] as { elem: number }).elem
          const ev = encoder(vt)
          if (types[kt].k === 'string') body = `{\n  var out: (string, Json)[] = []\n  for kv in v.entries() { out.push((kv.0, ${ev}(kv.1))) }\n  Obj(out)\n}`
          else {
            const ek = encoder(kt)
            body = `{\n  var out: Json[] = []\n  for kv in v.entries() { out.push(Arr([${ek}(kv.0), ${ev}(kv.1)])) }\n  Arr(out)\n}`
          }
        } else {
          const parts = t.fields.filter((f) => !f.name.startsWith('__')).map((f) => `(${q(f.name)}, ${encoder(f.type)}(v.${f.name}))`)
          body = `Obj([${parts.join(', ')}])`
        }
        break
      }
      case 'enum': {
        if (t.base === 'Option') {
          const some = t.variants.find((v) => v.fields.length)!
          body = `match v {\n  Some(x) => ${encoder(some.fields[0].type)}(x),\n  None => Null,\n}`
        } else if (t.variants.every((v) => !v.fields.length)) {
          body = `match v {\n${t.variants.map((x) => `  ${x.name} => Str(${q(x.name)}),`).join('\n')}\n}`
        } else throw new WasiServeError(`a handler result of type ${T} (an enum with data) cannot be sent as JSON on WASI yet; return a string, a Response, or a struct`)
        break
      }
      default:
        throw new WasiServeError(`a handler result of type ${T} cannot be sent as JSON`)
    }
    fns.push(`fn ${name}(v: ${T}): Json ${body.startsWith('{') ? body : `=> ${body}`}\n`)
    return name
  }

  const respond = (id: number, call: string): string => {
    const t = types[id]
    if (t.k === 'void') return `${call}\n    return "204\\n\\n"`
    if (t.k === 'string') return `return "200\\ncontent-type: text/plain; charset=utf-8\\n\\n" + ${call}`
    if (t.k === 'struct' && t.name === 'Response') return `return __tin_resp(${call})`
    if (t.k === 'enum' && t.base === 'Result') {
      const ok = t.variants.find((v) => v.name === 'Ok')!.fields[0].type
      const err = t.variants.find((v) => v.name === 'Err')!.fields[0].type
      return `match ${call} {\n      Ok(x) => return __tin_json(200, ${encoder(ok)}(x)),\n      Err(e) => return __tin_json(400, Obj([("error", ${encoder(err)}(e))])),\n    }`
    }
    return `return __tin_json(200, ${encoder(id)}(${call}))`
  }

  const branches = ordered(server.routes).map(({ r, i }) => {
    const pats = r.path.split('/').slice(1)
    const call = r.req !== undefined ? `__route${i}(Request { method: method, path: path, params: params, query: query, headers: headers, body: text, bodyBytes: raw })` : `__route${i}()`
    const rest = pats.length > 0 && pats[pats.length - 1].startsWith('*')
    return `  if segs.len ${rest ? '>=' : '=='} ${pats.length + 1} {
    var params: Map<string, string> = newMap()
    var ok = true
${pats.map((p, k) => (p.startsWith('*') ? `    if ok {\n      var rest: string[] = []\n      var any = false\n      for j in ${k + 1}..segs.len {\n        if segs[j].len > 0 { any = true }\n        rest.push(__tin_unuri(segs[j], false))\n      }\n      if any { params[${q(p.slice(1))}] = rest.join("/") } else { ok = false }\n    }` : p.startsWith(':') ? `    if ok { if segs[${k + 1}].len == 0 { ok = false } else { params[${q(p.slice(1))}] = __tin_unuri(segs[${k + 1}], false) } }` : `    if ok && segs[${k + 1}] != ${q(p)} { ok = false }`)).join('\n')}
    if ok {
      if method == ${q(r.method)}${r.method === 'GET' ? ' || method == "HEAD"' : ''} {
        __host_span_attr("@route", ${q(r.path)})
        __tin_appr_at("a " + method + " to " + ${q(r.path)}, "")
    ${respond(r.ret, call)}
      }
      allow.push(${q(r.method)})
    }
  }`
  })

  const ep = endpointsSource(meta, native, hints, toolHints)
  // WebSockets (native servers: wasi-shim/src/ws.rs): which agent a path talks to (src/serve.ts socketAgent), and a
  // session loop per agent (src/serve.ts socket()); empty without any
  const sockets = native ? [...server.ws.map((w) => [w.path, w.agent]), ...meta.agents.filter((a) => server.agents.includes(a.name)).map((a) => [`/agents/${a.name}/ws`, a.name])] : []
  const textId = types.findIndex((t) => t.k === 'string')
  const socketAgents = [...new Set(sockets.map(([, a]) => a))]
  const isVoice = (name: string) => !!meta.agents.find((a) => a.name === name)?.voice
  fns.push(`fn __tin_ws_agent(path: string): string {\n${sockets.map(([p, a]) => `  if path == ${q(p)} { return ${q(a)} }\n`).join('')}  ""\n}\n`)
  fns.push(`fn __tin_ws_session(name: string) {\n${socketAgents.map((a) => `  if name == ${q(a)} {\n    __tin_ws_${a.replace(/\./g, '_')}()\n    return\n  }\n`).join('')}}\n`)
  for (const a of socketAgents) fns.push(isVoice(a)
    // a voice agent's socket is one call (src/wasi-voice.ts __tin_v_socket)
    ? `fn __tin_ws_${a.replace(/\./g, '_')}() => __tin_v_socket(__ptr(${a}), ${q(a)})\n`
    : `fn __tin_ws_${a.replace(/\./g, '_')}() {
  var who = ${a}
  while true {
    let m = __tin_ws_next()
    if m.len == 0 { return }
    match __tin_ws_prompt(m, ${q(a)}) {
      Err(e) => __host_ws_send(e),
      Ok(prompt) => {
        let t0 = who.turns()
        let k0 = who.tokens()
        let raw = __tin_run(who, prompt, ${textId})
        if raw.startsWith("O") {
          __host_ws_send(Obj([("type", Str("done")), ("text", Str(raw.slice(1, raw.len))), ("turns", Num(float(who.turns() - t0))), ("tokens", Num(float(who.tokens() - k0)))]).stringify())
        } else {
          let parts = raw.slice(1, raw.len).split("\\n")
          __host_ws_send(Obj([("type", Str("error")), ("message", Str("panic: " + join(parts.slice(2, parts.len), "\\n")))]).stringify())
          // a failed question throws the agent away, as src/serve.ts does with its instance
          who = who.fresh()
        }
      }
    }
  }
}
`)
  if (socketAgents.length) fns.push(WS_FNS)
  // the server's telemetry: { sample, attributes } on every request span (src/serve.ts fetch), first after @parent
  const tel = server.telemetry
  const conf = [...(tel?.sample !== undefined ? [`  __host_span_attr("@sample", "${tel.sample}")`] : []), ...Object.entries(tel?.attributes ?? {}).map(([k, v]) => `  __host_span_attr(${q(k)}, ${q(String(v))})`)]
  fns.push(`fn __tin_span_conf() {${conf.length ? '\n' + conf.join('\n') + '\n' : ''}}\n`)
  // ws "/p" { ... } on a native server: the request child matches the upgrade and hands the
  // connection to the hub process (src/native/hub.c), whose first task (__tin_ws_hub) starts __ws<i> for each one
  const whs = wsh.map((w, i) => {
    const pats = w.path.split('/').slice(1)
    const rest = pats.length > 0 && pats[pats.length - 1].startsWith('*')
    const lim = `${w.maxMessage} ${w.maxBuffered} ${w.onSlow === 'close' ? 1 : 0} ${w.idleMs}`
    return `  if segs.len ${rest ? '>=' : '=='} ${pats.length + 1} {
    var params: Map<string, string> = newMap()
    var ok = true
${pats.map((p, k) => (p.startsWith('*') ? `    if ok {\n      var rest: string[] = []\n      var any = false\n      for j in ${k + 1}..segs.len {\n        if segs[j].len > 0 { any = true }\n        rest.push(__tin_unuri(segs[j], false))\n      }\n      if any { params[${q(p.slice(1))}] = rest.join("/") } else { ok = false }\n    }` : p.startsWith(':') ? `    if ok { if segs[${k + 1}].len == 0 { ok = false } else { params[${q(p.slice(1))}] = __tin_unuri(segs[${k + 1}], false) } }` : `    if ok && segs[${k + 1}] != ${q(p)} { ok = false }`)).join('\n')}
    if ok { return __tin_wsh_answer(${i}, ${q(lim)}, path, params, query, headers) }
  }`
  })
  fns.push(`fn __tin_ws_handler(path: string, query: Map<string, string>, headers: Map<string, string>): string {\n${whs.length ? '  let segs = path.split("/")\n' + whs.join('\n') + '\n' : ''}  ""\n}\n`)
  // a ws handler route cannot ask a person (src/serve.ts handlerSocket): its guarded calls say so
  fns.push(`fn __tin_ws_hub() {\n${wsh.length ? `  loop {\n    let h = __host_wsp_accept()\n    let r = __host_wsp_route(h)\n    __tin_appr_at("a ws handler route", "")\n${wsh.map((_, i) => `    if r == ${i} { spawn __ws${i}(h) }\n`).join('')}  }\n` : ''}}\n`)
  return SERVE_TEXT[0] + fns.join('\n') + SERVE_TEXT[1] + branches.join('\n') + SERVE_TEXT[2] + ep.branches + SERVE_TEXT[3] + ep.fns
}

/** serve.ts socket(): one message's prompt, or the error event to send back (fixed text; compiler/nojs-data.tin has it). */
export const WS_FNS = String.raw`/// The session's next message: one that came while an approval question waited first, then the socket's ("" = closed)
fn __tin_ws_next(): string {
  let q = __raw_appr_take()
  if q.len > 0 { return q }
  __host_ws_recv()
}
/// One WebSocket message as src/serve.ts socket() reads it ("T" + text or "B"): Ok(prompt), or Err(the error event)
fn __tin_ws_prompt(m: string, name: string): Result<string, string> {
  let err = (msg: string) => Obj([("type", Str("error")), ("message", Str(msg))]).stringify()
  // an answer to an approval question with none open (answered already, withdrawn, or never asked here)
  match __tin_appr_answer(m) {
    Some(j) => match __tin_appr_check(j, "") {
      Ok(_) => {},
      Err(e) => return Err(e),
    },
    None => {},
  }
  if !m.startsWith("T") { return Err(err("{name} is a text agent: send text messages")) }
  let data = m.slice(1, m.len)
  var prompt = data
  if data.trimStart().startsWith("\{") {
    match parseJson(data) {
      Err(_) => return Err(err("that message is not valid JSON: send \{\"prompt\": \"...\"} or plain text")),
      Ok(j) => {
        let p = match j.field("prompt") {
          Str(s) => Some(s),
          _ => if j.field("type").asStr().or("") == "prompt" { j.field("text").asStr() } else { None },
        }
        match p {
          Some(s) => prompt = s,
          None => return Err(err("send \{\"prompt\": \"...\"} or plain text")),
        }
      }
    }
  }
  if prompt.trim().len == 0 { return Err(err("the prompt is empty")) }
  // JavaScript's length (UTF-16 code units), as serve.ts measures it
  var units = 0
  for i in 0..prompt.len {
    let c = prompt.byteAt(i)
    if c < 128 || c >= 192 { units += 1 }
    if c >= 240 { units += 1 }
  }
  if units > 1048576 { return Err(err("the prompt is over 1048576 bytes")) }
  Ok(prompt)
}
`

/** The fixed text of serveSource around its four generated parts (helpers | encoders | entry | branches | 405 | endpoints | 404 | endpoint fns); compiler/nojs-data.tin carries it for tinc. */
export const SERVE_TEXT: string[] = [`
fn __tin_hex(c: int): int => if c >= 48 && c <= 57 { c - 48 } else if c >= 65 && c <= 70 { c - 55 } else if c >= 97 && c <= 102 { c - 87 } else { -1 }

/// decodeURIComponent (and + as a space in a query)
fn __tin_unuri(s: string, plus: bool): string {
  if s.indexOf("%") < 0 && (!plus || s.indexOf("+") < 0) { return s }
  var out: int[] = []
  var i = 0
  while i < s.len {
    let c = s.byteAt(i)
    if c == 37 && i + 2 < s.len + 0 && __tin_hex(s.byteAt(i + 1)) >= 0 && __tin_hex(s.byteAt(i + 2)) >= 0 {
      out.push(__tin_hex(s.byteAt(i + 1)) * 16 + __tin_hex(s.byteAt(i + 2)))
      i += 3
    } else {
      out.push(if plus && c == 43 { 32 } else { c })
      i += 1
    }
  }
  var b = ""
  for x in out { b = b + __tin_byte(x) }
  b
}
fn __tin_byte(x: int): string => bytesOf([x]).__s

/// src/serve.ts agentPath: /agents/<Name>, /mcp and /healthz name the request span themselves
fn __tin_agentpath(path: string): bool {
  if path == "/mcp" || path == "/healthz" { return true }
  if !path.startsWith("/agents/") || path.len == 8 { return false }
  for i in 8..path.len {
    let c = path.byteAt(i)
    let letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95
    if !letter && !(i > 8 && ((c >= 48 && c <= 57) || c == 46)) { return false }
  }
  true
}
/// new URL(...).hostname of a Host header: lower case, without the port ([v6] keeps its brackets)
fn __tin_hostname(host: string): string {
  let h = host.trim().lower()
  if h.startsWith("[") {
    let e = h.indexOf("]")
    return if e > 0 { h.slice(0, e + 1) } else { h }
  }
  let c = h.indexOf(":")
  if c >= 0 { h.slice(0, c) } else { h }
}

/// A request as the scheduler's first task (wasi-shim/src/lib.rs serve_request): it reads the request from the host
/// and hands the answer back as soon as it has one; the tasks it spawned run on after that
fn __tin_wsh_obj(m: Map<string, string>): Json {
  var kvs: (string, Json)[] = []
  for kv in m.entries() { kvs.push((kv.0, Str(kv.1))) }
  Obj(kvs)
}

/// The answer that hands an upgrade to the hub: route i, its limits ("maxMessage maxBuffered slow idleMs") and the
/// request as the handlers' WsPeer reads it (src/serve-prelude.ts __wsPeer)
fn __tin_wsh_answer(i: int, limits: string, path: string, params: Map<string, string>, query: Map<string, string>, headers: Map<string, string>): string {
  let head = Obj([("path", Str(path)), ("params", __tin_wsh_obj(params)), ("query", __tin_wsh_obj(query)), ("headers", __tin_wsh_obj(headers))]).stringify()
  "101\\nsec-websocket-key: " + headers.getOr("sec-websocket-key", "") + "\\nx-tin-wsh: {i} " + limits + "\\nx-tin-head: " + head + "\\n\\n"
}

fn __tin_serve_main() {
  let out = __tin_serve(__host_serve_arg(0), __host_serve_arg(1), __host_serve_arg(2), __host_serve_arg(3))
  __host_serve_done(out)
  // an accepted WebSocket: the session runs here, a message at a time, until the client closes; its guarded calls ask
  // its client (src/wasi-endpoints.ts APPROVE_FNS), named by the socket's path
  if out.startsWith("101\\n") {
    let at = out.indexOf("x-tin-agent: ")
    if at >= 0 {
      let target = __host_serve_arg(1)
      let qa = target.indexOf("?")
      __tin_appr_socket(if qa >= 0 { target.slice(0, qa) } else { target })
      let rest = out.slice(at + 13, out.len)
      __tin_ws_session(rest.slice(0, max(0, rest.indexOf("\\n"))))
    }
  }
}

/// One request: "status\\nname: value\\n...\\n\\nbody", a SERVER span around it when
/// telemetry is on, with src/serve.ts's name and attributes; the server's own span settings come from __tin_span_conf
fn __tin_serve(method: string, target: string, rawHeaders: string, body: string): string {
  let qa = target.indexOf("?")
  let path = if qa >= 0 { target.slice(0, qa) } else { target }
  var host = ""
  var ua = ""
  var tp = ""
  var up = false
  for line in rawHeaders.split("\\n") {
    let at = line.indexOf(":")
    if at > 0 {
      let k = line.slice(0, at).lower()
      if k == "host" { host = line.slice(at + 1, line.len).trim() }
      if k == "user-agent" { ua = line.slice(at + 1, line.len).trim() }
      if k == "traceparent" { tp = line.slice(at + 1, line.len).trim() }
      if k == "upgrade" && line.slice(at + 1, line.len).trim().lower() == "websocket" { up = true }
    }
  }
  let ap = __tin_agentpath(path)
  // a WebSocket upgrade is not a request span (tin serve answers it outside fetch)
  let sp = if up { 0 } else { __host_span_start(if ap { method + " " + path } else { method }) }
  if sp > 0 {
    if tp.len > 0 { __host_span_attr("@parent", tp) }
    __host_span_attr("span.kind", "server")
    __tin_span_conf()
    __host_span_attr("http.request.method", method)
    __host_span_attr("url.path", path)
    __host_span_attr("url.scheme", "http")
    __host_span_attr("server.address", __tin_hostname(host))
    if ap { __host_span_attr("http.route", path) }
    if ua.len > 0 { __host_span_attr("user_agent.original", ua) }
  }
  let out = __tin_route(method, target, rawHeaders, body)
  if sp > 0 {
    let status = parseInt(out.slice(0, max(0, out.indexOf("\\n")))).or(0)
    __host_span_attr("#http.response.status_code", "{status}")
    // HTTP semconv: a server span is an error for 5xx only
    if status >= 500 { __host_span_attr("error.type", "{status}") }
    __host_span_end(sp)
  }
  out
}

fn __tin_pad(n: int): string {
  var s = ""
  for i in 0..n { s = s + "  " }
  s
}
/// JSON.stringify(v, null, 2)
fn __tin_pretty(j: Json, depth: int, out: inout string[]) {
  match j {
    Arr(xs) => {
      if xs.len == 0 { out.push("[]") } else {
        out.push("[\\n")
        for i in 0..xs.len {
          if i > 0 { out.push(",\\n") }
          out.push(__tin_pad(depth + 1))
          __tin_pretty(xs[i], depth + 1, &out)
        }
        out.push("\\n" + __tin_pad(depth) + "]")
      }
    }
    Obj(fs) => {
      if fs.len == 0 { out.push("\\{}") } else {
        out.push("\\{\\n")
        for i in 0..fs.len {
          if i > 0 { out.push(",\\n") }
          out.push(__tin_pad(depth + 1) + jsonQuote(fs[i].0) + ": ")
          __tin_pretty(fs[i].1, depth + 1, &out)
        }
        out.push("\\n" + __tin_pad(depth) + "}")
      }
    }
    other => out.push(other.stringify()),
  }
}
fn __tin_json(status: int, j: Json): string {
  var out: string[] = []
  __tin_pretty(j, 0, &out)
  "{status}\\ncontent-type: application/json; charset=utf-8\\n\\n" + join(out, "") + "\\n"
}
fn __tin_resp(r: Response): string {
  if r.status < 200 || r.status > 599 { panic("a Response status must be 200 to 599, not {r.status}") }
  var head = ""
  var typed = false
  for kv in r.headers.entries() {
    let k = kv.0.lower()
    if k == "content-type" { typed = true }
    // set-cookie holds one cookie per line (Response.setCookie): one header line each
    let lines = if k == "set-cookie" { kv.1.split("\\n") } else { [kv.1] }
    for v in lines {
      if v.contains("\\n") || v.contains("\\r") { panic("a response header may not contain a line break") }
      head = head + k + ": " + v + "\\n"
    }
  }
  if !typed { head = head + "content-type: text/plain; charset=utf-8\\n" }
  "{r.status}\\n" + head + "\\n" + (if r.status == 204 || r.status == 304 { "" } else { r.body })
}

`, `
/// The router: "status\\nname: value\\n...\\n\\nbody" (__tin_serve calls it inside the request's span)
fn __tin_route(method: string, target: string, rawHeaders: string, body: string): string {
  var path = target
  var query: Map<string, string> = newMap()
  let qa = target.indexOf("?")
  if qa >= 0 {
    path = target.slice(0, qa)
    for part in target.slice(qa + 1, target.len).split("&") {
      if part.len > 0 {
        let eq = part.indexOf("=")
        if eq >= 0 { query[__tin_unuri(part.slice(0, eq), true)] = __tin_unuri(part.slice(eq + 1, part.len), true) } else { query[__tin_unuri(part, true)] = "" }
      }
    }
  }
  var headers: Map<string, string> = newMap()
  for line in rawHeaders.split("\\n") {
    let at = line.indexOf(":")
    if at > 0 { headers[line.slice(0, at).lower()] = line.slice(at + 1, line.len).trim() }
  }
  // a WebSocket upgrade (src/serve-node.ts): to an agent's socket, or nothing here
  if headers.getOr("upgrade", "").lower() == "websocket" {
    // a ws route with handlers: the hub process takes the connection (src/native/hub.c)
    let wh = __tin_ws_handler(path, query, headers)
    if wh.len > 0 { return if headers.has("sec-websocket-key") { wh } else { "404\\ncontent-type: text/plain\\n\\nno WebSocket endpoint here\\n" } }
    let target = __tin_ws_agent(path)
    if target.len == 0 || !headers.has("sec-websocket-key") { return "404\\ncontent-type: text/plain\\n\\nno WebSocket endpoint here\\n" }
    return "101\\nsec-websocket-key: " + headers.getOr("sec-websocket-key", "") + "\\nx-tin-agent: " + target + "\\n\\n"
  }
  if path == "/healthz" { return __tin_json(200, Obj([("ok", Bool(true))])) }
  // the body as it came (Request.bodyBytes) and as text, bytes that are not UTF-8 as U+FFFD (serve.ts TextDecoder)
  let raw = Bytes { __s: body }
  let text = raw.textLossy()
  let segs = path.split("/")
  var allow: string[] = []
`, `
  if allow.len > 0 {
    var a = ""
    for m in allow { if !a.contains(m) { a = if a.len == 0 { m } else { a + ", " + m } } }
    let j = __tin_json(405, Obj([("error", Str("{method} is not allowed on {path}"))]))
    return "405\\nallow: " + a + j.slice(3, j.len)
  }
`, `
  __tin_json(404, Obj([("error", Str("nothing at {method} {path}"))]))
}
`]

/** Where every guarded call of a server is decided (src/wasi-endpoints.ts APPROVE_FNS): approve f() goes there too. */
export const APPROVE_VIA = '__tin_srv_approve'

/**
 * The agent runtime of a server: its guarded calls go to the server's decision, and a no carries the reason
 * (compiler/tinc.tin buildWasiServer makes the same change).
 */
export function serverGuards(agents: string): string {
  return agents.replaceAll('__host_approve_call(', `${APPROVE_VIA}(`).replaceAll(`{ return ("${NOT_APPROVED}", true) }`, '{ return (__tin_appr_not(), true) }')
}

/**
 * Compile a program with a `server` for a host without JavaScript: the module also exports `__tin_serve`.
 * Each route's handler becomes callable as `__route<i>` (the same declaration the route itself compiles from).
 */
export function compileWasiServer(src: string, file: string, options: CompileOptions = {}, native = false): CompileResult {
  const first = compile(src, file, { ...options, serve: true, wasiServe: undefined })
  const meta = first.meta
  // a server that spawns: the resumable lowering, so its request can wait for its tasks (wasi-shim/src/tasks.rs)
  // (and a native server with ws handler routes: its hub spawns a task per connection)
  const resumable = WebAssembly.Module.imports(new WebAssembly.Module(first.wasm as BufferSource)).some((i) => i.name === 'spawn') || (native && !!meta.server?.wsh?.length) || undefined
  // each agent on /mcp carries hints from what it can reach (src/mcp-server.ts toolAnnotations)
  const hints = Object.fromEntries(first.capabilities.report().agents.map((a) => [a.name, toolAnnotations(a.capabilities, a.needsApproval.length > 0) as Record<string, unknown>]))
  // and each tool fn of server { tools: [...] } from what it can reach (src/serve.ts mcpList); the agents' dispatch runs
  // it, so the agent runtime comes along even when no agent does
  const served = servedTools(meta)
  const reach = served.length ? first.capabilities.toolCapabilities() : []
  const toolHints = Object.fromEntries(served.map((i) => [meta.tools[i].name, toolAnnotations(reach[i].capabilities, !!meta.tools[i].guarded || reach[i].approves) as Record<string, unknown>]))
  const extra = serveSource(meta, (id) => first.typeNames![id], native, hints, toolHints)
  // a native hub runs every ws handler under __catch (src/ws-handlers.ts): a panic ends that connection only
  const hubCatch = (native && !!meta.server?.wsh?.length) || undefined
  // agents behind routes or endpoints: the agent loop as Tin code, as compileNoJs does for a main
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(first.wasm as BufferSource)).map((i) => i.name)
  const usesAgents = meta.agents.length > 0 && imports.some((n) => n.startsWith('agent_'))
  // telemetry (src/wasi-otel.ts): every request is a SERVER span (__tin_serve), and the agent loop's and std span()'s
  // spans nest in it; tin serve's default service name; the network shims answer http() for the OTLP exporter
  const otel = otelSource(true, 'tin-server')
  // import py / js natively (src/wasi-interop.ts): each worker keeps its bridges from one request to the next; a
  // failed call is the request's panic (its 500). import mcp still needs tin serve here
  const dir = native && options.sourceDir !== undefined && hasInterop(meta) && allAnswered(meta, false) ? options.sourceDir : undefined
  const flags = dir !== undefined ? interopFlags(!!resumable, true) : ''
  if (!usesAgents && !served.length && !(meta.server ? meta.server.agents.length || (native && meta.server.ws.length) : meta.agents.length)) {
    // fromJson in a handler: the Tin decoders (with agents, agentsSource carries them)
    const decodes = imports.includes('json_decode') || dir !== undefined ? decodeSource(meta, (id) => first.typeNames![id], dir) + flags : ''
    return compile(src, file, { ...options, resumable, serve: true, wasiServe: extra, approveVia: APPROVE_VIA, catchPanics: hubCatch, extraSource: decodes + otel, extraExports: ['__tin_otel'] })
  }
  // voice agents natively: their runtime in Tin, the socket's devices (src/wasi-voice.ts); gemini-live: and bedrock-sonic:
  // are tin serve's alone
  const voice = native && meta.agents.some((a) => a.voice)
  const voiced = voice ? voiceModels(src, tokenize) : []
  const refused = voice ? voiceRefusal(voiced) : undefined
  if (refused) throw new WasiServeError(`${refused}; use tin serve or tin deploy`)
  const mockOnly = mockModelCount(src) - voiced.filter((a) => a.model === 'mock').length >= meta.agents.filter((a) => !a.voice).length
  const realtime = voiced.length < meta.agents.filter((a) => a.voice).length || voiced.some((a) => a.model !== 'mock')
  const catchPanics = catchesPanics(meta) || served.length > 0 || hubCatch
  const agents = serverGuards(agentsSource(meta, (id) => first.typeNames![id], !mockOnly, dir, served)) + flags + otel + (voice ? voiceSource(realtime, true, meta.tools.filter((t) => t.guarded).map((t) => t.name), VOICE_SOCKET) : '')
  const exports = voice ? voiceExports([...imports, 'voice_new']) : []
  noJsLast.serve = extra
  noJsLast.source = agents
  return compile(src, file, { ...options, resumable, serve: true, wasiServe: extra, approveVia: APPROVE_VIA, noJsAgents: true, catchPanics, extraSource: agents, extraExports: ['__tin_agent_init', '__raw_conv_drop', '__raw_conv_abandon', '__tin_otel', ...exports] })
}
