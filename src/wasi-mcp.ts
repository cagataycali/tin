// `import mcp` without JavaScript (native executables): src/mcp.ts's client written in Tin, compiled into the program.
// compileNoJs (src/wasi-agents.ts) adds the client (mcpClient) and, for each extern fn an MCP server answers, a function
// __tin_extern_<name> (mcpExterns, here, and compiler/nojs.tin njMcpExterns for tinc: the same text); the checker
// then compiles the extern's body as a call to it (src/checker.ts externBody), so no js_call is left.
//
// The client, as src/mcp.ts:
// - one connection per import, opened at its first call: a process started with the command (stdio, in the folder of
//   the program's source, as tin run does), or Streamable HTTP for a URL (#bearer=NAME sends the key from NAME);
// - server/discover first (modern, _meta on every request), else initialize (legacy); every page of tools/list; then
//   the extern fns of the import are checked against the tool list (by Node before main; here at that first call);
// - tools/call; input_required and a legacy server's elicitation/create are asked at the terminal when stdin is one
//   (a form field by field; nobody to ask: elicitation is not offered), roots/list answers none, sampling is refused;
// - a tool error is the extern's Err (Result) or a panic; the value is structuredContent, else the text (parsed as JSON
//   unless the extern returns a string), decoded strictly into the declared type.
// What it cannot do natively: a call has no time limit and is not cancelled when its task is stopped (a process's
// stdout is read with a blocking read; th_proc_read would need to wait in th_park as sockets do), so --trace shows
// progress only for HTTP servers that stream it, and the discover probe waits for a legacy server's answer.

import type { CompileResult } from './compiler.ts'
import type { TypeDesc } from './ir.ts'

