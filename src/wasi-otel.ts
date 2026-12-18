// Telemetry without JavaScript (WASI, native): the tracer and the OTLP exporter written in Tin, compiled into
// the module like the agent runtime (src/wasi-agents.ts). The shim (wasi-shim/src/otel.rs) answers the
// span_start / span_attr / span_end host imports by calling `__tin_otel(op, state, a, b)` and keeps the state
// (JSON text) between calls; the first call configures it from the OTEL_* variables, and "-" means off (the
// shim then returns at once: no parse, no allocation).
//
// Decisions (differences from the JS host, src/otel.ts, said in /ref/telemetry):
// - One span stack per program: spans nest by call order. Tasks that interleave on WASI share it.
// - A finished root span (the stack is empty again) exports its trace at once: one POST per trace, or one
//   console line per span on stderr. There is no timer to batch on, and no exit hook is needed.
// - OTLP/HTTP JSON only (http/json): protobuf would mean a second encoder in Tin for little gain.
//   OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf is accepted and sent as JSON, said once on stderr.
// - The OTLP exporter needs http(): it is compiled in only when the program reaches the network anyway
//   (real model providers, fetch/http); otherwise only the console exporter exists (a --target wasi build of
//   a mock-only program needs no wasi:http).
// - Parent context: the TRACEPARENT variable (as otel-cli and CI systems set it) continues a caller's trace.
// - An attribute key starting with '#' is an integer, '!' a boolean (the host import carries strings).
// - Secret values of the usual key variables and of the OTLP headers are redacted, as src/otel.ts Redactor.
// - Content capture is not on these hosts yet: no prompt or reply text is recorded.

const SECRETS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'AWS_BEARER_TOKEN_BEDROCK', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'MISTRAL_API_KEY', 'LLAMA_API_KEY', 'LITELLM_API_KEY', 'WRITER_API_KEY', 'OLLAMA_API_KEY', 'LLAMACPP_API_KEY', 'AI_GATEWAY_API_KEY']

