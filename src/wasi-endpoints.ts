// A server's own endpoints for hosts without JavaScript (WASI 0.2 `wasmtime serve`, --native), as Tin source
// spliced into src/wasi-serve.ts's __tin_serve: GET / (the index), POST/GET /agents/<Name> and POST /mcp,
// answered the way src/serve.ts dispatch answers them (same status, content-type and JSON).
//
// A difference from tin serve, on purpose and stated in the index itself: WebSocket endpoints only natively. The native
// server upgrades (src/native/hub.c), while wasi:http 0.2 has no upgrade, so a WASI build's index and agent
// descriptions list `http` and `mcp`, and `ws` is []. A voice agent's endpoint is its socket alone (natively, as tin
// serve's: src/wasi-voice.ts VOICE_SOCKET; a WASI build refuses it, src/wasi-serve.ts): GET describes it, POST is 400.
//
// An event stream (POST /agents/<Name>, Accept: text/event-stream) is written as it happens, the bytes tin serve
// writes: __tin_sse starts the response (sse_start: status and headers go out at once), the agent loop's tool,
// tool_result and text events go out from the shim's agent_event hook, the one a WebSocket session uses
// (wasi-shim/src/sse.rs), and __tin_sse_end sends done, or error with an agent's failure as tin serve words it
// ("panic: <why>"); the request's answer ends the stream. Natively the body is chunked, one event per chunk with
// TCP_NODELAY, and a client that leaves is seen while the request waits or writes (src/native/tinhost.c) and ends the
// request there, as tin serve stops the instance. Under wasmtime serve each event is a flushed write to the outgoing
// body; wasi:http gives nothing to wait on for a client leaving, so it is seen at the next event written (a model call
// already waited for runs to its end), and the instance ends there (wasmtime serve logs it as a failed worker).

// POST /mcp (MCP_FNS) answers as src/serve.ts does through src/mcp-server.ts mcpHttp, byte for byte where both can:
// the 2026-07-28 protocol (server/discover, _meta requests, the MCP-Protocol-Version / Mcp-Method / Mcp-Name headers
// held to the body, 400 / 404 as the spec says) and the legacy one (initialize), Origin checked (403 unless the
// endpoint's own, this machine's, or listed in TIN_MCP_ORIGINS), paged tools/list, each agent a tool with a title and
// hints from the capability analysis (`hints`). What it does not do, as a fresh instance per request in a worker cannot:
// no Mcp-Session-Id, no event stream for a call (no progress; a closed stream does not stop the call), and a guarded call
// is not asked about by elicitation (a paused call, or a legacy client's answer, would have to reach the worker that
// waits); a listen is acknowledged and ended at once (a built server's tools never change).
//
// Guarded calls (APPROVE_FNS, every one of a server: the agent loop's and approve f()) are decided as src/serve-approve.ts
// decides them under tin serve: TIN_APPROVE in the server's own environment says yes in advance; then a native server
// asks the client of the request's agent WebSocket (ASK_FNS: {"type":"approve","id","tool","input"}, answered with
// {"type":"approve","id","ok"} on the same socket, TIN_SERVE_APPROVE_MS to answer, 60 s unless set); anything else is a
// no, and the tool result, a POST's reply (denied) and the log line say why, in tin serve's words. Each request sets
// where it came from (a POST to an agent, a route, /mcp, a ws handler route), so the reasons name it. A built server's
// /mcp cannot ask its client (no elicitation), so a POST's reason does not offer MCP as tin serve's does. A client that
// leaves while asked says no and ends its conversation: the host ends the request at its next model call or wait.

import type { CompileResult } from './compiler.ts'
import { toolTitle } from './mcp-server.ts'
import { orList } from './serve-approve.ts'
import { schemaOf } from './runtime.ts'
import type { TypeDesc } from './ir.ts'

type Meta = CompileResult['meta']
type Agent = Meta['agents'][number]

/** MCP protocol versions answered: modern, then legacy (src/mcp-server.ts PROTOCOL_VERSIONS). */
export const PROTOCOL_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

