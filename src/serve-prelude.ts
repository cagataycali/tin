// The standard library of a program that declares a `server` (added only then, so a program
// without one may still name its own types Request or Response). Browser-safe: just Tin source.

export const SERVE_PRELUDE = `
/// An HTTP request, as a server handler receives it. Everything in it came from the client:
/// the compiler treats every field as untrusted input (it may not reach outside code unapproved).
type Request = {
  /// GET, POST, PUT, PATCH or DELETE
  method: string,
  /// the path, without the query string: /hello/ada
  path: string,
  /// the :name parts of the route's path
  params: Map<string, string>,
  /// ?key=value pairs (the last one wins when a key repeats)
  query: Map<string, string>,
  /// header names in lowercase
  headers: Map<string, string>,
  /// the body as text ("" when there is none; bytes that are not UTF-8 as U+FFFD)
  body: string,
  /// the body exactly as it came: an image, a protobuf, an upload
  bodyBytes: Bytes,
}

/// An HTTP response. Return one from a handler to choose the status or headers;
/// a handler that returns a string answers 200 text/plain, any other value answers JSON.
type Response = {
  status: int,
  headers: Map<string, string>,
  /// sent as its bytes (respondBytes puts bytes that are not UTF-8 here)
  body: string,
}

/// (the compiler's own: every Response's headers pass through here, so request taint sees them as a sink)
fn __responseHeaders(h: Map<string, string>): Map<string, string> => h
fn __headerValue(s: string): string => s

/// A response with this status and a text body.
fn respond(status: int, body: string): Response => Response { status: status, headers: newMap(), body: body }

/// A file under dir, for a route that takes the rest of the path: get "/assets/*file" (req) => staticFile("public",
/// req.params.getOr("file", "")). The path is refused (404) when it is absolute, has an empty, . or .. part, a part
/// starting with . (.env, .git), a backslash or NUL; a missing file or a directory is 404 too. The content type
/// comes from the extension. A symbolic link anywhere on the path under dir is 404 too, so a link can't lead outside
/// dir. Needs fs.read.
fn staticFile(dir: string, path: string): Response => match __staticPath(path) {
  Some(p) => if __staticLinked(dir, p) { respond(404, "not found\\n") } else {
    match readBytes(dir + "/" + p) {
      Ok(b) => respondBytes(200, __mimeType(p), b)
      Err(_) => respond(404, "not found\\n")
    }
  }
  None => respond(404, "not found\\n")
}

/// (true when a part of p under dir is a symbolic link or is missing: staticFile does not follow links)
fn __staticLinked(dir: string, p: string): bool {
  var at = dir
  for part in p.split("/") {
    at = at + "/" + part
    match stat(at) {
      Ok(s) => { if s.isLink { return true } }
      Err(_) => { return true }
    }
  }
  false
}

/// (the compiler's own: a request's path, kept inside a directory; the request taint check counts it as clean for files)
fn __staticPath(p: string): Option<string> {
  if p.len == 0 || p.contains("\\\\") || p.contains("\\u{0}") { return None }
  for part in p.split("/") {
    if part.len == 0 || part.startsWith(".") { return None }
  }
  Some(p)
}

fn __mimeType(p: string): string {
  let dot = p.lastIndexOf(".")
  let ext = if dot >= 0 { p.slice(dot + 1, p.len).lower() } else { "" }
  match ext {
    "html" => "text/html; charset=utf-8"
    "htm" => "text/html; charset=utf-8"
    "css" => "text/css; charset=utf-8"
    "js" => "text/javascript; charset=utf-8"
    "mjs" => "text/javascript; charset=utf-8"
    "json" => "application/json; charset=utf-8"
    "map" => "application/json; charset=utf-8"
    "txt" => "text/plain; charset=utf-8"
    "md" => "text/markdown; charset=utf-8"
    "csv" => "text/csv; charset=utf-8"
    "xml" => "application/xml; charset=utf-8"
    "svg" => "image/svg+xml"
    "png" => "image/png"
    "jpg" => "image/jpeg"
    "jpeg" => "image/jpeg"
    "gif" => "image/gif"
    "webp" => "image/webp"
    "avif" => "image/avif"
    "ico" => "image/x-icon"
    "wasm" => "application/wasm"
    "pdf" => "application/pdf"
    "woff" => "font/woff"
    "woff2" => "font/woff2"
    "mp3" => "audio/mpeg"
    "wav" => "audio/wav"
    "mp4" => "video/mp4"
    "webm" => "video/webm"
    _ => "application/octet-stream"
  }
}

/// A cookie to send with Response.setCookie, built like command(): cookie("sid", id).path("/").maxAge(1h).httpOnly()
/// .secure().sameSite("Lax"). The name is a token (letters, digits and !#$%&'*+-.^_\`|~), the value has no space, quote,
/// comma, semicolon or backslash (encodeUri it first): anything else panics, so a cookie is never sent half-made.
type Cookie = { name: string, value: string, __attrs: string }

fn __cookieToken(s: string): bool {
  if s.len == 0 { return false }
  for i in 0..s.len {
    let c = s.byteAt(i)
    let ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || "!#$%&'*+-.^_\`|~".contains(str(char(c)))
    if !ok { return false }
  }
  true
}

fn __cookieOctets(s: string): bool {
  for i in 0..s.len {
    let c = s.byteAt(i)
    if c <= 32 || c >= 127 || c == 34 || c == 44 || c == 59 || c == 92 { return false }
  }
  true
}

fn cookie(name: string, value: string): Cookie {
  if !__cookieToken(name) { panic("cookie name '{name}' is not a token (letters, digits and !#$%&'*+-.^_\`|~)") }
  if !__cookieOctets(value) { panic("cookie {name}: its value has a space, quote, comma, semicolon, backslash or non-ASCII byte; encodeUri it first") }
  // through __headerValue: a cookie from outside (a client, a model, a tool parameter, the mesh) is a header it chose
  Cookie { name: __headerValue(name), value: __headerValue(value), __attrs: "" }
}

fn __cookieAttr(c: Cookie, a: string): Cookie {
  var x = c
  x.__attrs = x.__attrs + "; " + a
  x
}

/// Path=p: the paths the browser sends it to
fn Cookie.path(c: Cookie, p: string): Cookie {
  if !__cookieOctets(p) || p.contains(";") { panic("cookie {c.name}: path '{p}' has a space, ; or non-ASCII byte") }
  __cookieAttr(c, "Path=" + __headerValue(p))
}

/// Domain=d
fn Cookie.domain(c: Cookie, d: string): Cookie {
  if !__cookieToken(d) { panic("cookie {c.name}: domain '{d}' is not a host name") }
  __cookieAttr(c, "Domain=" + __headerValue(d))
}

/// Max-Age in whole seconds (0s deletes the cookie)
fn Cookie.maxAge(c: Cookie, age: Duration): Cookie => __cookieAttr(c, "Max-Age={max(0, int(age / 1s))}")

/// HttpOnly: page scripts cannot read it
fn Cookie.httpOnly(c: Cookie): Cookie => __cookieAttr(c, "HttpOnly")

/// Secure: only over https
fn Cookie.secure(c: Cookie): Cookie => __cookieAttr(c, "Secure")

/// SameSite=Strict, Lax or None (None needs .secure(), as browsers require)
fn Cookie.sameSite(c: Cookie, mode: string): Cookie {
  if mode != "Strict" && mode != "Lax" && mode != "None" { panic("cookie {c.name}: sameSite is Strict, Lax or None, not '{mode}'") }
  __cookieAttr(c, "SameSite=" + mode)
}

/// The response with this cookie added (one Set-Cookie header each; set as many as you like)
fn Response.setCookie(r: Response, c: Cookie): Response {
  var x = r
  let line = c.name + "=" + c.value + c.__attrs
  if c.__attrs.contains("SameSite=None") && !c.__attrs.contains("; Secure") { panic("cookie {c.name}: SameSite=None needs .secure()") }
  let before = x.headers.getOr("set-cookie", "")
  x.headers["set-cookie"] = if before == "" { line } else { before + "\\n" + line }
  x
}

/// A :name part of the route's path ("" when the route has none by that name), as WsPeer.param.
fn Request.param(req: Request, name: string): string => req.params.getOr(name, "")

/// The value of the cookie the client sent with this name (the first one when it repeats).
fn Request.cookie(req: Request, name: string): Option<string> {
  for part in req.headers.getOr("cookie", "").split(";") {
    let kv = part.trim()
    let eq = kv.indexOf("=")
    if eq > 0 && kv.slice(0, eq).trim() == name {
      var v = kv.slice(eq + 1, kv.len).trim()
      if v.len >= 2 && v.startsWith("\\"") && v.endsWith("\\"") { v = v.slice(1, v.len - 1) }
      return Some(v)
    }
  }
  None
}

/// A response with this status, content type and these bytes as its body (an image, a protobuf, a file).
fn respondBytes(status: int, contentType: string, body: Bytes): Response {
  var h: Map<string, string> = newMap()
  h["content-type"] = contentType
  Response { status: status, headers: h, body: body.__s }
}

/// One client of a \`ws "/p" { ... }\` route. Everything about it (path, params, query, headers) and every message it
/// sends came from the client: the compiler treats them as untrusted input, like a Request.
type WsPeer = {
  /// unique among the connections of this server process
  id: int,
  path: string,
  /// the :name parts of the route's path
  params: Map<string, string>,
  query: Map<string, string>,
  /// the upgrade request's headers, names in lowercase
  headers: Map<string, string>,
  __h: int,
}

/// A :name part of the route's path ("" when the route has none by that name).
fn WsPeer.param(c: WsPeer, name: string): string => c.params.getOr(name, "")

/// Queue one text message; its length. Err when the client's queue is full (maxBuffered) or it has closed.
fn WsPeer.send(c: WsPeer, text: string): Result<int, string> {
  let why = __host_wsp_send(c.__h, 1, text)
  if why != "" { return Err(why) }
  Ok(text.len)
}

/// Queue one binary message; its length. Err as send.
fn WsPeer.sendBytes(c: WsPeer, data: Bytes): Result<int, string> {
  let why = __host_wsp_send(c.__h, 2, data.__s)
  if why != "" { return Err(why) }
  Ok(data.len)
}

/// Close the connection with a code (1000 normal, 3000-4999 the program's own) and a reason (at most 123 bytes).
fn WsPeer.close(c: WsPeer, code: int, reason: string) {
  // RFC 6455 7.4.1: 1010 is for clients only; 1004-1006 and 1015 never go on the wire
  if !((code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1009) || (code >= 1011 && code <= 1014) || (code >= 3000 && code <= 4999)) { panic("a server may not close a WebSocket with code {code} (1000-1003, 1007-1009, 1011-1014, 3000-4999)") }
  if reason.len > 123 { panic("a WebSocket close reason is at most 123 bytes, not {reason.len}") }
  __host_wsp_close(c.__h, code, reason)
}

/// Get every message later published on topic (wsPublish, c.publish); how many topics c is in now. Err (and nothing
/// changes) for a topic over 256 bytes or a 257th topic: a client choosing topic names cannot grow the server's tables.
fn WsPeer.subscribe(c: WsPeer, topic: string): Result<int, string> {
  let n = __host_wsp_sub(c.__h, topic, 1)
  if n < 0 { return Err(if topic.len > 256 { "a topic is at most 256 bytes, not {topic.len}" } else { "a connection is in at most 256 topics" }) }
  Ok(n)
}

/// Stop getting topic's messages; how many topics c is in now.
fn WsPeer.unsubscribe(c: WsPeer, topic: string): int => __host_wsp_sub(c.__h, topic, 0)

/// Publish to every subscriber of topic except c; how many it was queued for.
fn WsPeer.publish(c: WsPeer, topic: string, m: WsMessage): int => match m {
  WsText(t) => __host_wsp_pub(topic, 1, t, c.__h),
  WsBinary(b) => __host_wsp_pub(topic, 2, b.__s, c.__h),
}

/// Bytes queued to this client and not yet written.
fn WsPeer.buffered(c: WsPeer): int => __host_wsp_buffered(c.__h)

/// Publish to every subscriber of topic, from any handler of the server; how many it was queued for. A client whose
/// queue is full is skipped (onSlow: drop) or closed with 1013 (onSlow: close).
fn wsPublish(topic: string, m: WsMessage): int => match m {
  WsText(t) => __host_wsp_pub(topic, 1, t, 0),
  WsBinary(b) => __host_wsp_pub(topic, 2, b.__s, 0),
}

/// (the compiler's own: a handler of a native server's hub panicked) what tin serve does: the reason on stderr, that
/// connection closed with 1011, its close handler not run
fn __tin_ws_panic(h: int, msg: int) {
  eprint("ws: panic: " + __str(msg))
  __host_wsp_panic(h)
  __host_wsp_close(h, 1011, "server error")
  __host_wsp_done(h)
}

fn __wsStrs(o: Json): Map<string, string> {
  var m: Map<string, string> = newMap()
  match o {
    Obj(kvs) => for kv in kvs { match kv.1 { Str(v) => m[kv.0] = v, _ => {} } }
    _ => {}
  }
  m
}

/// (the compiler's own: the connection __ws<i> runs, from the host's JSON description of its upgrade request)
fn __wsPeer(h: int): WsPeer {
  let j = parseJson(__host_wsp_head(h)).or(Null)
  let path = match j.field("path") { Str(p) => p, _ => "" }
  let id = match j.field("id") { Num(n) => int(n), _ => 0 }
  WsPeer { id: id, path: path, params: __wsStrs(j.field("params")), query: __wsStrs(j.field("query")), headers: __wsStrs(j.field("headers")), __h: h }
}
`