/** The Tin source of __tin_otel; `http`: include the OTLP exporter (the program reaches the network anyway). */
export function otelSource(http: boolean, service = 'unknown_service:tin'): string {
  return `
// ── telemetry (src/wasi-otel.ts) ──────────────────────────────────────────
fn __otel_on(name: string): bool {
  let v = env(name).trim().lower()
  v == "1" || v == "true" || v == "yes" || v == "on"
}
fn __otel_kv(s: string): (string, string)[] {
  var out: (string, string)[] = []
  for part in s.split(",") {
    let i = part.indexOf("=")
    if i > 0 { out.push((__otel_unpct(part.slice(0, i).trim()), __otel_unpct(part.slice(i + 1, part.len).trim()))) }
  }
  out
}
fn __otel_hexv(c: int): int => if c >= 48 && c <= 57 { c - 48 } else if c >= 97 && c <= 102 { c - 87 } else if c >= 65 && c <= 70 { c - 55 } else { -1 }
/// percent-decoding (the OTEL_* k=v lists are URL-encoded); a bad escape stays as written
fn __otel_unpct(s: string): string {
  if !s.contains("%") { return s }
  var xs: int[] = []
  var i = 0
  while i < s.len {
    let c = s.byteAt(i)
    if c == 37 && i + 2 < s.len + 0 && i + 2 <= s.len - 1 && __otel_hexv(s.byteAt(i + 1)) >= 0 && __otel_hexv(s.byteAt(i + 2)) >= 0 {
      xs.push(__otel_hexv(s.byteAt(i + 1)) * 16 + __otel_hexv(s.byteAt(i + 2)))
      i += 3
    } else {
      xs.push(c)
      i += 1
    }
  }
  bytesOf(xs).text().or(s)
}
/// [trace id, parent span id, "1" if sampled], or [] when the header is not a valid traceparent (src/otel.ts TP)
fn __otel_traceparent(h: string): string[] {
  let parts = h.trim().lower().split("-")
  if parts.len < 4 || parts[0].len != 2 || parts[1].len != 32 || parts[2].len != 16 || parts[3].len != 2 { return [] }
  if parts[0] == "ff" || (parts[0] == "00" && parts.len > 4) { return [] }
  for i in 0..4 { for k in 0..parts[i].len { if __otel_hexv(parts[i].byteAt(k)) < 0 { return [] } } }
  if parts[1].replace("0", "").len == 0 || parts[2].replace("0", "").len == 0 { return [] }
  [parts[1], parts[2], if __otel_hexv(parts[3].byteAt(1)) % 2 == 1 { "1" } else { "0" }]
}
fn __otel_hex(n: int): string {
  var xs: int[] = []
  for i in 0..n { xs.push(int(random() * 256.0) % 256) }
  let h = bytesOf(xs).hex()
  if h.replace("0", "").len == 0 { __otel_hex(n) } else { h }
}
fn __otel_now(): string => (unixMillis() * 1000.0).fixed(0) + "000"
/// milliseconds between two of __otel_now's nanosecond strings (console lines)
fn __otel_ms(b: string, e: string): string {
  let x = parseFloat(b.slice(0, max(0, b.len - 3))).or(0.0)
  let y = parseFloat(e.slice(0, max(0, e.len - 3))).or(0.0)
  ((y - x) / 1000.0).fixed(1) + "ms"
}
fn __otel_str(k: string, v: string): Json => Obj([("key", Str(k)), ("value", Obj([("stringValue", Str(v))]))])

/// configuration from OTEL_*: "-" when telemetry is off
fn __otel_init(): Json {
  if __otel_on("OTEL_SDK_DISABLED") { return Null }
  let names = env("OTEL_TRACES_EXPORTER").lower()
  let traceUrl = env("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT").trim()
  let base = env("OTEL_EXPORTER_OTLP_ENDPOINT").trim()
  let otlp = names.contains("otlp") || (names.trim().len == 0 && (traceUrl.len > 0 || base.len > 0))
  let console = names.contains("console")
  if !otlp && !console { return Null }
  ${http ? '' : 'if otlp && !console { eprint("tin: telemetry: this build has no network access, so OTLP export is off (OTEL_TRACES_EXPORTER=console prints spans)"); return Null }'}
  var b = base
  while b.endsWith("/") { b = b.slice(0, b.len - 1) }
  let url = if traceUrl.len > 0 { traceUrl } else if b.len > 0 { b + "/v1/traces" } else { "http://localhost:4318/v1/traces" }
  var headers: Json[] = []
  var secrets: Json[] = []
  for kv in __otel_kv(env("OTEL_EXPORTER_OTLP_HEADERS")) { headers.push(Arr([Str(kv.0), Str(kv.1)])); secrets.push(Str(kv.1)) }
  for kv in __otel_kv(env("OTEL_EXPORTER_OTLP_TRACES_HEADERS")) { headers.push(Arr([Str(kv.0), Str(kv.1)])); secrets.push(Str(kv.1)) }
  for n in [${SECRETS.map((s) => JSON.stringify(s)).join(', ')}] {
    let v = env(n)
    if v.len >= 6 { secrets.push(Str(v)) }
  }
  let proto = env("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL") + env("OTEL_EXPORTER_OTLP_PROTOCOL")
  if otlp && proto.contains("protobuf") { eprint("tin: telemetry: this build exports OTLP as JSON (http/json); protobuf is the JavaScript host's") }
  var service = env("OTEL_SERVICE_NAME")
  var res: Json[] = []
  for kv in __otel_kv(env("OTEL_RESOURCE_ATTRIBUTES")) {
    if kv.0 == "service.name" { if service.len == 0 { service = kv.1 } } else { res.push(__otel_str(kv.0, kv.1)) }
  }
  if service.len == 0 { service = "${service}" }
  res.push(__otel_str("service.name", service))
  res.push(__otel_str("telemetry.sdk.name", "tin"))
  res.push(__otel_str("telemetry.sdk.language", "tin"))
  // sampling: always_on / always_off / traceidratio (by random draw per trace) and parentbased_*
  let sampler = env("OTEL_TRACES_SAMPLER").trim().lower()
  let ratio = if sampler.contains("always_off") { 0.0 } else if sampler.contains("traceidratio") { parseFloat(env("OTEL_TRACES_SAMPLER_ARG").trim()).or(1.0) } else { 1.0 }
  // TRACEPARENT continues a caller's trace
  var pt = ""
  var ps = ""
  var psampled = true
  let tp = env("TRACEPARENT").trim().lower().split("-")
  if tp.len >= 4 && tp[1].len == 32 && tp[2].len == 16 && tp[1].replace("0", "").len > 0 {
    pt = tp[1]
    ps = tp[2]
    psampled = tp[3] == "01"
  }
  Obj([
    ("url", Str(url)), ("otlp", Bool(otlp)), ("console", Bool(console)), ("headers", Arr(headers)), ("secrets", Arr(secrets)),
    ("res", Arr(res)), ("ratio", Num(ratio)), ("pt", Str(pt)), ("ps", Str(ps)), ("psampled", Bool(psampled)), ("parentbased", Bool(!sampler.contains("traceidratio") || sampler.contains("parentbased"))),
    ("stack", Arr([])), ("nd", Num(0.0)), ("drop", Num(0.0)),
  ])
}

fn __otel_redact(c: Json, s: string): string {
  var out = s
  for x in c.field("secrets").items() {
    let v = x.asStr().or("")
    if v.len >= 6 && out.contains(v) { out = out.replace(v, "[redacted]") }
  }
  out
}

/// One OTLP/JSON span from the stack's form
fn __otel_span(c: Json, sp: Json): Json {
  var attrs: Json[] = []
  for a in sp.field("a").items() {
    let k = a.item(0).asStr().or("")
    let v = __otel_redact(c, a.item(1).asStr().or(""))
    if k.startsWith("#") { attrs.push(Obj([("key", Str(k.slice(1, k.len))), ("value", Obj([("intValue", Str(v))]))])) }
    else if k.startsWith("!") { attrs.push(Obj([("key", Str(k.slice(1, k.len))), ("value", Obj([("boolValue", Bool(v == "true"))]))])) }
    else if k.endsWith("finish_reasons") { attrs.push(Obj([("key", Str(k)), ("value", Obj([("arrayValue", Obj([("values", Arr([Obj([("stringValue", Str(v))])]))]))]))])) }
    else { attrs.push(__otel_str(k, v)) }
  }
  let code = sp.field("x").asNum().or(0.0)
  var fields = [("traceId", sp.field("t")), ("spanId", sp.field("s"))]
  if sp.field("p").asStr().or("").len > 0 { fields.push(("parentSpanId", sp.field("p"))) }
  fields.push(("name", sp.field("n")))
  fields.push(("kind", sp.field("k")))
  fields.push(("startTimeUnixNano", sp.field("b")))
  fields.push(("endTimeUnixNano", sp.field("e")))
  fields.push(("attributes", Arr(attrs)))
  var evs: Json[] = []
  for e in sp.field("v").items() {
    let parts = __otel_redact(c, e.item(0).asStr().or("")).split("\\t")
    var ea: Json[] = []
    for i in 1..parts.len {
      let j = parts[i].indexOf("=")
      if j > 0 { ea.push(__otel_str(parts[i].slice(0, j), parts[i].slice(j + 1, parts[i].len))) }
    }
    evs.push(Obj([("timeUnixNano", e.item(1)), ("name", Str(parts[0])), ("attributes", Arr(ea))]))
  }
  if evs.len > 0 { fields.push(("events", Arr(evs))) }
  fields.push(("status", if code > 0.0 { Obj([("code", Num(code))]) } else { Obj([]) }))
  Obj(fields)
}

// finished spans wait in the state as text after the head, one stringified span per line (stringify never writes a
// raw newline), so a call parses only the head (config + open spans), never what already finished
fn __otel_export(c: Json, tail: string) {
  var done: Json[] = []
  for l in tail.split("\\n") { if l.len > 0 { done.push(parseJson(l).or(Null)) } }
  if done.len == 0 { return }
  if c.field("console").asBool().or(false) {
    for sp in done {
      let p = sp.field("p").asStr().or("")
      var line = "[otel] {sp.field("t").asStr().or("").slice(0, 8)} {sp.field("s").asStr().or("")}" + (if p.len > 0 { " ← " + p } else { "" }) + " " + sp.field("n").asStr().or("")
      line = line + " " + __otel_ms(sp.field("b").asStr().or(""), sp.field("e").asStr().or(""))
      // as src/otel.ts ConsoleExporter: ERROR and the status message (none is recorded here: "")
      if sp.field("x").asNum().or(0.0) == 2.0 { line = line + " ERROR \\"\\"" }
      for a in sp.field("a").items() {
        let k = a.item(0).asStr().or("")
        let v = __otel_redact(c, a.item(1).asStr().or(""))
        line = line + " " + (if k.startsWith("#") || k.startsWith("!") { k.slice(1, k.len) + "=" + v } else { k + "=" + Str(v).stringify() })
      }
      eprint(line)
    }
  }
  ${http
    ? `if c.field("otlp").asBool().or(false) {
    var spans: Json[] = []
    for sp in done { spans.push(__otel_span(c, sp)) }
    let body = Obj([("resourceSpans", Arr([Obj([("resource", Obj([("attributes", c.field("res"))])), ("scopeSpans", Arr([Obj([("scope", Obj([("name", Str("tin")), ("version", Str("0.1.0"))])), ("spans", Arr(spans))])]))])]))]).stringify()
    var hs = [("content-type", "application/json")]
    for h in c.field("headers").items() { hs.push((h.item(0).asStr().or(""), h.item(1).asStr().or(""))) }
    let url = c.field("url").asStr().or("")
    match http("POST", url, hs, body.bytes()) {
      Ok(r) => {
        if r.status >= 300 { eprint("tin: telemetry: OTLP export to {url} failed: HTTP {r.status}") }
        r.close()
      }
      Err(e) => eprint("tin: telemetry: OTLP export to {url} failed: {e}"),
    }
  }`
    : ''}
}

/// The span_* host imports, answered here (wasi-shim/src/otel.rs). op 0 start (a = name), 1 attribute (a, b), 2 end.
fn __tin_otel(op: int, state: string, a: string, b: string): string {
  let cut = state.indexOf("\\n")
  var tail = if cut < 0 { "" } else { state.slice(cut, state.len) }
  var c = if state.len == 0 { __otel_init() } else { parseJson(if cut < 0 { state } else { state.slice(0, cut) }).or(Null) }
  match c { Null => return "-", _ => {} }
  var stack = c.field("stack").items()
  if op == 0 {
    var t = ""
    var p = ""
    var sampled = true
    if stack.len > 0 {
      let top = stack[stack.len - 1]
      t = top.field("t").asStr().or("")
      p = top.field("s").asStr().or("")
      sampled = top.field("r").asBool().or(true)
    } else if c.field("pt").asStr().or("").len > 0 {
      t = c.field("pt").asStr().or("")
      p = c.field("ps").asStr().or("")
      sampled = if c.field("parentbased").asBool().or(true) { c.field("psampled").asBool().or(true) } else { random() < c.field("ratio").asNum().or(1.0) }
    } else {
      t = __otel_hex(16)
      sampled = random() < c.field("ratio").asNum().or(1.0)
    }
    stack.push(Obj([("t", Str(t)), ("s", Str(__otel_hex(8))), ("p", Str(p)), ("n", Str(a)), ("k", Num(1.0)), ("b", Str(__otel_now())), ("a", Arr([])), ("x", Num(0.0)), ("r", Bool(sampled))]))
    return c.with("stack", Arr(stack)).stringify() + tail
  }
  if stack.len == 0 { return state }
  var top = stack[stack.len - 1]
  if op == 1 {
    if a == "span.kind" {
      top = top.with("k", Num(if b == "server" { 2.0 } else if b == "client" { 3.0 } else { 1.0 }))
    } else if a == "@parent" {
      // a request's traceparent header (src/otel.ts parseTraceparent): the span continues the caller's trace
      let tp = __otel_traceparent(b)
      if tp.len == 3 {
        top = top.with("t", Str(tp[0])).with("p", Str(tp[1]))
        top = top.with("r", Bool(if c.field("parentbased").asBool().or(true) { tp[2] == "1" } else { random() < c.field("ratio").asNum().or(1.0) }))
      }
    } else if a == "@sample" {
      // a server's telemetry.sample: the share of new traces kept (a caller's sampled flag wins)
      if top.field("p").asStr().or("").len == 0 { top = top.with("r", Bool(random() < parseFloat(b).or(1.0))) }
    } else if a == "@route" {
      // the route a request matched: the span is named for it (src/serve.ts routeRequest)
      top = top.with("n", Str(top.field("n").asStr().or("") + " " + b))
      var attrs = top.field("a").items()
      attrs.push(Arr([Str("http.route"), Str(b)]))
      top = top.with("a", Arr(attrs))
    } else if a == "@event" || a == "@events" {
      // "name\\tk=v…[\\t@t=<unix ms>]", one per line: events on the span (the robot run loop, src/robot-prelude.ts)
      var evs = top.field("v").items()
      for l in b.split("\\n") {
        if l.len == 0 { continue }
        let at = l.indexOf("\\t@t=")
        if at < 0 { evs.push(Arr([Str(l), Str(__otel_now())])) } else {
          let ms = parseFloat(l.slice(at + 4, l.len)).or(0.0)
          evs.push(Arr([Str(l.slice(0, at)), Str((ms * 1000.0).fixed(0) + "000")]))
        }
      }
      top = top.with("v", Arr(evs))
    } else if a == "@attrs" {
      // several "key\\tvalue" lines in one call (the robot run loop)
      var attrs = top.field("a").items()
      for l in b.split("\\n") {
        let i = l.indexOf("\\t")
        if i > 0 {
          attrs.push(Arr([Str(l.slice(0, i)), Str(l.slice(i + 1, l.len))]))
          if l.slice(0, i) == "error.type" { top = top.with("x", Num(2.0)) }
        }
      }
      top = top.with("a", Arr(attrs))
    } else {
      var attrs = top.field("a").items()
      attrs.push(Arr([Str(a), Str(b)]))
      top = top.with("a", Arr(attrs))
      if a == "error.type" { top = top.with("x", Num(2.0)) }
    }
    stack[stack.len - 1] = top
    return c.with("stack", Arr(stack)).stringify() + tail
  }
  // op 2: end the innermost span; a finished root exports its trace
  stack = stack.slice(0, stack.len - 1)
  var nd = c.field("nd").asNum().or(0.0)
  if top.field("r").asBool().or(true) {
    tail = tail + "\\n" + top.with("e", Str(__otel_now())).stringify()
    nd += 1.0
  }
  c = c.with("stack", Arr(stack))
  // the state travels whole through every call, so finished spans leave early: at 64 or 8 KB of them, whichever first
  if stack.len == 0 || nd >= 64.0 || tail.len > 8192 {
    __otel_export(c, tail)
    tail = ""
    nd = 0.0
  }
  c.with("nd", Num(nd)).stringify() + tail
}
`
}