/** A Tin string literal: JSON quoting, and `{` escaped so it is not interpolation. */
const q = (s: string) => JSON.stringify(s).replace(/\{/g, '\\{')
const jstr = (x: string) => `Str(${q(x)})`
const jarr = (xs: string[]) => `Arr([${xs.map(jstr).join(', ')}])`

/** The tools/list entry of an agent on /mcp (src/serve.ts mcpList): `hints` is its annotations, when known. */
export function mcpAgentTool(a: Agent, hints?: Record<string, unknown>): string {
  const description = a.description || `Ask the ${a.name} agent.`
  const title = toolTitle(description)
  return JSON.stringify({ name: a.name, ...(title ? { title } : {}), description, inputSchema: { type: 'object', properties: { prompt: { type: 'string', description: 'What to ask' } }, required: ['prompt'], additionalProperties: false }, ...(hints ? { annotations: hints } : {}) })
}

/**
 * The tool fns of `server { tools: [...] }` that /mcp serves, as indices into meta.tools, in the order listed: one named
 * like an askable agent is that agent (src/serve.ts servedTools).
 */
export function servedTools(meta: Meta): number[] {
  const server = meta.server
  if (!server) return []
  const askable = meta.agents.filter((a) => server.agents.includes(a.name) && !a.voice)
  return (server.tools ?? []).map((n) => meta.tools.findIndex((t) => t.name === n)).filter((i) => i >= 0 && !askable.some((a) => a.name === meta.tools[i].name))
}

/** The tools/list entry of a served tool fn (src/serve.ts mcpList): the schema a model sees, `hints` its annotations. */
export function mcpServedTool(meta: Meta, index: number, hints?: Record<string, unknown>): string {
  const tm = meta.tools[index]
  const types = meta.types as TypeDesc[]
  const properties: Record<string, any> = {}
  const required: string[] = []
  for (const p of tm.params) {
    const pt = types[p.type] as any
    const schema = schemaOf(types, p.type)
    properties[p.name] = p.doc ? { ...schema, description: p.doc } : schema
    if (!(pt.k === 'enum' && pt.base === 'Option')) required.push(p.name)
  }
  const description = tm.description || tm.name
  const title = toolTitle(description)
  return JSON.stringify({ name: tm.name, ...(title ? { title } : {}), description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, ...(hints ? { annotations: hints } : {}) })
}

/**
 * `hints`: each agent's tool annotations (src/mcp-server.ts toolAnnotations over its capabilities); `toolHints`: each
 * served tool fn's, by name.
 */
export function endpointsSource(meta: Meta, native = false, hints: Record<string, Record<string, unknown>> = {}, toolHints: Record<string, Record<string, unknown>> = {}): { branches: string; fns: string } {
  const server = meta.server!
  const exposed = meta.agents.filter((a) => server.agents.includes(a.name))
  const toolNames = (a: Agent) => a.tools.map((t) => ('agent' in t ? t.agent : meta.tools[t.tool].name))
  // a voice agent (natively) has its socket alone: no POST, no /mcp tool (src/serve.ts agentInfo, askable)
  const askable = exposed.filter((a) => !a.voice)
  // and the server's own tool fns: /mcp is there when it has a tool of either kind (src/serve.ts mcpTools)
  const served = servedTools(meta)
  const mcpOn = askable.length + served.length > 0
  const info = (a: Agent) =>
    a.voice
      ? `Obj([("name", ${jstr(a.name)}), ("description", ${jstr(a.description)}), ("voice", Bool(true)), ("tools", ${jarr(toolNames(a))}), ("endpoints", Obj([("ws", ${jstr(`/agents/${a.name}/ws`)})]))])`
      : `Obj([("name", ${jstr(a.name)}), ("description", ${jstr(a.description)}), ("voice", Bool(false)), ("tools", ${jarr(toolNames(a))}), ("endpoints", Obj([("http", ${jstr(`/agents/${a.name}`)}), ${native ? `("ws", ${jstr(`/agents/${a.name}/ws`)}), ` : ''}("mcp", Str("/mcp"))]))])`
  const index = `Obj([("server", ${jstr(server.name)}), ("routes", ${jarr(server.routes.map((r) => `${r.method} ${r.path}`))}), ("ws", ${jarr(native ? server.ws.map((w) => w.path) : [])}), ("agents", Arr([${exposed.map(info).join(', ')}]))${mcpOn ? ', ("mcp", Str("/mcp"))' : ''}])`
  const known = exposed.length ? ` (agents: ${exposed.map((a) => a.name).join(', ')})` : ''
  // the type id of string: what __tin_run answers a text question with (src/wasi-agents.ts)
  const textId = (meta.types as { k: string }[]).findIndex((t) => t.k === 'string')

  // what would ask about an agent's guarded calls instead of a POST (src/serve.ts waysToAsk): its sockets, natively
  const ways = (a: Agent) => {
    const paths = native ? [...server.ws.filter((w) => w.agent === a.name).map((w) => w.path), `/agents/${a.name}/ws`] : []
    return paths.length ? `ask over ${orList(paths)}` : ''
  }
  const perAgent = exposed.map((a) => a.voice ? String.raw`
    if name == ${q(a.name)} {
      if method == "GET" { return __tin_json(200, ${info(a)}) }
      if method != "POST" { return __tin_with(__tin_problem(405, "POST a prompt to {path}"), "allow: GET, POST") }
      return __tin_problem(400, ${q(`${a.name} is a voice agent: open a WebSocket to /agents/${a.name}/ws and send PCM16 audio`)})
    }` : String.raw`
    if name == ${q(a.name)} {
      if method == "GET" { return __tin_json(200, ${info(a)}) }
      if method != "POST" { return __tin_with(__tin_problem(405, "POST a prompt to {path}"), "allow: GET, POST") }
      __tin_appr_at(${q(`a POST to /agents/${a.name}`)}, ${q(ways(a))})
      match __tin_prompt(headers, body) {
        Err(e) => return e,
        Ok(prompt) => {
          let t0 = ${a.name}.turns()
          let k0 = ${a.name}.tokens()
          if __tin_sse(headers) {
            let raw = __tin_run(${a.name}, prompt, ${textId})
            return __tin_sse_end(raw, ${a.name}.turns() - t0, ${a.name}.tokens() - k0)
          }
          let text = ${a.name}(prompt)
          return __tin_answer(text, ${a.name}.turns() - t0, ${a.name}.tokens() - k0)
        }
      }
    }`).join('')

  const branches = String.raw`
  if path == "/" && method == "GET" { return __tin_json(200, ${index}) }
  ${mcpOn ? 'if path == "/mcp" { return __tin_mcp(method, headers, body) }' : ''}
  if segs.len == 3 && segs[1] == "agents" && __tin_ident(segs[2]) {
    let name = segs[2]${perAgent}
    return __tin_problem(404, "no agent named {name}${known.replace(/\{/g, '\\{')}")
  }
`

  const mcp = [
    `fn __tin_mcp_server(): string => ${q(server.name)}`,
    `fn __tin_mcp_versions(): string[] => [${PROTOCOL_VERSIONS.map(q).join(', ')}]`,
    `fn __tin_mcp_tools(): string[] => [${[...askable.map((a) => q(mcpAgentTool(a, hints[a.name]))), ...served.map((i) => q(mcpServedTool(meta, i, toolHints[meta.tools[i].name])))].join(', ')}]`,
    `fn __tin_mcp_names(): string[] => [${[...askable.map((a) => a.name), ...served.map((i) => meta.tools[i].name)].map(q).join(', ')}]`,
    `fn __tin_mcp_ask(name: string, prompt: string): string {\n${askable.map((a) => `  if name == ${q(a.name)} { return ${a.name}(prompt) }\n`).join('')}  ""\n}`,
    // the tool fns: their names, the arguments each takes, and the agents' dispatch that runs them (src/wasi-agents.ts)
    `fn __tin_mcp_fns(): string[] => [${served.map((i) => q(meta.tools[i].name)).join(', ')}]`,
    `fn __tin_mcp_takes(name: string): string[] {\n${served.map((i) => `  if name == ${q(meta.tools[i].name)} { return [${meta.tools[i].params.map((p) => q(p.name)).join(', ')}] }\n`).join('')}  []\n}`,
    `fn __tin_mcp_tool(name: string, input: Json): (string, bool) {\n  ${served.length ? '__tin_tool(0, name, input)' : '("", true)'}\n}`,
    MCP_FNS,
  ].join('\n')

  const fns = ENDPOINT_FNS + (native ? ASK_FNS : ASK_STUB) + (mcpOn ? mcp : '')
  return { branches, fns }
}

/**
 * Guarded calls on a server without JavaScript (see the header): the decision, the state of one request, the reasons and
 * the answers a client sends. Fixed text, in every server build (compiler/nojs-data.tin carries it in endpointFnsText).
 * The state is one string list per request (each runs in a fresh instance): 0 where it came from ("" = this request),
 * 1 what would ask instead (one per line), 2 the path of its agent socket ("" = it has none), 3 why the last call was
 * not approved, 4 the denials a POST reply lists (JSON), 5 the questions asked on the socket, 6 where the messages that
 * came while a question waited start (from 8 on, for the session: __tin_ws_next).
 */
export const APPROVE_FNS = String.raw`
fn __raw_appr_cell(): int => __ptr("\u{0}\u{0}\u{0}\u{0}tin-approve-cell") + 4
fn __raw_appr(): int {
  let cell = __raw_appr_cell()
  var p = __load32(cell)
  if p == 0 {
    let s = [""]
    p = __ptr(s)
    __store32(cell, p)
  }
  p
}
fn __tin_appr_at_in(s: inout string[], i: int): string => if i < s.len { s[i] } else { "" }
fn __raw_appr_get(i: int): string {
  var s: string[] = __val(__raw_appr())
  __tin_appr_at_in(&s, i)
}
fn __tin_appr_put_in(s: inout string[], i: int, v: string) {
  while s.len <= i { s.push("") }
  s[i] = v
}
fn __raw_appr_set(i: int, v: string) {
  var s: string[] = __val(__raw_appr())
  __tin_appr_put_in(&s, i, v)
}
fn __tin_appr_push_in(s: inout string[], m: string) {
  while s.len < 8 { s.push("") }
  s.push(m)
}
/// A message that came while a question waited: the session takes it next
fn __raw_appr_push(m: string) {
  var s: string[] = __val(__raw_appr())
  __tin_appr_push_in(&s, m)
}
fn __tin_appr_take_in(s: inout string[]): string {
  if s.len <= 8 { return "" }
  let head = parseInt(s[6]).or(8)
  if head < 8 || head >= s.len { return "" }
  let m = s[head]
  if head + 1 >= s.len {
    while s.len > 8 { s.pop() }
    s[6] = "8"
  } else {
    s[head] = ""
    s[6] = "{head + 1}"
  }
  m
}
/// The oldest message that came while a question waited ("" = none)
fn __raw_appr_take(): string {
  var s: string[] = __val(__raw_appr())
  __tin_appr_take_in(&s)
}
/// Where this request came from, and what would ask instead of it (a line each), for the reasons of a no
fn __tin_appr_at(where: string, ways: string) {
  __raw_appr_set(0, where)
  __raw_appr_set(1, ways)
}
/// This request is an agent's WebSocket at path: its client is asked
fn __tin_appr_socket(path: string) { __raw_appr_set(2, path) }
/// "a", "a or b", "a, b, or c" (src/serve-approve.ts orList)
fn __tin_appr_or(xs: string[]): string {
  if xs.len < 3 { return join(xs, " or ") }
  join(xs.slice(0, xs.len - 1), ", ") + ", or " + xs[xs.len - 1]
}
/// The tool result of a guarded call that was not approved, with the reason when there is one (src/runtime.ts notApproved)
fn __tin_appr_not(): string {
  let why = __raw_appr_get(3)
  "Tool call not approved" + (if why.len > 0 { ": " + why } else { "" }) + ". Do not retry it; continue without it."
}
/// A no: why goes to the tool result (unless the person said no) and to a POST reply's denied list
fn __tin_appr_no(tname: string, why: string, shown: bool) {
  if shown { __raw_appr_set(3, why) }
  var all: Json[] = []
  match parseJson(__raw_appr_get(4)) {
    Ok(Arr(xs)) => all = xs,
    _ => {},
  }
  all.push(Obj([("tool", Str(tname)), ("why", Str(why))]))
  __raw_appr_set(4, Arr(all).stringify())
}
/// A reply's fields, with denied when a call was (src/serve.ts askEndpoint reply)
fn __tin_appr_reply(fields: (string, Json)[]): Json {
  match parseJson(__raw_appr_get(4)) {
    Ok(Arr(xs)) => if xs.len > 0 {
      var all = fields
      all.push(("denied", Arr(xs)))
      return Obj(all)
    },
    _ => {},
  }
  Obj(fields)
}
/// How long a question waits for its answer (src/serve.ts approveTimeoutMs): TIN_SERVE_APPROVE_MS, else 60 s
fn __tin_appr_ms(): int {
  let ms = parseInt(env("TIN_SERVE_APPROVE_MS")).or(0)
  if ms > 0 { ms } else { 60000 }
}
/// "60 s", "0.2 s": tenths of a second, as src/serve-approve.ts says it
fn __tin_appr_secs(ms: int): string {
  let t = (ms + 50) / 100
  if t % 10 == 0 { "{t / 10} s" } else { "{t / 10}.{t % 10} s" }
}
/// May this guarded call run? TIN_APPROVE, then the agent socket's client, else no (src/serve-approve.ts serverApprove)
fn __tin_srv_approve(tname: string, call: string): bool {
  __raw_appr_set(3, "")
  let policy = env("TIN_APPROVE")
  var yes = policy == "all"
  for n in policy.split(",") { if n.trim() == tname { yes = true } }
  if yes {
    print("approved guarded tool {tname}: TIN_APPROVE")
    return true
  }
  let path = __raw_appr_get(2)
  if path.len == 0 {
    var where = __raw_appr_get(0)
    if where.len == 0 { where = "this request" }
    var ways: string[] = []
    for w in __raw_appr_get(1).split("\n") { if w.len > 0 { ways.push(w) } }
    ways.push("set TIN_APPROVE={tname} in the server's environment")
    let why = where + " has no way to ask a person; " + __tin_appr_or(ways)
    print("denied guarded tool {tname}: {why}")
    __tin_appr_no(tname, why, true)
    return false
  }
  let ms = __tin_appr_ms()
  let r = __tin_appr_ask(tname, call, ms)
  if r == 1 {
    print("approved guarded tool {tname}: yes over {path}")
    return true
  }
  if r == 0 {
    print("denied guarded tool {tname}: no over {path}")
    __tin_appr_no(tname, "the person said no", false)
    return false
  }
  if r == -1 {
    let why = "nobody answered within " + __tin_appr_secs(ms)
    print("denied guarded tool {tname}: {why} over {path}")
    __tin_appr_no(tname, why, true)
    return false
  }
  // the client left: its conversation ends with it, as tin serve stops its instance (src/native/tinhost.c: the request
  // ends at its next model call or wait)
  print("denied guarded tool {tname}: the conversation on {path} stopped before an answer")
  false
}
/// The first 40 UTF-16 units of s, as JavaScript's slice(0, 40) takes them (a pair it would split is left out)
fn __tin_appr_clip(s: string): string {
  var out = ""
  var n = 0
  for c in s.chars() {
    let w = if int(c) > 65535 { 2 } else { 1 }
    if n + w > 40 { break }
    out += "{c}"
    n += w
  }
  out
}
/// A client's {"type":"approve"} message (src/serve-approve.ts answer): Ok(its yes or no) when it answers the question
/// open (its id), else Err(the error event, with the message's id)
fn __tin_appr_check(m: Json, open: string): Result<bool, string> {
  let how = "answer a question with \{\"type\":\"approve\",\"id\":\"<its id>\",\"ok\":true} (or \"ok\":false)"
  let id = m.field("id")
  let tagged = (message: string) => {
    var f: (string, Json)[] = [("type", Str("error")), ("message", Str(message))]
    match id {
      Str(_) => f.push(("id", id)),
      Num(_) => f.push(("id", id)),
      _ => {},
    }
    Obj(f).stringify()
  }
  let key = match id {
    Str(s) => s,
    _ => return Err(tagged(how + ": \"id\" must be the question's id, a string")),
  }
  let yes = match m.field("ok") {
    Bool(b) => b,
    _ => return Err(tagged(how + ": \"ok\" must be true or false")),
  }
  if open.len == 0 || key != open { return Err(tagged("no question with id " + jsonQuote(__tin_appr_clip(key)) + " is open on this socket (answered already, withdrawn, or never asked here)")) }
  Ok(yes)
}
/// A JSON object of type "approve" in a text message ("T" + text): the object
fn __tin_appr_answer(m: string): Option<Json> {
  if !m.startsWith("T") { return None }
  let text = m.slice(1, m.len)
  if !text.trimStart().startsWith("\{") { return None }
  match parseJson(text) {
    Ok(j) => if j.field("type").asStr().or("") == "approve" { Some(j) } else { None },
    Err(_) => None,
  }
}
`
/**
 * Asking the client of an agent's WebSocket (native servers; src/serve-approve.ts socketQuestions): the question goes out,
 * then messages are read until its answer, the time (ms), or the client leaving. 1 yes, 0 no, -1 no answer in time
 * (withdrawn with approve_closed), -2 the client left. Answers to other ids and malformed ones get their error at once;
 * anything else waits for the session.
 */
export const ASK_FNS = String.raw`
fn __tin_appr_ask(tname: string, call: string, ms: int): int {
  let n = parseInt(__raw_appr_get(5)).or(0) + 1
  __raw_appr_set(5, "{n}")
  let id = "a{n}"
  let input = if call.startsWith("\{") { parseJson(call).or(Obj([("call", Str(call))])) } else { Obj([("call", Str(call))]) }
  __host_ws_send(Obj([("type", Str("approve")), ("id", Str(id)), ("tool", Str(tname)), ("input", input)]).stringify())
  let until = now() + ms * 1ms
  loop {
    let left = int((until - now()) / 1ms)
    if left <= 0 { break }
    let m = __host_ws_recv_within(left)
    if m.len == 0 { return -2 }
    if m == "W" { break }
    match __tin_appr_answer(m) {
      Some(j) => match __tin_appr_check(j, id) {
        Ok(yes) => return if yes { 1 } else { 0 },
        Err(e) => __host_ws_send(e),
      },
      None => __raw_appr_push(m),
    }
  }
  __host_ws_send(Obj([("type", Str("approve_closed")), ("id", Str(id)), ("message", Str("no answer within " + __tin_appr_secs(ms) + ": not approved"))]).stringify())
  -1
}
`
/** A server without sockets (wasmtime serve): nobody to ask; __tin_srv_approve never gets here (it has no socket path). */
export const ASK_STUB = String.raw`
fn __tin_appr_ask(tname: string, call: string, ms: int): int => -2
`

/** The fixed text of the endpoint functions and of __tin_mcp around its generated parts (compiler/nojs-data.tin carries them for tinc). */
export const ENDPOINT_FNS = String.raw`
fn __tin_problem(status: int, message: string): string => __tin_json(status, Obj([("error", Str(message))]))
/// a header line added after the status line of an encoded response
fn __tin_with(resp: string, head: string): string {
  let nl = resp.indexOf("\n")
  resp.slice(0, nl + 1) + head + "\n" + resp.slice(nl + 1, resp.len)
}
/// [A-Za-z_][A-Za-z0-9_.]*, the agent names serve.ts matches
fn __tin_ident(s: string): bool {
  if s.len == 0 { return false }
  for i in 0..s.len {
    let c = s.byteAt(i)
    let letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95
    if !letter && (i == 0 || !((c >= 48 && c <= 57) || c == 46)) { return false }
  }
  true
}
/// the prompt of POST /agents/<Name>: JSON {"prompt": "..."} or the body as text (serve.ts promptOf)
fn __tin_prompt(headers: Map<string, string>, body: string): Result<string, string> {
  var prompt = body
  if headers.getOr("content-type", "").contains("application/json") {
    match parseJson(body) {
      Err(_) => return Err(__tin_problem(400, "the body is not valid JSON: send \{\"prompt\": \"...\"}")),
      Ok(j) => match j.field("prompt") {
        Str(p) => prompt = p,
        _ => return Err(__tin_problem(400, "send \{\"prompt\": \"...\"}: a JSON object with a string prompt")),
      },
    }
  }
  if prompt.trim().len == 0 { return Err(__tin_problem(400, "the prompt is empty")) }
  Ok(prompt)
}
/// {text, turns, tokens} as JSON, and the guarded calls that were denied with a reason (src/serve.ts askEndpoint reply)
fn __tin_answer(text: string, turns: int, tokens: int): string => __tin_json(200, __tin_appr_reply([("text", Str(text)), ("turns", Num(float(turns))), ("tokens", Num(float(tokens)))]))
/// An event stream when the client accepts one (src/serve.ts askEndpoint): its head goes out now, and from then on
/// every event of the agent loop as it happens (wasi-shim/src/sse.rs)
fn __tin_sse(headers: Map<string, string>): bool {
  if !headers.getOr("accept", "").contains("text/event-stream") { return false }
  __host_sse_start("200\ncontent-type: text/event-stream; charset=utf-8\ncache-control: no-cache\nx-accel-buffering: no\n")
  true
}
/// The last event of an agent's stream: done {text, turns, tokens}, or error {message} (an agent's failure is a panic
/// there, "panic: <why>"); the answer, which ends the stream
fn __tin_sse_end(raw: string, turns: int, tokens: int): string {
  if raw.startsWith("O") {
    __host_sse_send("done", __tin_appr_reply([("text", Str(raw.slice(1, raw.len))), ("turns", Num(float(turns))), ("tokens", Num(float(tokens)))]).stringify())
  } else {
    let parts = raw.slice(1, raw.len).split("\n")
    __host_sse_send("error", Obj([("message", Str("panic: " + join(parts.slice(2, parts.len), "\n")))]).stringify())
  }
  "200\n\n"
}
` + APPROVE_FNS
/** The fixed text of POST /mcp (compiler/nojs-data.tin carries it for tinc): see the header of this file. */
export const MCP_FNS = String.raw`
/// one JSON answer, as src/mcp-server.ts jsonResponse writes it (compact; "extra": more header lines)
fn __tin_mcp_json(status: int, j: Json, extra: string): string => "{status}\ncontent-type: application/json\n" + extra + "\n" + j.stringify()
fn __tin_mcp_err(id: Json, code: int, message: string): Json => Obj([("jsonrpc", Str("2.0")), ("id", id), ("error", Obj([("code", Num(float(code))), ("message", Str(message))]))])
fn __tin_mcp_errd(id: Json, code: int, message: string, data: Json): Json => Obj([("jsonrpc", Str("2.0")), ("id", id), ("error", Obj([("code", Num(float(code))), ("message", Str(message)), ("data", data)]))])
fn __tin_mcp_obj(j: Json): bool => match j {
  Obj(_) => true,
  _ => false,
}
// what is wrong with a message's JSON-RPC shape ("" for nothing), and the id to answer with (src/mcp-server.ts shapeError)
fn __tin_mcp_shape(msg: Json): (string, Json) {
  if !__tin_mcp_obj(msg) { return ("not a JSON-RPC message: send one JSON object per message (batches are not supported)", Null) }
  let good = match msg.field("id") {
    Str(_) => true,
    Num(x) => x == floor(x),
    _ => false,
  }
  let id = if good { msg.field("id") } else { Null }
  if msg.field("jsonrpc").asStr().or("") != "2.0" { return ("jsonrpc must be \"2.0\"", id) }
  if msg.has("method") {
    match msg.field("method") {
      Str(_) => {},
      _ => return ("method must be a string", id),
    }
    if msg.has("id") && !good { return ("id must be a string or an integer", Null) }
    return ("", id)
  }
  if msg.has("result") || msg.has("error") { return ("", id) }
  ("a request needs a method; a response needs result or error", id)
}
fn __tin_mcp_vers(): Json {
  var vs: Json[] = []
  for v in __tin_mcp_versions() { vs.push(Str(v)) }
  Arr(vs)
}
fn __tin_mcp_info(): Json => Obj([("io.modelcontextprotocol/serverInfo", Obj([("name", Str(__tin_mcp_server())), ("version", Str("0.1.0"))]))])
/// a header value sent base64-wrapped (=?base64?...?=) read as its text
fn __tin_mcp_header(v: string): string {
  if !v.startsWith("=?base64?") || !v.endsWith("?=") || v.len < 11 { return v }
  match base64Bytes(v.slice(9, v.len - 2)) {
    Ok(b) => match b.text() {
      Ok(t) => t,
      Err(_) => v,
    },
    Err(_) => v,
  }
}
/// src/mcp-server.ts originAllowed: the endpoint's own origin, a page on this machine, or one TIN_MCP_ORIGINS lists
fn __tin_mcp_origin(origin: string, host: string): bool {
  for o in env("TIN_MCP_ORIGINS").split(",") {
    let t = o.trim()
    if t == "*" || (t.len > 0 && t == origin) { return true }
  }
  var rest = ""
  if origin.startsWith("http://") { rest = origin.slice(7, origin.len) } else if origin.startsWith("https://") { rest = origin.slice(8, origin.len) } else { return false }
  if origin == "http://" + host { return true }
  let slash = rest.indexOf("/")
  if slash >= 0 { rest = rest.slice(0, slash) }
  var name = rest
  if rest.startsWith("[") {
    let close = rest.indexOf("]")
    if close >= 0 { name = rest.slice(0, close + 1) }
  } else {
    let colon = rest.indexOf(":")
    if colon >= 0 { name = rest.slice(0, colon) }
  }
  name == "localhost" || name == "127.0.0.1" || name == "[::1]"
}
fn __tin_mcp_text(text: string, failed: bool): Json => Obj([("content", Arr([Obj([("type", Str("text")), ("text", Str(text))])])), ("isError", Bool(failed))])
/// a result in the request's era: a modern one says resultType and who answered
fn __tin_mcp_result(fields: (string, Json)[], modern: bool): Json {
  if !modern { return Obj(fields) }
  var all: (string, Json)[] = [("resultType", Str("complete"))]
  for f in fields { all.push(f) }
  all.push(("_meta", __tin_mcp_info()))
  Obj(all)
}
fn __tin_mcp(method: string, headers: Map<string, string>, body: string): string {
  let origin = headers.getOr("origin", "")
  if origin.len > 0 && !__tin_mcp_origin(origin, headers.getOr("host", "")) {
    return __tin_mcp_json(403, __tin_mcp_err(Null, -32600, "forbidden: requests from {origin} may not use this MCP endpoint (set TIN_MCP_ORIGINS to allow it)"), "")
  }
  if method == "DELETE" { return __tin_mcp_json(405, __tin_mcp_err(Null, -32600, "nothing to end: this endpoint keeps no session by that id; POST JSON-RPC to it"), "allow: POST\n") }
  if method != "POST" { return __tin_mcp_json(405, __tin_mcp_err(Null, -32600, "this MCP endpoint answers POST only (no server-to-client stream); POST one JSON-RPC message to it"), "allow: POST\n") }
  let msg = match parseJson(body) {
    Ok(j) => j,
    Err(_) => return __tin_mcp_json(400, __tin_mcp_err(Null, -32700, "parse error: the body must be one JSON-RPC message"), ""),
  }
  if !__tin_mcp_obj(msg) { return __tin_mcp_json(400, __tin_mcp_err(Null, -32600, "one JSON-RPC message per POST (batches are not supported)"), "") }
  let shape = __tin_mcp_shape(msg)
  if shape.0 != "" { return __tin_mcp_json(400, __tin_mcp_err(shape.1, -32600, shape.0), "") }
  let id = msg.field("id")
  let params = msg.field("params")
  let meta = params.field("_meta")
  let modern = __tin_mcp_obj(meta) && meta.has("io.modelcontextprotocol/protocolVersion")
  let m = match msg.field("method") {
    Str(s) => s,
    _ => "",
  }
  let isMethod = match msg.field("method") {
    Str(_) => true,
    _ => false,
  }
  let hv = headers.getOr("mcp-protocol-version", "")
  if modern {
    let v = meta.field("io.modelcontextprotocol/protocolVersion")
    let want = match v {
      Str(s) => s,
      _ => v.stringify(),
    }
    // the headers say what the body says, so a gateway can route on them without reading it
    if !headers.has("mcp-protocol-version") || hv != want { return __tin_mcp_json(400, __tin_mcp_err(id, -32020, "Header mismatch: MCP-Protocol-Version header value '{hv}' does not match body value '{want}'"), "") }
    if isMethod && !id.isNull() {
      if !headers.has("mcp-method") || __tin_mcp_header(headers.getOr("mcp-method", "")) != m { return __tin_mcp_json(400, __tin_mcp_err(id, -32020, "Header mismatch: Mcp-Method header value '" + headers.getOr("mcp-method", "") + "' does not match body value '{m}'"), "") }
      let named = if m == "resources/read" { params.field("uri") } else if m == "tools/call" || m == "prompts/get" { params.field("name") } else { Null }
      let has = if m == "resources/read" { params.has("uri") } else if m == "tools/call" || m == "prompts/get" { params.has("name") } else { false }
      if has {
        let nv = match named {
          Str(s) => s,
          _ => named.stringify(),
        }
        if !headers.has("mcp-name") || __tin_mcp_header(headers.getOr("mcp-name", "")) != nv { return __tin_mcp_json(400, __tin_mcp_err(id, -32020, "Header mismatch: Mcp-Name header value '" + headers.getOr("mcp-name", "") + "' does not match body value '{nv}'"), "") }
      }
    }
    if v.asStr().or("") != "2026-07-28" {
      return __tin_mcp_json(400, __tin_mcp_errd(id, -32022, "Unsupported protocol version", Obj([("supported", __tin_mcp_vers()), ("requested", v)])), "")
    }
    if !__tin_mcp_obj(meta.field("io.modelcontextprotocol/clientCapabilities")) {
      return __tin_mcp_json(400, __tin_mcp_err(id, -32602, "params._meta needs io.modelcontextprotocol/clientCapabilities (an object; \{} when the client offers nothing)"), "")
    }
  } else if hv.len > 0 && !__tin_mcp_versions().contains(hv) {
    return __tin_mcp_json(400, __tin_mcp_errd(id, -32022, "Unsupported protocol version: {hv}", Obj([("supported", __tin_mcp_vers()), ("requested", Str(hv))])), "")
  }
  // a notification, or the client's answer to a question (this server asks none): nothing to answer
  if !isMethod || id.isNull() { return "202\n\n" }
  let streams = headers.getOr("accept", "").contains("text/event-stream")
  if m == "subscriptions/listen" {
    if !streams { return __tin_mcp_json(400, __tin_mcp_err(id, -32600, "subscriptions/listen answers on an event stream: send Accept: application/json, text/event-stream"), "") }
    // acknowledged, then ended: a built server's tools never change
    __host_sse_start("200\ncontent-type: text/event-stream\ncache-control: no-cache\nx-accel-buffering: no\n")
    if !modern {
      __host_sse_send("message", __tin_mcp_err(id, -32601, "method not found: subscriptions/listen (a modern request: _meta with the protocol version)").stringify())
      return "200\n\n"
    }
    __host_sse_send("message", Obj([("jsonrpc", Str("2.0")), ("method", Str("notifications/subscriptions/acknowledged")), ("params", Obj([("_meta", Obj([("io.modelcontextprotocol/subscriptionId", id)])), ("notifications", Obj([]))]))]).stringify())
    __host_sse_send("message", Obj([("jsonrpc", Str("2.0")), ("id", id), ("result", Obj([("resultType", Str("complete")), ("_meta", Obj([("io.modelcontextprotocol/subscriptionId", id), ("io.modelcontextprotocol/serverInfo", Obj([("name", Str(__tin_mcp_server())), ("version", Str("0.1.0"))]))]))]))]).stringify())
    return "200\n\n"
  }
  let answer = __tin_mcp_answer(id, m, params, modern)
  var status = 200
  if modern {
    let code = answer.field("error").field("code").asNum().or(0.0)
    if code == -32601.0 { status = 404 } else if code == -32020.0 || code == -32021.0 || code == -32022.0 { status = 400 }
  }
  __tin_mcp_json(status, answer, "")
}
/// src/mcp-server.ts McpServer.handle for a server whose tools are its agents and its tool fns
fn __tin_mcp_answer(id: Json, m: string, params: Json, modern: bool): Json {
  let ok = (result: Json) => Obj([("jsonrpc", Str("2.0")), ("id", id), ("result", result)])
  if m == "initialize" {
    let asked = params.field("protocolVersion").asStr().or("")
    let v = if asked == "2025-11-25" || asked == "2025-06-18" || asked == "2025-03-26" || asked == "2024-11-05" { asked } else { "2025-11-25" }
    return ok(Obj([("protocolVersion", Str(v)), ("capabilities", Obj([("tools", Obj([("listChanged", Bool(false))]))])), ("serverInfo", Obj([("name", Str(__tin_mcp_server())), ("version", Str("0.1.0"))]))]))
  }
  if m == "server/discover" { return ok(Obj([("resultType", Str("complete")), ("supportedVersions", __tin_mcp_vers()), ("capabilities", Obj([("tools", Obj([("listChanged", Bool(false))]))])), ("ttlMs", Num(3600000.0)), ("cacheScope", Str("public")), ("_meta", __tin_mcp_info())])) }
  if m == "ping" { return ok(Obj([])) }
  if m == "tools/list" {
    let all = __tin_mcp_tools()
    var at = 0
    if params.has("cursor") {
      let c = params.field("cursor")
      var good = false
      match c {
        Str(s) => if s.len > 1 && s.startsWith("c") {
          let ds = s.slice(1, s.len)
          var digits = true
          for i in 0..ds.len { if ds.byteAt(i) < 48 || ds.byteAt(i) > 57 { digits = false } }
          if digits {
            at = parseInt(ds).or(-1)
            good = at >= 0 && at <= all.len
          }
        },
        _ => {},
      }
      if !good { return __tin_mcp_err(id, -32602, "invalid cursor: " + c.stringify() + " (use the nextCursor of the page before)") }
    }
    let end = if at + 100 < all.len { at + 100 } else { all.len }
    var tools: Json[] = []
    for i in at..end { tools.push(parseJson(all[i]).or(Null)) }
    var fields: (string, Json)[] = [("tools", Arr(tools))]
    if at + 100 < all.len { fields.push(("nextCursor", Str("c{at + 100}"))) }
    if modern {
      fields.push(("ttlMs", Num(3600000.0)))
      fields.push(("cacheScope", Str("public")))
    }
    return ok(__tin_mcp_result(fields, modern))
  }
  if m == "tools/call" {
    let names = __tin_mcp_names()
    let name = match params.field("name") {
      Str(s) => s,
      _ => return __tin_mcp_err(id, -32602, "tools/call needs params.name, the name of a tool (tools: " + (if names.len > 0 { join(names, ", ") } else { "none" }) + ")"),
    }
    if !names.contains(name) { return __tin_mcp_err(id, -32602, "unknown tool: {name} (tools: " + (if names.len > 0 { join(names, ", ") } else { "none" }) + ")") }
    if modern && params.has("requestState") { return __tin_mcp_err(id, -32602, "requestState is unknown or has expired; send the tools/call again without it") }
    if __tin_mcp_fns().contains(name) {
      // a tool fn (src/serve.ts callTool): its arguments an object, each one it takes (runtime.ts callTool), then the
      // agents' dispatch: decoded to the parameter types, a panic answered as the call's error
      let given = params.field("arguments")
      let input = match given {
        Obj(_) => __tin_jsorder(given),
        Null => Obj([]),
        _ => return ok(__tin_mcp_result([("content", Arr([Obj([("type", Str("text")), ("text", Str("Error: arguments must be an object"))])])), ("isError", Bool(true))], modern)),
      }
      let takes = __tin_mcp_takes(name)
      var extra: string[] = []
      for kv in input.entries() { if !takes.contains(kv.0) { extra.push("'" + kv.0 + "'") } }
      if extra.len > 0 {
        let why = "Error: unknown argument" + (if extra.len > 1 { "s" } else { "" }) + " " + join(extra, ", ") + " (" + name + " takes: " + (if takes.len > 0 { join(takes, ", ") } else { "nothing" }) + ")"
        return ok(__tin_mcp_result([("content", Arr([Obj([("type", Str("text")), ("text", Str(why))])])), ("isError", Bool(true))], modern))
      }
      __tin_appr_at("a call through /mcp (a built server cannot ask its client)", "")
      let r = __tin_mcp_tool(name, input)
      return ok(__tin_mcp_result([("content", Arr([Obj([("type", Str("text")), ("text", Str(r.0))])])), ("isError", Bool(r.1))], modern))
    }
    let prompt = match params.field("arguments").field("prompt") {
      Str(s) => s,
      _ => return ok(__tin_mcp_result([("content", Arr([Obj([("type", Str("text")), ("text", Str("Error: prompt must be a string"))])])), ("isError", Bool(true))], modern)),
    }
    // a built server's /mcp asks no client (src/serve.ts asks one that can show a form, by elicitation)
    __tin_appr_at("a call through /mcp (a built server cannot ask its client)", "")
    let text = __tin_mcp_ask(name, prompt)
    return ok(__tin_mcp_result([("content", Arr([Obj([("type", Str("text")), ("text", Str(text))])])), ("isError", Bool(false))], modern))
  }
  if m == "resources/list" || m == "resources/templates/list" || m == "resources/read" { return __tin_mcp_err(id, -32601, "method not found: {m} (this server has no resources)") }
  if m == "prompts/list" || m == "prompts/get" { return __tin_mcp_err(id, -32601, "method not found: {m} (this server has no prompts)") }
  if m == "completion/complete" { return __tin_mcp_err(id, -32601, "method not found: {m} (this server offers no completion)") }
  __tin_mcp_err(id, -32601, "method not found: {m}")
}
`