type Meta = CompileResult['meta']
const q = (s: string) => JSON.stringify(s).replace(/\{/g, '\\{')

/** The extern fns each `import mcp` answers: index of the import among the mcp ones, its command, the externs. */
export function mcpImports(meta: Meta): { k: number; spec: string; externs: NonNullable<Meta['externs']> }[] {
  const imports = meta.imports ?? []
  const mcp = imports.filter((s) => s.startsWith('mcp:'))
  return mcp.map((spec, k) => ({
    k,
    spec: spec.slice(4),
    // an extern of no import block is the one import's when it is the only one
    externs: (meta.externs ?? []).filter((x) => x.module === spec || (x.module === undefined && imports.length === 1)),
  }))
}

/** Whether every extern fn of the program is answered by an MCP server (so the no-JS client can answer them all). */
export function allMcp(meta: Meta): boolean {
  const xs = meta.externs ?? []
  const answered = new Set(mcpImports(meta).flatMap((i) => i.externs))
  return xs.length > 0 && xs.every((x) => answered.has(x))
}

/** The plain-data kind of a Tin type, as src/interop.ts jsonKind ('' when it is not checked). */
function jsonKind(types: TypeDesc[], id: number): string {
  const t = types[id] as any
  if (t.k === 'enum' && t.base === 'Option') return jsonKind(types, t.variants[0].fields[0].type)
  return ({ int: 'integer', i64: 'integer', float: 'number', duration: 'number', frequency: 'number', angle: 'number', bool: 'boolean', string: 'string', array: 'array', struct: 'object' } as Record<string, string>)[t.k] ?? ''
}

/** src/interop.ts typeName: how an error names a declared type. */
function shortName(types: TypeDesc[], id: number): string {
  const t = types[id] as any
  return t.k === 'array' ? shortName(types, t.elem) + '[]' : t.k === 'struct' || t.k === 'enum' ? t.name : t.k
}

/**
 * The functions that answer the program's MCP externs. `dir`: the folder of the program's source (the server's
 * working directory). `decoder(id, true)` / `encoder(id)`: the codecs of src/wasi-agents.ts.
 */
export function mcpExterns(meta: Meta, dir: string, typeName: (id: number) => string, decoder: (id: number, strict?: boolean) => string, encoder: (id: number) => string): string {
  const types = meta.types as TypeDesc[]
  const out: string[] = []
  for (const imp of mcpImports(meta)) {
    const wants = imp.externs.map((x) => {
      const fields = (types[x.args] as any).fields as { name: string; type: number }[]
      return [x.name, ...fields.map((f) => [f.name, jsonKind(types, f.type), shortName(types, f.type)])]
    })
    out.push(`fn __tin_mcp_wants${imp.k}(): string => ${q(JSON.stringify(wants))}`)
    for (const x of imp.externs) {
      const fields = (types[x.args] as any).fields as { name: string; type: number }[]
      const params = fields.map((f) => `${f.name}: ${typeName(f.type)}`).join(', ')
      const ret: any = x.ret >= 0 ? types[x.ret] : undefined
      const result = ret?.k === 'enum' && ret.base === 'Result'
      const inner = result ? ret.variants[0].fields[0].type : x.ret
      const json = inner >= 0 && (types[inner] as any).k !== 'string'
      const args = `Obj([${fields.map((f) => `(${q(f.name)}, ${encoder(f.type)}(${f.name}))`).join(', ')}])`
      const call = `__tin_mcp_ext(${imp.k}, ${q(imp.spec)}, ${q(dir)}, ${q(x.name)}, __tin_mcp_wants${imp.k}(), ${args}, ${json})`
      let body: string
      if (x.ret < 0) body = `  match ${call} {\n    Ok(_) => {}\n    Err(e) => panic(e)\n  }`
      else if (result) body = `  match ${call} {\n    Ok(j) => match ${decoder(inner, true)}(j, ${q(x.name)}) {\n      Ok(v) => Ok(v)\n      Err(e) => panic(e)\n    }\n    Err(e) => Err(e)\n  }`
      else body = `  match ${call} {\n    Ok(j) => match ${decoder(x.ret, true)}(j, ${q(x.name)}) {\n      Ok(v) => v\n      Err(e) => panic(e)\n    }\n    Err(e) => panic(e)\n  }`
      out.push(`fn __tin_extern_${x.name}(${params})${x.ret >= 0 ? `: ${typeName(x.ret)}` : ''} {\n${body}\n}`)
    }
  }
  return out.join('\n') + '\n' + mcpClient(mcpImports(meta).map((i) => i.spec))
}

/** The client (see the header), in parts: a program whose servers are all stdio, or all HTTP, gets no code of the
 *  other transport (an HTTP client in a native build links TLS). Per import k, twelve strings of one cell from 12 * k. */
export const MCP_CLIENT_CORE = `
// ── import mcp without JavaScript (src/wasi-mcp.ts): the client of src/mcp.ts ──
// the cell, per import k from 12 * k: 0 "open", or "!" and why it could not be opened; 1 "m" (modern) or "l" (legacy);
// 2 the version; 3 the next request id; 4 the process (stdio); 5 the session (legacy HTTP); 6 the URL (HTTP); 7 the
// Authorization header; 8 the command as a person reads it; 9 "1" when a person can answer (stdin is a terminal);
// 10 its tools (a JSON array)
fn __raw_mcpc_cell(): int => __ptr("\\u{0}\\u{0}\\u{0}\\u{0}tin-mcpc-cell") + 4
fn __raw_mcpc(): int {
  let cell = __raw_mcpc_cell()
  var p = __load32(cell)
  if p == 0 {
    let s = [""]
    p = __ptr(s)
    __store32(cell, p)
  }
  p
}
fn __tin_mcpc_at(s: inout string[], i: int): string => if i < s.len { s[i] } else { "" }
fn __raw_mcpc_get(i: int): string {
  var s: string[] = __val(__raw_mcpc())
  __tin_mcpc_at(&s, i)
}
fn __tin_mcpc_put(s: inout string[], i: int, v: string) {
  while s.len <= i { s.push("") }
  s[i] = v
}
fn __raw_mcpc_set(i: int, v: string) {
  var s: string[] = __val(__raw_mcpc())
  __tin_mcpc_put(&s, i, v)
}

/// --trace (compiler/taperun.tin turns these on): progress and log lines
fn __tin_mcpc_tracing(): bool => false
fn __tin_mcpc_traced(line: string) {}

type TinMcpErr__ = { code: int, message: string, data: Json }

fn __tin_mcpc_obj(j: Json): bool => match j {
  Obj(_) => true
  _ => false
}

/// splitCommand (src/mcp.ts): spaces separate, "double" or 'single' quotes group; no shell
fn __tin_mcpc_words(cmd: string): Result<string[], string> {
  var words: string[] = []
  var cur = ""
  var quote = ""
  var any = false
  for c in cmd.chars() {
    let s = "{c}"
    if quote.len > 0 {
      if s == quote { quote = "" } else { cur += s }
    } else if s == "\\"" || s == "'" {
      quote = s
      any = true
    } else if s == " " || s == "\\t" || s == "\\n" || s == "\\r" {
      if cur.len > 0 || any { words.push(cur) }
      cur = ""
      any = false
    } else {
      cur += s
    }
  }
  if quote.len > 0 { return Err("unclosed {quote} in the command: {cmd}") }
  if cur.len > 0 || any { words.push(cur) }
  Ok(words)
}

/// text a server sent, as it may be put on a screen (src/approve-policy.ts shownText)
fn __tin_mcpc_shown(s: string): string {
  var out = ""
  for c in s.chars() {
    let k = int(c)
    if (k >= 127 && k <= 159) || k == 1564 || k == 8206 || k == 8207 || (k >= 8232 && k <= 8238) || (k >= 8294 && k <= 8297) {
      out += "\\\\u{k:04x}"
    } else {
      out += "{c}"
    }
  }
  out
}

/// what tin offers a server: a form, when a person can answer one
fn __tin_mcpc_caps(k: int): Json => if __raw_mcpc_get(12 * k + 9) == "1" { Obj([("elicitation", Obj([("form", Obj([]))]))]) } else { Obj([]) }

fn __tin_mcpc_meta(k: int): Json => Obj([("io.modelcontextprotocol/protocolVersion", Str(__raw_mcpc_get(12 * k + 2))), ("io.modelcontextprotocol/clientCapabilities", __tin_mcpc_caps(k)), ("io.modelcontextprotocol/clientInfo", Obj([("name", Str("tin")), ("version", Str("0.1.0"))]))])

/// params in the connection's era: a modern request carries _meta
fn __tin_mcpc_params(k: int, params: (string, Json)[]): Json {
  if __raw_mcpc_get(12 * k + 1) != "m" { return Obj(params) }
  var ps = params
  ps.push(("_meta", __tin_mcpc_meta(k)))
  Obj(ps)
}

fn __tin_mcpc_label(k: int): string {
  let url = __raw_mcpc_get(12 * k + 6)
  if url.len > 0 { "the MCP server " + url } else { "the MCP server \\"" + __raw_mcpc_get(12 * k + 8) + "\\"" }
}

/// The extern fn's call: the connection (opened and checked the first time), then the tool. Ok: what the extern returns
/// as JSON; Err: the tool's error, or why the server could not answer.
fn __tin_mcp_ext(k: int, spec: string, dir: string, name: string, wants: string, args: Json, json: bool): Result<Json, string> {
  let b = 12 * k
  let state = __raw_mcpc_get(b)
  if state.startsWith("!") { panic(state.slice(1, state.len)) }
  if state != "open" {
    match __tin_mcpc_connect(k, spec, dir, wants) {
      Ok(_) => __raw_mcpc_set(b, "open")
      Err(e) => {
        let why = "import mcp \\"" + spec.split("#")[0] + "\\": " + e
        __raw_mcpc_set(b, "!" + why)
        panic(why)
      }
    }
  }
  // drop absent Options: MCP servers expect a missing key, not null
  var sent: (string, Json)[] = []
  for kv in args.entries() { if !kv.1.isNull() { sent.push(kv) } }
  __tin_mcpc_call(k, __tin_mcpc_tool(k, name), Obj(sent), json)
}

/// the server's name for the tool an extern answers to: the same, or spelled with - or . where Tin has _
fn __tin_mcpc_norm(n: string): string => n.replace("-", "_").replace(".", "_")
fn __tin_mcpc_tool(k: int, name: string): string {
  let tools = __tin_mcpc_tools(k)
  for t in tools {
    let n = t.field("name").asStr().or("")
    if __tin_mcpc_norm(n) == name { return n }
  }
  name
}
fn __raw_mcpc_tools_key(k: int): int => 12 * k + 10
fn __tin_mcpc_tools(k: int): Json[] => parseJson(__raw_mcpc_get(__raw_mcpc_tools_key(k))).or(Arr([])).items()

/// start (stdio) or reach (HTTP) the server, find its era, list its tools, check the externs against them
fn __tin_mcpc_connect(k: int, spec: string, dir: string, wants: string): Result<bool, string> {
  let b = 12 * k
  __raw_mcpc_set(b + 3, "1")
  if spec.startsWith("http://") || spec.startsWith("https://") {
    let parts = spec.split("#")
    __raw_mcpc_set(b + 6, parts[0])
    if parts.len > 1 {
      let frag = parts[1]
      if !frag.startsWith("bearer=") || frag.len == 7 { return Err("the only fragment import mcp reads is #bearer=ENV_NAME (a key from the environment); got #" + frag) }
      let name = frag.slice(7, frag.len)
      let key = env(name)
      if key.len == 0 { return Err("#bearer={name}: {name} is not set (export {name}=… or tin secrets set {name})") }
      __raw_mcpc_set(b + 7, "Bearer " + key)
    }
  } else {
    __raw_mcpc_set(b + 8, spec)
    __tin_mcpc_start(k, spec, dir)?
  }
  // a person can answer a server's form when stdin is a terminal
  __raw_mcpc_set(b + 9, match command("sh", ["-c", "test -t 0"]).runInherit() {
    Ok(s) => if s == 0 { "1" } else { "" }
    Err(_) => ""
  })
  // the era: server/discover; a server that answers anything but a discover result or a modern error is legacy
  __raw_mcpc_set(b + 1, "m")
  __raw_mcpc_set(b + 2, "2026-07-28")
  var modern = false
  match __tin_mcpc_rpc(k, "server/discover", Obj([("_meta", __tin_mcpc_meta(k))])) {
    Ok(r) => for v in r.field("supportedVersions").items() { if v.asStr().or("") == "2026-07-28" { modern = true } }
    Err(e) => {
      if e.code == -32022 { for v in e.data.field("supported").items() { if v.asStr().or("") == "2026-07-28" { modern = true } } }
      if e.code == -1 { return Err(e.message) }
    }
  }
  if !modern {
    __raw_mcpc_set(b + 1, "l")
    let r = match __tin_mcpc_rpc(k, "initialize", Obj([("protocolVersion", Str("2025-11-25")), ("capabilities", __tin_mcpc_caps(k)), ("clientInfo", Obj([("name", Str("tin")), ("version", Str("0.1.0"))]))])) {
      Ok(x) => x
      Err(e) => return Err(e.message)
    }
    let v = r.field("protocolVersion").asStr().or("2025-11-25")
    __raw_mcpc_set(b + 2, if v == "2025-11-25" || v == "2025-06-18" || v == "2025-03-26" || v == "2024-11-05" { v } else { "2025-11-25" })
    __tin_mcpc_notify(k, "notifications/initialized", Obj([]))
  }
  var tools: Json[] = []
  var cursor = ""
  while true {
    var ps: (string, Json)[] = []
    if cursor.len > 0 { ps.push(("cursor", Str(cursor))) }
    let page = match __tin_mcpc_rpc(k, "tools/list", __tin_mcpc_params(k, ps)) {
      Ok(x) => x
      Err(e) => return Err(e.message)
    }
    for t in page.field("tools").items() { tools.push(t) }
    cursor = page.field("nextCursor").asStr().or("")
    if cursor.len == 0 { break }
  }
  __raw_mcpc_set(__raw_mcpc_tools_key(k), Arr(tools).stringify())
  __tin_mcpc_check(k, tools, wants)
}

/// src/interop.ts mcpModule: each extern fn against the tool it calls
fn __tin_mcpc_check(k: int, tools: Json[], wants: string): Result<bool, string> {
  var names: string[] = []
  for t in tools { names.push(t.field("name").asStr().or("")) }
  let list = if names.len > 0 { join(names, ", ") } else { "none" }
  for w in parseJson(wants).or(Arr([])).items() {
    let xs = w.items()
    let x = xs[0].asStr().or("")
    var hit = Null
    for t in tools { if __tin_mcpc_norm(t.field("name").asStr().or("")) == x { hit = t } }
    if hit.isNull() { return Err("the server has no tool '{x}' (its tools: {list})") }
    let tn = hit.field("name").asStr().or("")
    let props = hit.field("inputSchema").field("properties")
    var declared: string[] = []
    for i in 1..xs.len { declared.push(xs[i].items()[0].asStr().or("")) }
    for req in hit.field("inputSchema").field("required").items() {
      let r = req.asStr().or("")
      if !declared.contains(r) { return Err("tool '{tn}' needs the argument '{r}', which extern fn {x} does not declare") }
    }
    for i in 1..xs.len {
      let p = xs[i].items()
      let pn = p[0].asStr().or("")
      let want = p[1].asStr().or("")
      if !props.has(pn) {
        var keys: string[] = []
        for kv in props.entries() { keys.push(kv.0) }
        return Err("tool '{tn}' has no argument '{pn}' (it takes: " + (if keys.len > 0 { join(keys, ", ") } else { "nothing" }) + ")")
      }
      var have: string[] = []
      match props.field(pn).field("type") {
        Str(s) => have.push(s)
        Arr(ts) => for t in ts { have.push(t.asStr().or("")) }
        _ => {}
      }
      let fits = want.len == 0 || have.len == 0 || have.contains(want) || (want == "integer" && have.contains("number"))
      if !fits { return Err("argument '{pn}' of '{tn}' is " + join(have, " | ") + ", but extern fn {x} declares it " + p[2].asStr().or("")) }
    }
  }
  Ok(true)
}

/// tools/call, with the person's answers when the server asks (input_required) until it completes
fn __tin_mcpc_call(k: int, name: string, args: Json, json: bool): Result<Json, string> {
  var params: (string, Json)[] = [("name", Str(name)), ("arguments", args)]
  var round = 0
  var r = Null
  while true {
    r = match __tin_mcpc_rpc(k, "tools/call", __tin_mcpc_params(k, params)) {
      Ok(x) => x
      Err(e) => return Err(e.message)
    }
    if r.field("resultType").asStr().or("") != "input_required" { break }
    round += 1
    if round > 20 { return Err(__tin_mcpc_label(k) + " kept asking for input ({name}): gave up after 20 rounds") }
    var answers: (string, Json)[] = []
    for kv in r.field("inputRequests").entries() {
      let method = kv.1.field("method").asStr().or("")
      if method == "elicitation/create" { answers.push((kv.0, __tin_mcpc_elicit(k, kv.1.field("params")))) }
      else if method == "roots/list" { answers.push((kv.0, Obj([("roots", Arr([]))]))) }
      else { return Err(__tin_mcpc_label(k) + " asked for {method} during {name}, which tin does not offer") }
    }
    params = [("name", Str(name)), ("arguments", args), ("inputResponses", Obj(answers))]
    if r.has("requestState") { params.push(("requestState", r.field("requestState"))) }
  }
  var texts: string[] = []
  for c in r.field("content").items() { if c.field("type").asStr().or("") == "text" { texts.push(c.field("text").asStr().or("")) } }
  let text = join(texts, "\\n")
  if r.field("isError").asBool().or(false) { return Err(if text.len > 0 { text } else { "{name} failed" }) }
  if r.has("structuredContent") { return Ok(r.field("structuredContent")) }
  if !json { return Ok(Str(text)) }
  match parseJson(text) {
    Ok(j) => Ok(j)
    Err(_) => Ok(Str(text))
  }
}

/// a server's form, asked at the terminal one field at a time (src/mcp.ts askForm); nobody to ask: declined
fn __tin_mcpc_elicit(k: int, params: Json): Json {
  let decline = Obj([("action", Str("decline"))])
  if __raw_mcpc_get(12 * k + 9) != "1" || params.field("mode").asStr().or("") == "url" { return decline }
  let schema = params.field("requestedSchema")
  var required: string[] = []
  for r in schema.field("required").items() { required.push(r.asStr().or("")) }
  var head = "\\n" + __tin_mcpc_shown(__tin_mcpc_label(k)) + " asks: " + __tin_mcpc_shown(params.field("message").asStr().or("")) + "\\n"
  var content: (string, Json)[] = []
  for kv in schema.field("properties").entries() {
    let s = kv.1
    let kind = s.field("type").asStr().or("")
    var choices: Json[] = []
    for c in s.field("enum").items() { choices.push(c) }
    for o in s.field("oneOf").items() { choices.push(o.field("const")) }
    var shownChoices: string[] = []
    for c in choices { shownChoices.push(c.asStr().or(c.stringify())) }
    let hint = if kind == "boolean" { "[y/n]" } else if choices.len > 0 { "(" + join(shownChoices, " | ") + ")" } else if kind == "number" || kind == "integer" { "(a number)" } else { "" }
    var label = __tin_mcpc_shown(s.field("title").asStr().or(kv.0))
    if s.has("description") { label += " (" + __tin_mcpc_shown(s.field("description").asStr().or("")) + ")" }
    var bits = [label]
    if hint.len > 0 { bits.push(hint) }
    if !required.contains(kv.0) { bits.push("[optional]") }
    var note = ""
    var tries = 0
    while true {
      let line = __host_input(head + note + "  " + join(bits, " ") + ": ")
      head = ""
      if line.len == 0 && __host_input_ended() { return Obj([("action", Str("cancel"))]) }
      let t = line.trim()
      if t.len == 0 {
        if required.contains(kv.0) { return decline }
        break
      }
      var v = Null
      var ok = false
      if kind == "boolean" {
        let l = t.lower()
        if l == "y" || l == "yes" { v = Bool(true); ok = true } else if l == "n" || l == "no" { v = Bool(false); ok = true }
      } else if kind == "number" || kind == "integer" {
        match parseFloat(t) {
          Some(x) => if kind == "number" || x == floor(x) { v = Num(x); ok = true }
          None => {}
        }
      } else {
        v = Str(t)
        ok = true
      }
      if ok && choices.len > 0 {
        var found = false
        for c in choices { if c.stringify() == v.stringify() { found = true } }
        ok = found
      }
      if ok {
        content.push((kv.0, v))
        break
      }
      tries += 1
      if tries > 2 { return decline }
      note = "  (" + (if kind == "boolean" { "y or n" } else if choices.len > 0 { "one of the choices" } else if kind == "integer" { "a whole number" } else if kind == "number" { "a number" } else { "text" }) + ", please)\\n"
    }
  }
  Obj([("action", Str("accept")), ("content", Obj(content))])
}

/// a legacy server's request to the client
fn __tin_mcpc_answer(k: int, msg: Json): Json {
  let method = msg.field("method").asStr().or("")
  let id = msg.field("id")
  if method == "elicitation/create" { return Obj([("jsonrpc", Str("2.0")), ("id", id), ("result", __tin_mcpc_elicit(k, msg.field("params")))]) }
  if method == "roots/list" { return Obj([("jsonrpc", Str("2.0")), ("id", id), ("result", Obj([("roots", Arr([]))]))]) }
  if method == "ping" { return Obj([("jsonrpc", Str("2.0")), ("id", id), ("result", Obj([]))]) }
  let why = if method == "sampling/createMessage" { "tin does not offer sampling (it was not declared): the server must not ask for it" } else { "method not found: {method}" }
  Obj([("jsonrpc", Str("2.0")), ("id", id), ("error", Obj([("code", Num(-32601.0)), ("message", Str(why))]))])
}

/// a notification from the server: progress and log lines (warnings and worse go to stderr without --trace)
fn __tin_mcpc_heard(k: int, msg: Json) {
  let p = msg.field("params")
  let who = "[mcp " + __tin_mcpc_label(k).replace("the MCP server ", "").replace("\\"", "") + "]"
  let method = msg.field("method").asStr().or("")
  if method == "notifications/progress" {
    var line = who + " progress " + p.field("progress").stringify()
    if p.has("total") { line += "/" + p.field("total").stringify() }
    if p.has("message") { line += ": " + p.field("message").asStr().or("") }
    __tin_mcpc_traced(line)
  } else if method == "notifications/message" {
    let level = p.field("level").asStr().or("info")
    let data = match p.field("data") {
      Str(s) => s
      _ => p.field("data").stringify()
    }
    let line = who + " " + level + (if p.has("logger") { " " + p.field("logger").asStr().or("") } else { "" }) + ": " + data
    if __tin_mcpc_tracing() { __tin_mcpc_traced(line) } else if level == "warning" || level == "error" || level == "critical" || level == "alert" || level == "emergency" { eprint(line) }
  }
}

/// one request and its answer. Err code -1: the server is gone or unreachable (no fallback helps)
fn __tin_mcpc_rpc(k: int, method: string, params: Json): Result<Json, TinMcpErr__> {
  let b = 12 * k
  let id = parseInt(__raw_mcpc_get(b + 3)).or(1)
  __raw_mcpc_set(b + 3, str(id + 1))
  let body = Obj([("jsonrpc", Str("2.0")), ("id", Num(float(id))), ("method", Str(method)), ("params", params)])
  if __raw_mcpc_get(b + 6).len > 0 { __tin_mcpc_post(k, body, method, id) } else { __tin_mcpc_exchange(k, body, method, id) }
}
fn __tin_mcpc_notify(k: int, method: string, params: Json) {
  let body = Obj([("jsonrpc", Str("2.0")), ("method", Str(method)), ("params", params)])
  if __raw_mcpc_get(12 * k + 6).len > 0 { __tin_mcpc_post_note(k, body, method) } else { __tin_mcpc_note(k, body) }
}

fn __tin_mcpc_outcome(msg: Json): Result<Json, TinMcpErr__> {
  if msg.has("error") {
    let e = msg.field("error")
    return Err(TinMcpErr__ { code: int(e.field("code").asNum().or(0.0)), message: e.field("message").asStr().or("error"), data: e.field("data") })
  }
  Ok(msg.field("result"))
}
`

/** stdio servers: a process per import */
export const MCP_CLIENT_STDIO = `
/// stdio: the process's next lines until the answer, answering its questions and hearing its notifications on the way
fn __tin_mcpc_exchange(k: int, body: Json, method: string, id: int): Result<Json, TinMcpErr__> {
  let p = ExecProcess { cmd: __raw_mcpc_get(12 * k + 8), __h: parseInt(__raw_mcpc_get(12 * k + 4)).or(0) }
  match p.write(body.stringify() + "\\n") {
    Ok(_) => {}
    Err(e) => return Err(TinMcpErr__ { code: -1, message: __tin_mcpc_label(k) + " cannot be written to ({e})", data: Null })
  }
  while true {
    let line = match p.readLine() {
      Some(l) => l
      None => return Err(TinMcpErr__ { code: -1, message: __tin_mcpc_label(k) + " exited before it answered " + method, data: Null })
    }
    // servers sometimes log to stdout: what is not JSON-RPC is skipped
    let msg = match parseJson(line) {
      Ok(m) => m
      Err(_) => continue
    }
    if !__tin_mcpc_obj(msg) { continue }
    if msg.has("method") {
      if msg.field("id").isNull() { __tin_mcpc_heard(k, msg) } else {
        match p.write(__tin_mcpc_answer(k, msg).stringify() + "\\n") {
          _ => {}
        }
      }
      continue
    }
    if msg.field("id").asNum().or(-1.0) != float(id) { continue }
    return __tin_mcpc_outcome(msg)
  }
  Err(TinMcpErr__ { code: -1, message: "", data: Null })
}

/// start the server's process, in the folder of the program's source (as tin run does)
fn __tin_mcpc_start(k: int, spec: string, dir: string): Result<bool, string> {
  let words = __tin_mcpc_words(spec)?
  if words.len == 0 { return Err("import mcp needs a command, e.g.  import mcp \\"npx -y @modelcontextprotocol/server-everything\\"") }
  let p = match command(words[0], words.slice(1, words.len)).cwd(dir).start() {
    Ok(x) => x
    Err(e) => return Err("the MCP server \\"{spec}\\" could not start ({e})")
  }
  __raw_mcpc_set(12 * k + 4, str(p.__h))
  Ok(true)
}
fn __tin_mcpc_note(k: int, body: Json) {
  let p = ExecProcess { cmd: __raw_mcpc_get(12 * k + 8), __h: parseInt(__raw_mcpc_get(12 * k + 4)).or(0) }
  match p.write(body.stringify() + "\\n") {
    _ => {}
  }
}
`

/** Streamable HTTP servers */
export const MCP_CLIENT_HTTP = `
/// a header value as the modern era sends one: base64-wrapped unless it is plain printable ASCII
fn __tin_mcpc_header(v: string): string {
  var plain = v == v.trim()
  for i in 0..v.len { if v.byteAt(i) < 32 || v.byteAt(i) > 126 { plain = false } }
  if plain { v } else { "=?base64?" + v.bytes().base64() + "?=" }
}

fn __tin_mcpc_send(k: int, body: Json, method: string, name: string): Result<HttpResponse, string> {
  let b = 12 * k
  var hs: (string, string)[] = [("content-type", "application/json"), ("accept", "application/json, text/event-stream")]
  let auth = __raw_mcpc_get(b + 7)
  if auth.len > 0 { hs.push(("authorization", auth)) }
  let modern = __raw_mcpc_get(b + 1) == "m"
  let session = __raw_mcpc_get(b + 5)
  if !modern && session.len > 0 { hs.push(("mcp-session-id", session)) }
  if modern || method != "initialize" { hs.push(("mcp-protocol-version", __raw_mcpc_get(b + 2))) }
  if modern && !body.field("id").isNull() && body.has("method") {
    hs.push(("mcp-method", __tin_mcpc_header(method)))
    if name.len > 0 { hs.push(("mcp-name", __tin_mcpc_header(name))) }
  }
  let url = __raw_mcpc_get(b + 6)
  let r = match http("POST", url, hs, body.stringify().bytes()) {
    Ok(x) => x
    Err(e) => return Err("the MCP server {url} could not be reached ({e})")
  }
  if !modern {
    match r.headers.get("mcp-session-id") {
      Some(s) => __raw_mcpc_set(b + 5, s)
      None => {}
    }
  }
  Ok(r)
}

/// one POST and its answer: JSON, or an event stream with the request's notifications (and a legacy server's
/// questions, answered with a POST each) before it
fn __tin_mcpc_post(k: int, body: Json, method: string, id: int): Result<Json, TinMcpErr__> {
  let url = __raw_mcpc_get(12 * k + 6)
  let name = if method == "tools/call" || method == "prompts/get" { body.field("params").field("name").asStr().or("") } else if method == "resources/read" { body.field("params").field("uri").asStr().or("") } else { "" }
  let r = match __tin_mcpc_send(k, body, method, name) {
    Ok(x) => x
    Err(e) => return Err(TinMcpErr__ { code: -1, message: e, data: Null })
  }
  if r.status < 200 || r.status > 299 {
    let text = r.text().or("")
    match parseJson(text) {
      Ok(j) => if j.field("error").has("code") { return __tin_mcpc_outcome(j) }
      Err(_) => {}
    }
    // the discover probe: anything but a modern error (an old server's 400, 404, 405) means legacy
    if method == "server/discover" { return Err(TinMcpErr__ { code: 0, message: "HTTP {r.status}", data: Null }) }
    let short = if text.len > 300 { text.slice(0, 300) } else { text }
    return Err(TinMcpErr__ { code: -1, message: "the MCP server {url} answered HTTP {r.status}" + (if r.status == 401 { " (this tool needs a key: add #bearer=ENV_NAME to the URL; tin has no OAuth sign-in)" } else { "" }) + (if short.len > 0 { ": " + short } else { "" }), data: Null })
  }
  if r.status == 202 {
    r.close()
    return Ok(Null)
  }
  if !r.headers.get("content-type").or("").contains("text/event-stream") {
    let text = match r.text() {
      Ok(t) => t
      Err(e) => return Err(TinMcpErr__ { code: -1, message: "the MCP server {url}: {e}", data: Null })
    }
    return match parseJson(text) {
      Ok(j) => __tin_mcpc_outcome(j)
      Err(_) => Err(TinMcpErr__ { code: -1, message: "the MCP server {url} sent no answer to {method}", data: Null })
    }
  }
  var buf = ""
  while true {
    let chunk = match r.read() {
      Ok(Some(c)) => c.textLossy()
      Ok(None) => break
      Err(e) => return Err(TinMcpErr__ { code: -1, message: "the MCP server {url}: {e}", data: Null })
    }
    buf += chunk.replace("\\r\\n", "\\n")
    var at = buf.indexOf("\\n\\n")
    while at >= 0 {
      let block = buf.slice(0, at)
      buf = buf.slice(at + 2, buf.len)
      at = buf.indexOf("\\n\\n")
      var data: string[] = []
      for l in block.split("\\n") { if l.startsWith("data:") { data.push(l.slice(5, l.len).trim()) } }
      if data.len == 0 { continue }
      let m = match parseJson(join(data, "\\n")) {
        Ok(x) => x
        Err(_) => continue
      }
      if m.has("method") {
        if m.field("id").isNull() { __tin_mcpc_heard(k, m) } else {
          match __tin_mcpc_send(k, __tin_mcpc_answer(k, m), "", "") {
            Ok(x) => x.close()
            Err(_) => {}
          }
        }
        continue
      }
      if m.field("id").asNum().or(-1.0) == float(id) {
        r.close()
        return __tin_mcpc_outcome(m)
      }
    }
  }
  Err(TinMcpErr__ { code: -1, message: "the MCP server {url} sent no answer to {method}", data: Null })
}
fn __tin_mcpc_post_note(k: int, body: Json, method: string) {
  match __tin_mcpc_send(k, body, method, "") {
    Ok(r) => r.close()
    Err(_) => {}
  }
}
`

/** In place of a transport no import uses. */
export const MCP_CLIENT_NO_STDIO = `
fn __tin_mcpc_start(k: int, spec: string, dir: string): Result<bool, string> => Err("internal: no stdio transport was compiled in")
fn __tin_mcpc_exchange(k: int, body: Json, method: string, id: int): Result<Json, TinMcpErr__> => Err(TinMcpErr__ { code: -1, message: "internal: no stdio transport was compiled in", data: Null })
fn __tin_mcpc_note(k: int, body: Json) {}
`
export const MCP_CLIENT_NO_HTTP = `
fn __tin_mcpc_post(k: int, body: Json, method: string, id: int): Result<Json, TinMcpErr__> => Err(TinMcpErr__ { code: -1, message: "internal: no HTTP transport was compiled in", data: Null })
fn __tin_mcpc_post_note(k: int, body: Json, method: string) {}
`

/** The client for these commands and URLs: the core, and the transports they use. */
export function mcpClient(specs: string[]): string {
  const http = specs.some((s) => /^https?:\/\//.test(s))
  const stdio = specs.some((s) => !/^https?:\/\//.test(s))
  return MCP_CLIENT_CORE + (stdio ? MCP_CLIENT_STDIO : MCP_CLIENT_NO_STDIO) + (http ? MCP_CLIENT_HTTP : MCP_CLIENT_NO_HTTP)
}

