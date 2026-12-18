// The Tin standard library, written in Tin.
//
// It is compiled together with every program; only the functions a program
// actually reaches end up in its .wasm. Names starting with `__` are compiler
// intrinsics (raw memory access, host calls) that only this file may use.

export const PRELUDE = String.raw`
type Option<T> = | Some(T) | None
type Result<T, E> = | Ok(T) | Err(E)
/// Why an agent call gave no answer: \`A.try(prompt)\` returns it as \`Err\` instead of panicking.
type AgentError = | TurnLimit(int) | OverBudget(int) | Refused(string) | Cut | NoAnswer | Failed(string)

/// What an agent's last model call reported (\`A.lastReply()\`). id, model and stopReason are the provider's own
/// (Anthropic: msg_…, the model that answered, end_turn / stop_sequence / tool_use / pause_turn / …); stop is Tin's
/// (end, tool_use, max_tokens, refusal, pause, context). After a failed call: error and status (HTTP, 0 = none).
type ModelReply = {
  id: string, model: string, stop: string, stopReason: string, stopSequence: string,
  usage: TokenUsage, error: string, status: int,
  /// the citations in the reply's text blocks, as the API sent them (char_location, page_location, ...)
  citations: Json,
  /// message fields beyond content and usage, as sent: context_management (applied edits), diagnostics, input_transformations
  extra: Json,
  /// the provider's usage object as sent (Anthropic: cache_creation by TTL, server_tool_use, service_tier, speed, ...)
  raw: Json,
}

/// Tokens one model call used. input counts cached tokens too; cacheRead and cacheWrite are the cached part;
/// thinking is the part of output spent thinking, when the provider reports it.
type TokenUsage = { input: int, output: int, cacheRead: int, cacheWrite: int, thinking: int }

/// One piece of a question that is more than text: \`A.ask([text("What is this?"), image(png, "image/png")])\`.
/// Each is the Messages API content block it becomes; providers without an equivalent refuse the call.
type MessagePart = { __block: Json }

fn text(s: string): MessagePart => MessagePart { __block: Obj([("type", Str("text")), ("text", Str(s))]) }
/// An image from its bytes; mediaType is image/jpeg, image/png, image/gif or image/webp.
fn image(data: Bytes, mediaType: string): MessagePart => MessagePart { __block: Obj([("type", Str("image")), ("source", Obj([("type", Str("base64")), ("media_type", Str(mediaType)), ("data", Str(data.base64()))]))]) }
fn imageUrl(url: string): MessagePart => MessagePart { __block: Obj([("type", Str("image")), ("source", Obj([("type", Str("url")), ("url", Str(url))]))]) }
/// An image uploaded with the Files API, by its file id.
fn imageFile(fileId: string): MessagePart => MessagePart { __block: Obj([("type", Str("image")), ("source", Obj([("type", Str("file")), ("file_id", Str(fileId))]))]) }
/// A video clip from its bytes (video/mp4): openai:gpt-6.3-astra (uploaded once per conversation), the Cosmos reasoner,
/// vLLM and Gemini take one; providers without video refuse it.
fn video(data: Bytes, mediaType: string): MessagePart => MessagePart { __block: Obj([("type", Str("video")), ("source", Obj([("type", Str("base64")), ("media_type", Str(mediaType)), ("data", Str(data.base64()))]))]) }
/// A video at a URL, for the Cosmos reasoner, vLLM and Gemini; the OpenAI Responses API refuses it (pass the bytes).
fn videoUrl(url: string): MessagePart => MessagePart { __block: Obj([("type", Str("video")), ("source", Obj([("type", Str("url")), ("url", Str(url))]))]) }
/// A video you uploaded to OpenAI's Files API (purpose user_data), by its file id: openai:gpt-6.3-astra.
fn videoFile(fileId: string): MessagePart => MessagePart { __block: Obj([("type", Str("video")), ("source", Obj([("type", Str("file")), ("file_id", Str(fileId))]))]) }
/// Audio from its bytes; mediaType is audio/wav, audio/mpeg, audio/mp4, audio/webm, audio/ogg, audio/flac …, or raw
/// 16-bit mono PCM as "audio/pcm;rate=16000". For models that listen: openai:gpt-6.3-astra, gemini:, vertex:, and audio models on Chat Completions.
fn audio(data: Bytes, mediaType: string): MessagePart => MessagePart { __block: Obj([("type", Str("audio")), ("source", Obj([("type", Str("base64")), ("media_type", Str(mediaType)), ("data", Str(data.base64()))]))]) }
/// A PDF from its bytes.
fn pdf(data: Bytes): MessagePart => MessagePart { __block: Obj([("type", Str("document")), ("source", Obj([("type", Str("base64")), ("media_type", Str("application/pdf")), ("data", Str(data.base64()))]))]) }
fn pdfUrl(url: string): MessagePart => MessagePart { __block: Obj([("type", Str("document")), ("source", Obj([("type", Str("url")), ("url", Str(url))]))]) }
/// A plain-text document (citations point into it by character).
fn document(text: string): MessagePart => MessagePart { __block: Obj([("type", Str("document")), ("source", Obj([("type", Str("text")), ("media_type", Str("text/plain")), ("data", Str(text))]))]) }
/// A document in chunks you chose (citations point at chunks).
fn documentChunks(chunks: string[]): MessagePart => MessagePart { __block: Obj([("type", Str("document")), ("source", Obj([("type", Str("content")), ("content", Arr(map(chunks, (c) => Obj([("type", Str("text")), ("text", Str(c))]))))]))]) }
/// A document uploaded with the Files API, by its file id.
fn documentFile(fileId: string): MessagePart => MessagePart { __block: Obj([("type", Str("document")), ("source", Obj([("type", Str("file")), ("file_id", Str(fileId))]))]) }
/// A search result your own code found: where from, its title, and its text.
fn searchResult(source: string, title: string, texts: string[]): MessagePart => MessagePart { __block: Obj([("type", Str("search_result")), ("source", Str(source)), ("title", Str(title)), ("content", Arr(map(texts, (c) => Obj([("type", Str("text")), ("text", Str(c))]))))]) }
/// A file from the Files API put into the code execution container.
fn containerUpload(fileId: string): MessagePart => MessagePart { __block: Obj([("type", Str("container_upload")), ("file_id", Str(fileId))]) }
/// Mid-conversation tool changes (beta mid-conversation-tool-changes): a tool added or removed from here on, as the API's
/// tool reference or definition object.
fn toolAddition(def: Json): MessagePart => MessagePart { __block: Obj([("type", Str("tool_addition")), ("tool", def)]) }
fn toolRemoval(def: Json): MessagePart => MessagePart { __block: Obj([("type", Str("tool_removal")), ("tool", def)]) }
/// A document's or search result's title, and context the model sees but cannot cite.
fn MessagePart.titled(p: MessagePart, title: string): MessagePart => MessagePart { __block: p.__block.with("title", Str(title)) }
fn MessagePart.context(p: MessagePart, context: string): MessagePart => MessagePart { __block: p.__block.with("context", Str(context)) }
/// Let the model cite this document or search result (A.lastReply().citations).
fn MessagePart.cited(p: MessagePart): MessagePart => MessagePart { __block: p.__block.with("citations", Obj([("enabled", Bool(true))])) }
/// A prompt-cache breakpoint after this part. ttl is 5min or 1h; any other Duration panics.
fn MessagePart.cached(p: MessagePart, ttl: Duration): MessagePart {
  if ttl != 5min && ttl != 1h { panic("cached() takes 5min or 1h, not {ttl}") }
  MessagePart { __block: p.__block.with("cache_control", if ttl == 1h { Obj([("type", Str("ephemeral")), ("ttl", Str("1h"))]) } else { Obj([("type", Str("ephemeral"))]) }) }
}

// the question as the hosts take it: the parts' blocks after a marker no typed text starts with
fn __parts_prompt(parts: MessagePart[]): string => "\u{0}tin-parts\u{0}" + Arr(map(parts, (p) => p.__block)).stringify()

fn Agent.lastReply(a: Agent): ModelReply {
  let j = parseJson(__host_agent_reply(a)).or(Null)
  let n = (k: string) => j.field(k).asInt().or(0)
  let t = (k: string) => j.field(k).asStr().or("")
  ModelReply {
    id: t("responseId"), model: t("responseModel"), stop: t("stop"), stopReason: t("stopReason"), stopSequence: t("stopSequence"),
    usage: TokenUsage { input: n("input"), output: n("output"), cacheRead: n("cacheReadTokens"), cacheWrite: n("cacheWriteTokens"), thinking: n("reasoningTokens") },
    error: t("error"), status: n("status"), raw: j.field("usage"), citations: if j.has("citations") { j.field("citations") } else { Arr([]) }, extra: if j.has("extra") { j.field("extra") } else { Obj([]) },
  }
}

let PI = 3.141592653589793

// ── traits the standard library uses as bounds ───────────────────────────
/// Values with an order. \`compare(a, b)\` is negative when a comes first, 0 when equal, positive after.
/// A type with \`compare\` gets \`<\`, \`>\`, \`<=\`, \`>=\`, \`sort\`, \`min\` and \`max\`.
trait Ord {
  fn compare(a: Self, b: Self): int
}
/// Values that can be shown as text. Every type has a derived \`show\`; write \`fn T.show\` to replace it.
trait Show {
  fn show(x: Self): string
}
/// Values that can be compared with \`==\`. Derived from the parts; write \`fn T.equals\` to replace it.
trait Eq {
  fn equals(a: Self, b: Self): bool
}

// ── runtime support the compiler calls into ──────────────────────────────

fn __str_concat(a: string, b: string): string {
  let la = a.len
  let lb = b.len
  // always a new string (never one of the inputs), so the compiler may free it once used
  if la + lb == 0 { return "" }
  let p = __alloc(4 + la + lb)
  __store32(p, la + lb)
  __copy_bytes(p + 4, __ptr(a) + 4, la)
  __copy_bytes(p + 4 + la, __ptr(b) + 4, lb)
  __str(p)
}

// \`x = x + b\` on a string var (the checker's appendTo): a is x's own string, given up. b goes after a's bytes in
// a's block when it fits (blocks are powers of two, so that is most of the time), else both go into a new block and
// a's is freed. A block another value also holds (__unheld is false) is never written, and neither are static strings
// (below __heap_base).
fn __raw_str_append(a: string, b: string): string => __raw_str_append_bytes(a, __ptr(b) + 4, b.len)

// a (given up) followed by the lb bytes at pb (which must not lie inside a's block past its length)
fn __raw_str_append_bytes(a: string, pb: int, lb: int): string {
  let la = a.len
  if lb == 0 { return a }
  let n = la + lb
  let pa = __ptr(a)
  if pa >= __heap_base() && __unheld(pa) && 4 + n <= __rotl(1, __load32(pa - 8)) - 8 {
    // one or two bytes (JSON's punctuation, a quote): stored, not copied (memory.copy is a libc call natively)
    if lb == 1 { __store8(pa + 4 + la, __load8(pb)) }
    else if lb == 2 {
      __store8(pa + 4 + la, __load8(pb))
      __store8(pa + 5 + la, __load8(pb + 1))
    } else { __copy(pa + 4 + la, pb, lb) }
    __store32(pa, n)
    return a
  }
  let p = __alloc(4 + n)
  __store32(p, n)
  __copy(p + 4, pa + 4, la)
  __copy(p + 4 + la, pb, lb)
  __free(pa)
  __str(p)
}

// A string as a value shows it (in a list, a struct, {x:?}): in quotes, with \" \\ \n \t \r and other
// control characters (\u{1b}) escaped the way a Tin literal writes them. Always a new string.
fn __show_quoted(s: string): string {
  var plain = true
  for i in 0..s.len {
    let c = s.byteAt(i)
    if c < 32 || c == 34 || c == 92 {
      plain = false
      break
    }
  }
  if plain { return "\"" + s + "\"" }
  var parts: string[] = ["\""]
  var from = 0
  for i in 0..s.len {
    let c = s.byteAt(i)
    if c < 32 || c == 34 || c == 92 {
      parts.push(s.slice(from, i))
      parts.push(if c == 34 { "\\\"" } else if c == 92 { "\\\\" } else if c == 10 { "\\n" } else if c == 9 { "\\t" } else if c == 13 { "\\r" } else if c == 0 { "\\0" } else { "\\u\{" + str(char(__hex_digit(c.ushr(4)))) + str(char(__hex_digit(c & 15))) + "}" })
      from = i + 1
    }
  }
  parts.push(s.slice(from, s.len))
  parts.push("\"")
  join(parts, "")
}

fn __str_eq(a: string, b: string): bool {
  let n = a.len
  if n != b.len { return false }
  let pa = __ptr(a) + 4
  let pb = __ptr(b) + 4
  // one block (a key shared into a map and looked up with the same string): equal without reading it
  if pa == pb { return true }
  var i = 0
  while i + 8 <= n {
    if __load64(pa + i) != __load64(pb + i) { return false }
    i += 8
  }
  if i + 4 <= n {
    if __load32(pa + i) != __load32(pb + i) { return false }
    i += 4
  }
  while i < n {
    if __load8(pa + i) != __load8(pb + i) { return false }
    i += 1
  }
  true
}

fn __str_cmp(a: string, b: string): int {
  let n = min(a.len, b.len)
  let pa = __ptr(a) + 4
  let pb = __ptr(b) + 4
  var i = 0
  // skip the common prefix four bytes at a time, then find the first differing byte
  while i + 4 <= n && __load32(pa + i) == __load32(pb + i) { i += 4 }
  while i < n {
    let d = __load8(pa + i) - __load8(pb + i)
    if d != 0 { return d }
    i += 1
  }
  a.len - b.len
}

fn __int_to_str(n: int): string {
  if n == 0 { return "0" }
  // the digits counted first, then the string made at once (a scratch buffer was a second allocation and a copy);
  // counted down in negative space so the smallest int does not overflow
  var v = if n < 0 { n } else { 0 - n }
  var k = if n < 0 { 1 } else { 0 }
  var t = v
  while t != 0 {
    k += 1
    t = t / 10
  }
  let p = __alloc(4 + k)
  __store32(p, k)
  var i = p + 4 + k
  while v != 0 {
    i -= 1
    __store8(i, 48 - (v % 10))
    v = v / 10
  }
  if n < 0 { __store8(p + 4, 45) }
  __str(p)
}

fn __i64_to_str(n: i64): string {
  if n == 0 { return "0" }
  __raw_str_append_i64("", n)
}

// o (given up) with n's digits after it, made in place (no string of them first): JSON's numbers, i64 printing
fn __raw_str_append_i64(o: string, n: i64): string {
  // counted in negative space, as __int_to_str
  var v = if n < 0 { n } else { 0 - n }
  var k = if n < 0 { 1 } else { 0 }
  var t = v
  while t != 0 {
    k += 1
    t = t / 10
  }
  if n == 0 { k = 1 }
  // k bytes of room (zeros: n == 0 needs one), then the digits written over them from the end
  let out = __raw_str_append_bytes(o, __ptr("00000000000000000000") + 4, k)
  let end = __ptr(out) + 4 + out.len
  var i = end
  while v != 0 {
    i -= 1
    __store8(i, 48 - int(v % 10))
    v = v / 10
  }
  if n < 0 { __store8(end - k, 45) }
  out
}

fn __make_str(from: int, len: int): string {
  let p = __alloc(4 + len)
  __store32(p, len)
  __copy_bytes(p + 4, from, len)
  __str(p)
}

// n bytes from s to d, which do not overlap. memory.copy is a call (natively a libc memmove through a stub): for the
// few bytes most appends and slices move (JSON's punctuation, a key, a word) a loop here is several times faster.
fn __copy_bytes(d: int, s: int, n: int) {
  if n > 16 {
    __copy(d, s, n)
    return
  }
  var i = 0
  while i + 4 <= n {
    __store32(d + i, __load32(s + i))
    i += 4
  }
  while i < n {
    __store8(d + i, __load8(s + i))
    i += 1
  }
}

fn __overflow() {
  panic("integer overflow")
}

fn __oob(i: int, n: int) {
  panic("index {i} is out of bounds for an array of length {n}")
}

// The same, with the place: site = line * 4096 + column (the checkers' siteOf)
fn __site(site: int): string => "line {site / 4096}:{site % 4096}"
fn __overflow_at(site: int) {
  panic("integer overflow at {__site(site)}")
}
// integer / and % by 0 or -1 (src/checker.ts divGuard sends only those divisors here): a panic that says where, as an
// index or an overflow does (a / -1 is -a, a % -1 is 0)
fn __div_at(a: int, b: int, site: int): int {
  if b == 0 { panic(__at("division by zero", site)) }
  if a == -2147483648 { panic(__at("integer overflow in division", site)) }
  0 - a
}
fn __rem_at(a: int, b: int, site: int): int {
  if b == 0 { panic(__at("division by zero", site)) }
  0
}
fn __div64_at(a: i64, b: i64, site: int): i64 {
  if b == i64(0) { panic(__at("division by zero", site)) }
  if a == i64(-9223372036854775807) - i64(1) { panic(__at("integer overflow in division", site)) }
  i64(0) - a
}
fn __rem64_at(a: i64, b: i64, site: int): i64 {
  if b == i64(0) { panic(__at("division by zero", site)) }
  i64(0)
}
fn __at(msg: string, site: int): string => if site == 0 { msg } else { "{msg} at {__site(site)}" }
fn __oob_at(i: int, n: int, site: int) {
  panic("index {i} is out of bounds for an array of length {n} at {__site(site)}")
}
// x.unwrap() in a program (the checkers call these instead of Option.unwrap / Result.unwrap): the panic says where
fn __unwrap_none_at<T>(o: Option<T>, site: int): T => match o {
  Some(v) => v
  None => panic("unwrap() on None at {__site(site)}")
}
fn __unwrap_err_at<T, E>(r: Result<T, E>, site: int): T => match r {
  Ok(v) => v
  Err(e) => panic("unwrap() on Err({e}) at {__site(site)}")
}

fn __arr_grow(a: int, es: int) {
  let old = __load32(a + 4)
  let cap = max(old * 2, 4)
  let data = __alloc(cap * es)
  // an array that has held nothing has no item block to move
  if old > 0 {
    __copy(data, __load32(a + 8), __load32(a) * es)
    __free(__load32(a + 8))
  }
  __store32(a + 4, cap)
  __store32(a + 8, data)
}

/// 135Hz prints as "135Hz", 1.5kHz as "1500Hz".
fn __hz_to_str(hz: float): string {
  let s = __host_float_to_str(hz)
  if s.endsWith(".0") { s.slice(0, s.len - 2) + "Hz" } else { s + "Hz" }
}

/// 0.5rad prints as "0.5rad", 30deg as "0.5235987755982988rad" (angles are held in radians).
fn __rad_to_str(r: float): string {
  let s = __host_float_to_str(r)
  if s.endsWith(".0") { s.slice(0, s.len - 2) + "rad" } else { s + "rad" }
}

/// Arrays are equal when they have the same length and equal items. The compiler calls this for ==.
fn __arr_eq<T>(a: T[], b: T[]): bool {
  if a.len != b.len { return false }
  for i in 0..a.len {
    if !__eq_val(a[i], b[i]) { return false }
  }
  true
}

/// A string's own copy (strings are owned like arrays so they can be freed). Literals are shared.
fn __copy_str(s: string): string {
  let n = s.len
  if n == 0 { return "" }
  let p = __alloc(4 + n)
  __store32(p, n)
  __copy(p + 4, __ptr(s) + 4, n)
  __str(p)
}

/// A copy of an array whose items own nothing (numbers, bools, units): one block copy.
fn __copy_flat(a: int, es: int): int {
  let n = __load32(a)
  let h = __alloc(12)
  if n == 0 {
    // as an empty literal: no item block (the header is zeroed: length and capacity 0)
    __store32(h + 8, 8)
    return h
  }
  let cap = max(n, 4)
  let d = __alloc(cap * es)
  __copy(d, __load32(a + 8), n * es)
  __store32(h, n)
  __store32(h + 4, cap)
  __store32(h + 8, d)
  h
}

/// Closures are immutable and shared: a copy counts one more reference. Static fn values
/// (no captures) have the count -1 and are never freed.
fn __copy_fn(p: int): int {
  let rc = __load32(p + 4)
  // a count at int's largest value stays: the closure is kept for good rather than counted wrong
  if rc >= 0 && rc < 2147483647 { __store32(p + 4, rc + 1) }
  p
}

/// One more value holds a task: its record counts them (the compiler's dropTask frees it with the last one).
/// One more value holds a resource: its block counts them at offset 0 (the compiler's dropRes frees it with the last).
fn __copy_res(p: int): int {
  let holders = __load32(p)
  if holders < 2147483647 { __store32(p, holders + 1) }
  p
}

fn __copy_task(p: int): int {
  let holders = __load32(p + 12)
  if holders < 2147483647 { __store32(p + 12, holders + 1) }
  p
}

/// One reference fewer; the last one frees the closure and what it captured.
fn __drop_fn(p: int) {
  let rc = __load32(p + 4)
  if rc < 0 || rc == 2147483647 { return }
  if rc > 1 {
    __store32(p + 4, rc - 1)
    return
  }
  __drop_closure(p)
}

/// A deep copy (value semantics). The compiler inserts calls to it.
fn __copy_arr<T>(xs: T[]): T[] {
  var out: T[] = []
  for x in xs { out.push(__copy_val(x)) }
  out
}

/// dst becomes src in place (dst is the caller's array behind an inout parameter).
fn __drop_replace<T>(dst: T[], src: T[]) {
  for x in dst { __drop_val(x) }
  __free(__load32(__ptr(dst) + 8))
  __copy(__ptr(dst), __ptr(src), 12)
  __free(__ptr(src))
}

/// Free an array whose elements own nothing (numbers, bools, strings, enums).
fn __drop_flat(a: int) {
  __free(__load32(a + 8))
  __free(a)
}

/// Free an array and the arrays and structs inside it. The compiler inserts calls to it.
fn __drop_arr<T>(xs: T[]) {
  for x in xs { __drop_val(x) }
  __drop_flat(__ptr(xs))
}

fn __arr_to_str<T>(xs: T[]): string {
  var out = "["
  var first = true
  for x in xs {
    if !first { out = out + ", " }
    first = false
    out = out + __show(x)
  }
  out + "]"
}

fn __match_at(s: string, sub: string, at: int): bool {
  let m = sub.len
  if at + m > s.len { return false }
  __bytes_eq(__ptr(s) + 4 + at, __ptr(sub) + 4, m)
}

// The m bytes at pa and pb are the same: four at a time, then one at a time.
fn __bytes_eq(pa: int, pb: int, m: int): bool {
  var i = 0
  while i + 8 <= m {
    if __load64(pa + i) != __load64(pb + i) { return false }
    i += 8
  }
  if i + 4 <= m {
    if __load32(pa + i) != __load32(pb + i) { return false }
    i += 4
  }
  while i < m {
    if __load8(pa + i) != __load8(pb + i) { return false }
    i += 1
  }
  true
}

// The first byte index at or after from where sub starts in s, or -1. Positions that cannot hold
// sub's first byte are skipped four at a time (a word with no byte equal to it: the has-zero-byte
// test on the word xor that byte repeated), then the rest of sub is compared word by word.
fn __find(s: string, sub: string, from: int): int {
  let n = s.len
  let m = sub.len
  if m == 0 { return if from <= n { from } else { -1 } }
  let ps = __ptr(s) + 4
  let pb = __ptr(sub) + 4
  let first = __load8(pb)
  let rep = __mul_wrap(first, 16843009)
  let rep8 = __mul_wrap64(i64(first), 72340172838076673)
  let last = n - m
  var i = from
  while i <= last {
    // eight bytes at a time while neither word holds sub's first byte (a zero byte of v ^ rep: v - 0x01.. sets the
    // top bit of a byte that was 0, and ~v keeps it only where that byte's own top bit was clear)
    if i + 7 <= last {
      let v = __load32(ps + i) ^ rep
      let w = __load32(ps + i + 4) ^ rep
      if ((__sub_wrap(v, 16843009) & (v ^ -1)) | (__sub_wrap(w, 16843009) & (w ^ -1))) & -2139062144 == 0 {
        i += 8
        // a clean run: sixteen bytes a step from here, in two 64-bit words (not before: a separator a few bytes
        // ahead, as split and replace find, is found sooner without)
        while i + 15 <= last {
          let x = __load64(ps + i) ^ rep8
          let hx = __add_wrap64(x, -72340172838076673) & (x ^ -1) & -9187201950435737472
          // a hit: the lowest marked byte is the first that equals sub's first byte (the marks above it can be wrong)
          if hx != 0 {
            i += __ctz64(hx).ushr(3)
            break
          }
          let y = __load64(ps + i + 8) ^ rep8
          let hy = __add_wrap64(y, -72340172838076673) & (y ^ -1) & -9187201950435737472
          if hy != 0 {
            i += 8 + __ctz64(hy).ushr(3)
            break
          }
          i += 16
        }
        if i > last { break }
        if __load8(ps + i) == first && __bytes_eq(ps + i + 1, pb + 1, m - 1) { return i }
        i += 1
        continue
      }
    }
    if i + 3 <= last {
      let v = __load32(ps + i) ^ rep
      if (__sub_wrap(v, 16843009) & (v ^ -1) & -2139062144) == 0 {
        i += 4
        continue
      }
    }
    if __load8(ps + i) == first && __bytes_eq(ps + i + 1, pb + 1, m - 1) { return i }
    i += 1
  }
  -1
}

// ── strings ──────────────────────────────────────────────────────────────
// Strings are immutable UTF-8. .len and indexes count bytes.

// the message is built out of line, so byteAt's own panic path touches nothing: it gets a lazy leaf frame (src/codegen.ts)
fn __byteat_oob(i: int, n: int) {
  panic("byteAt({i}) is out of range for a string of length {n}")
}

fn string.byteAt(s: string, i: int): int {
  if i < 0 || i >= s.len { __byteat_oob(i, s.len) }
  __load8(__ptr(s) + 4 + i)
}

fn __is_cont(b: int): bool => b >= 128 && b < 192

/// The bytes from \`from\` up to \`to\` (clamped to the string). A cut inside a character outside
/// ASCII panics, so a string is always valid UTF-8: positions count bytes; s.chars() walks characters.
fn string.slice(s: string, from: int, to: int): string {
  let a = max(0, min(from, s.len))
  let b = max(a, min(to, s.len))
  if a == 0 && b == s.len { return s }
  if a < s.len && __is_cont(__load8(__ptr(s) + 4 + a)) { panic("slice({from}, {to}): byte {a} is inside a character; positions count bytes, use s.chars() to walk characters") }
  if b < s.len && __is_cont(__load8(__ptr(s) + 4 + b)) { panic("slice({from}, {to}): byte {b} is inside a character; positions count bytes, use s.chars() to walk characters") }
  __make_str(__ptr(s) + 4 + a, b - a)
}

/// The character that starts at byte i, as a string ("" past the end). A position inside a
/// character outside ASCII panics: positions count bytes; s.chars() walks characters.
fn string.charAt(s: string, i: int): string {
  if i < 0 || i >= s.len { return "" }
  let b = s.byteAt(i)
  if b >= 128 && b < 192 { panic("charAt({i}): byte {i} is inside a character; positions count bytes, use s.chars() to walk characters") }
  let n = if b < 128 { 1 } else if b < 224 { 2 } else if b < 240 { 3 } else { 4 }
  s.slice(i, i + n)
}

/// The characters of a string, decoded from UTF-8: "añ€".chars() is ['a', 'ñ', '€'].
fn string.chars(s: string): char[] {
  var out: char[] = []
  let p = __ptr(s) + 4
  let n = s.len
  var i = 0
  while i < n {
    let b = __load8(p + i)
    if b < 128 {
      out.push(char(b))
      i += 1
    } else if b < 224 {
      out.push(char((b & 31) * 64 + (__load8(p + i + 1) & 63)))
      i += 2
    } else if b < 240 {
      out.push(char((b & 15) * 4096 + (__load8(p + i + 1) & 63) * 64 + (__load8(p + i + 2) & 63)))
      i += 3
    } else {
      out.push(char((b & 7) * 262144 + (__load8(p + i + 1) & 63) * 4096 + (__load8(p + i + 2) & 63) * 64 + (__load8(p + i + 3) & 63)))
      i += 4
    }
  }
  out
}

/// A char as text (its UTF-8 bytes). str(c) and "{c}" call this.
fn __char_to_str(c: char): string {
  let n = int(c)
  if n < 128 {
    let p = __alloc(5)
    __store32(p, 1)
    __store8(p + 4, n)
    return __str(p)
  }
  let len = if n < 2048 { 2 } else if n < 65536 { 3 } else { 4 }
  let p = __alloc(4 + len)
  __store32(p, len)
  if len == 2 {
    __store8(p + 4, 192 + n / 64)
    __store8(p + 5, 128 + n % 64)
  } else if len == 3 {
    __store8(p + 4, 224 + n / 4096)
    __store8(p + 5, 128 + (n / 64) % 64)
    __store8(p + 6, 128 + n % 64)
  } else {
    __store8(p + 4, 240 + n / 262144)
    __store8(p + 5, 128 + (n / 4096) % 64)
    __store8(p + 6, 128 + (n / 64) % 64)
    __store8(p + 7, 128 + n % 64)
  }
  __str(p)
}

// ── formatting support: "{x:spec}" (each returns a new string) ──
fn __fmt_radix(n: int, base: int): string {
  if n == 0 { return "0" }
  let digits = "0123456789abcdef"
  var out: char[] = []
  // count down in negative space so the smallest int does not overflow
  var v = if n < 0 { n } else { 0 - n }
  while v != 0 {
    out.push(digits.chars()[0 - (v % base)])
    v = v / base
  }
  if n < 0 { out.push('-') }
  fromChars(out.reverse())
}

fn __fmt_upper(s: string): string => s.upper()

fn __fmt_trunc(s: string, n: int): string {
  let cs = s.chars()
  if cs.len <= n { return __copy_str(s) }
  fromChars(cs.slice(0, n))
}

fn __fmt_pad(s: string, width: int, align: int, fill: string): string {
  let n = s.chars().len
  if n >= width { return __copy_str(s) }
  let gap = width - n
  let left = if align == 0 { 0 } else if align == 1 { gap } else { gap / 2 }
  fill.repeat(left) + s + fill.repeat(gap - left)
}

fn __fmt_zero(s: string, width: int): string {
  let n = s.chars().len
  if n >= width { return __copy_str(s) }
  if s.startsWith("-") { return "-" + "0".repeat(width - n) + s.slice(1, s.len) }
  "0".repeat(width - n) + s
}

/// A string made of these characters.
fn fromChars(cs: char[]): string {
  // sizes first, then one buffer (linear; appending char by char copied the string each time)
  var len = 0
  for c in cs {
    let n = int(c)
    len += if n < 128 { 1 } else if n < 2048 { 2 } else if n < 65536 { 3 } else { 4 }
  }
  let p = __alloc(4 + len)
  __store32(p, len)
  var q = p + 4
  for c in cs {
    let n = int(c)
    if n < 128 {
      __store8(q, n)
      q += 1
    } else if n < 2048 {
      __store8(q, 192 + n / 64)
      __store8(q + 1, 128 + n % 64)
      q += 2
    } else if n < 65536 {
      __store8(q, 224 + n / 4096)
      __store8(q + 1, 128 + (n / 64) % 64)
      __store8(q + 2, 128 + n % 64)
      q += 3
    } else {
      __store8(q, 240 + n / 262144)
      __store8(q + 1, 128 + (n / 4096) % 64)
      __store8(q + 2, 128 + (n / 64) % 64)
      __store8(q + 3, 128 + n % 64)
      q += 4
    }
  }
  __str(p)
}

fn char.isDigit(c: char): bool => c >= '0' && c <= '9'
/// A letter: ASCII a-z or A-Z, or any character outside ASCII that is not a space or punctuation Tin knows.
fn char.isLetter(c: char): bool => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (int(c) >= 128 && !c.isSpace())
fn char.isSpace(c: char): bool => c == ' ' || c == '\n' || c == '\t' || c == '\r' || int(c) == 160 || int(c) == 8203
fn char.isUpper(c: char): bool => c >= 'A' && c <= 'Z'
fn char.isLower(c: char): bool => c >= 'a' && c <= 'z'
/// Upper case, as string.upper: ASCII, Latin-1, Latin Extended-A, Greek and Cyrillic; other characters stay.
fn char.upper(c: char): char => char(__case_up(int(c)))
/// Lower case, as string.lower: ASCII, Latin-1, Latin Extended-A, Greek and Cyrillic; other characters stay.
fn char.lower(c: char): char => char(__case_down(int(c)))
fn char.compare(a: char, b: char): int => int(a) - int(b)

fn string.indexOf(s: string, sub: string): int => __find(s, sub, 0)

fn string.contains(s: string, sub: string): bool => s.indexOf(sub) >= 0

/// Where sub last occurs, or -1 if it does not.
fn string.lastIndexOf(s: string, sub: string): int {
  var i = s.len - sub.len
  while i >= 0 {
    if __match_at(s, sub, i) { return i }
    i -= 1
  }
  0 - 1
}

/// The characters in reverse order: "abc".reverse() is "cba". A character is a Unicode code point (as in chars()), so "été" stays
/// whole, but a combining mark ("e\u{301}") ends up before the letter it was on.
fn string.reverse(s: string): string {
  // one pass over the bytes: each UTF-8 sequence is copied whole to its mirrored place (linear; was quadratic, DF-C2-6)
  let n = s.len
  let src = __ptr(s) + 4
  let p = __alloc(4 + n)
  __store32(p, n)
  var i = 0
  while i < n {
    let b = __load8(src + i)
    var k = if b < 128 { 1 } else if b < 224 { 2 } else if b < 240 { 3 } else { 4 }
    if i + k > n { k = n - i }
    __copy(p + 4 + n - i - k, src + i, k)
    i += k
  }
  __str(p)
}
/// The lines of s without their line breaks (\n or \r\n). A final line break does not start another line.
fn string.lines(s: string): string[] {
  var out = s.split("\n")
  if out.len > 0 && out[out.len - 1] == "" { out.pop() }
  out.map(l => if l.endsWith("\r") { l.slice(0, l.len - 1) } else { l })
}

/// The words of s: what is between runs of spaces, tabs and line breaks (never "").
fn string.words(s: string): string[] {
  var out: string[] = []
  var from = 0 - 1
  for i in 0..s.len {
    if __is_space(s.byteAt(i)) {
      if from >= 0 { out.push(s.slice(from, i)) }
      from = 0 - 1
    } else if from < 0 { from = i }
  }
  if from >= 0 { out.push(s.slice(from, s.len)) }
  out
}
fn string.startsWith(s: string, prefix: string): bool => __match_at(s, prefix, 0)
fn string.endsWith(s: string, suffix: string): bool => suffix.len <= s.len && __match_at(s, suffix, s.len - suffix.len)
fn string.isEmpty(s: string): bool => s.len == 0

fn string.split(s: string, sep: string): string[] {
  var out: string[] = []
  let n = s.len
  let m = sep.len
  if m == 0 {
    // every character (a byte inside one is not a string of its own: "añ".split("") is ["a", "ñ"])
    let q = __ptr(s) + 4
    var i = 0
    while i < n {
      let b = __load8(q + i)
      let k = if b < 128 { 1 } else if b < 224 { 2 } else if b < 240 { 3 } else { 4 }
      out.push(__make_str(q + i, k))
      i += k
    }
    return out
  }
  var start = 0
  var i = __find(s, sep, 0)
  while i >= 0 {
    out.push(s.slice(start, i))
    start = i + m
    i = __find(s, sep, start)
  }
  out.push(s.slice(start, n))
  out
}

fn string.trim(s: string): string {
  var a = 0
  var b = s.len
  while a < b && __is_space(s.byteAt(a)) { a += 1 }
  while b > a && __is_space(s.byteAt(b - 1)) { b -= 1 }
  // nothing to trim: s itself (shared, not copied)
  if a == 0 && b == s.len { return s }
  s.slice(a, b)
}

fn __is_space(c: int): bool => c == 32 || c == 10 || c == 9 || c == 13

/// s without the spaces, tabs and line breaks at its start.
fn string.trimStart(s: string): string {
  var a = 0
  while a < s.len && __is_space(s.byteAt(a)) { a += 1 }
  s.slice(a, s.len)
}

/// s without the spaces, tabs and line breaks at its end.
fn string.trimEnd(s: string): string {
  var b = s.len
  while b > 0 && __is_space(s.byteAt(b - 1)) { b -= 1 }
  s.slice(0, b)
}

fn __map_bytes(s: string, lo: int, hi: int, delta: int): string {
  let n = s.len
  let p = __alloc(4 + n)
  __store32(p, n)
  let q = __ptr(s) + 4
  // ASCII bytes a word at a time (s is all ASCII here): per byte, its high bit after adding 128 - lo says c >= lo, after
  // adding 127 - hi says c > hi; where the two differ, c is in lo..hi and 32 goes in or out (delta is 32 or -32)
  // (eight at a time: no sum carries out of its byte, an ASCII byte plus at most 128 staying below 256)
  let from = __mul_wrap64(i64(128 - lo), 72340172838076673)
  let past = __mul_wrap64(i64(127 - hi), 72340172838076673)
  let n8 = n - n % 8
  var i = 0
  while i < n8 {
    let w = __load64(q + i)
    let mask = (__add_wrap64(w, from) ^ __add_wrap64(w, past)) & -9187201950435737472
    let flip = mask.ushr(2)
    __store64(p + 4 + i, if delta > 0 { w | flip } else { w & (flip ^ -1) })
    i += 8
  }
  while i < n {
    let c = __load8(q + i)
    __store8(p + 4 + i, if c >= lo && c <= hi { c + delta } else { c })
    i += 1
  }
  __str(p)
}

/// Upper case: ASCII, Latin-1, Latin Extended-A, Greek and Cyrillic letters, one character for one (ß stays ß).
fn string.upper(s: string): string => if __ascii_only(s) { __map_bytes(s, 97, 122, 0 - 32) } else { __case_map(s, true) }
/// Lower case: ASCII, Latin-1, Latin Extended-A, Greek and Cyrillic letters, one character for one.
fn string.lower(s: string): string => if __ascii_only(s) { __map_bytes(s, 65, 90, 32) } else { __case_map(s, false) }

fn __ascii_only(s: string): bool {
  let p = __ptr(s) + 4
  let n = s.len
  // eight bytes at a time: a byte of 128 or more has its high bit set
  var i = 0
  while i + 8 <= n {
    if (__load64(p + i) & -9187201950435737472) != 0 { return false }
    i += 8
  }
  while i < n {
    if __load8(p + i) >= 128 { return false }
    i += 1
  }
  true
}

fn __case_map(s: string, up: bool): string {
  var cs = s.chars()
  for i in 0..cs.len { cs[i] = char(if up { __case_up(int(cs[i])) } else { __case_down(int(cs[i])) }) }
  fromChars(cs)
}

// Unicode's simple case mappings for the scripts most text is in (UnicodeData.txt, fields 12 and 13); others stay
fn __case_up(c: int): int {
  if c < 128 { return if c >= 97 && c <= 122 { c - 32 } else { c } }
  if c >= 0xE0 && c <= 0xFE { return if c == 0xF7 { c } else { c - 32 } }
  if c == 0xFF { return 0x178 }
  if c >= 0x100 && c <= 0x17F {
    if c == 0x131 { return 0x49 }
    if c == 0x17F { return 0x53 }
    let odd = c % 2 == 1
    if (c <= 0x12F || (c >= 0x132 && c <= 0x137) || (c >= 0x14A && c <= 0x177)) && odd { return c - 1 }
    if ((c >= 0x139 && c <= 0x148) || (c >= 0x179 && c <= 0x17E)) && !odd { return c - 1 }
    return c
  }
  if c >= 0x3B1 && c <= 0x3C9 { return if c == 0x3C2 { 0x3A3 } else { c - 32 } }
  if c == 0x3AC { return 0x386 }
  if c >= 0x3AD && c <= 0x3AF { return c - 37 }
  if c == 0x3CA || c == 0x3CB { return c - 32 }
  if c == 0x3CC { return 0x38C }
  if c == 0x3CD || c == 0x3CE { return c - 63 }
  if c >= 0x430 && c <= 0x44F { return c - 32 }
  if c >= 0x450 && c <= 0x45F { return c - 80 }
  c
}

fn __case_down(c: int): int {
  if c < 128 { return if c >= 65 && c <= 90 { c + 32 } else { c } }
  if c >= 0xC0 && c <= 0xDE { return if c == 0xD7 { c } else { c + 32 } }
  if c == 0x178 { return 0xFF }
  if c >= 0x100 && c <= 0x17F {
    if c == 0x130 { return 0x69 }
    let even = c % 2 == 0
    if (c <= 0x12F || (c >= 0x132 && c <= 0x137) || (c >= 0x14A && c <= 0x177)) && even { return c + 1 }
    if ((c >= 0x139 && c <= 0x148) || (c >= 0x179 && c <= 0x17E)) && !even { return c + 1 }
    return c
  }
  if c >= 0x391 && c <= 0x3A9 { return if c == 0x3A2 { c } else { c + 32 } }
  if c == 0x386 { return 0x3AC }
  if c >= 0x388 && c <= 0x38A { return c + 37 }
  if c == 0x38C { return 0x3CC }
  if c == 0x38E || c == 0x38F { return c + 63 }
  if c == 0x3AA || c == 0x3AB { return c + 32 }
  if c >= 0x410 && c <= 0x42F { return c + 32 }
  if c >= 0x400 && c <= 0x40F { return c + 80 }
  c
}

fn string.repeat(s: string, times: int): string {
  let n = s.len
  if times <= 0 || n == 0 { return "" }
  let p = __alloc(4 + n * times)
  __store32(p, n * times)
  for i in 0..times { __copy(p + 4 + i * n, __ptr(s) + 4, n) }
  __str(p)
}

fn string.replace(s: string, from: string, to: string): string {
  let m = from.len
  if m == 0 { return join(s.split(from), to) }
  // the occurrences counted, then the result written once at its length (no piece of s is its own string)
  var count = 0
  var i = __find(s, from, 0)
  while i >= 0 {
    count += 1
    i = __find(s, from, i + m)
  }
  if count == 0 { return s }
  let n = s.len + count * (to.len - m)
  let p = __alloc(4 + n)
  __store32(p, n)
  var at = p + 4
  var start = 0
  i = __find(s, from, 0)
  while i >= 0 {
    __copy(at, __ptr(s) + 4 + start, i - start)
    at += i - start
    __copy(at, __ptr(to) + 4, to.len)
    at += to.len
    start = i + m
    i = __find(s, from, start)
  }
  __copy(at, __ptr(s) + 4 + start, s.len - start)
  __str(p)
}

fn string.padLeft(s: string, width: int, fill: string): string {
  if s.len >= width || fill.len == 0 { return s }
  fill.repeat((width - s.len) / fill.len) + s
}

fn string.padRight(s: string, width: int, fill: string): string {
  if s.len >= width || fill.len == 0 { return s }
  s + fill.repeat((width - s.len) / fill.len)
}

fn join(parts: string[], sep: string): string {
  var total = 0
  for p in parts { total += p.len }
  if parts.len > 1 { total += sep.len * (parts.len - 1) }
  let out = __alloc(4 + total)
  __store32(out, total)
  var at = out + 4
  var first = true
  for p in parts {
    if !first {
      __copy(at, __ptr(sep) + 4, sep.len)
      at += sep.len
    }
    first = false
    __copy(at, __ptr(p) + 4, p.len)
    at += p.len
  }
  __str(out)
}

/// Percent-encode text for one part of a URL (a path segment or a query value): everything but
/// letters, digits and - . _ ~ becomes %XX. The result is clean for a URL: request input or a tool's parameter may reach fetch through it.
fn encodeUri(s: string): string {
  let hex = "0123456789ABCDEF"
  let q = __ptr(s) + 4
  // its length first, then every byte written once
  var n = 0
  for i in 0..s.len { n += if __uri_plain(__load8(q + i)) { 1 } else { 3 } }
  let p = __alloc(4 + n)
  __store32(p, n)
  var at = p + 4
  for i in 0..s.len {
    let b = __load8(q + i)
    if __uri_plain(b) {
      __store8(at, b)
      at += 1
    } else {
      __store8(at, 37)
      __store8(at + 1, hex.byteAt(b / 16))
      __store8(at + 2, hex.byteAt(b % 16))
      at += 3
    }
  }
  __str(p)
}

fn __uri_plain(b: int): bool => (b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || b == 45 || b == 46 || b == 95 || b == 126

/// Escape text for HTML: & < > " ' become entities. The result is clean.
fn escapeHtml(s: string): string {
  let q = __ptr(s) + 4
  // one pass for the length, one to write: & < > " ' as their entities
  var n = 0
  for i in 0..s.len {
    let c = __load8(q + i)
    n += if c == 38 || c == 39 { 5 } else if c == 60 || c == 62 { 4 } else if c == 34 { 6 } else { 1 }
  }
  let p = __alloc(4 + n)
  __store32(p, n)
  var at = p + 4
  for i in 0..s.len {
    let c = __load8(q + i)
    if c == 38 { at = __put_text(at, "&amp;") }
    else if c == 60 { at = __put_text(at, "&lt;") }
    else if c == 62 { at = __put_text(at, "&gt;") }
    else if c == 34 { at = __put_text(at, "&quot;") }
    else if c == 39 { at = __put_text(at, "&#39;") }
    else {
      __store8(at, c)
      at += 1
    }
  }
  __str(p)
}

// t's bytes written at address at: where they end
fn __put_text(at: int, t: string): int {
  __copy(at, __ptr(t) + 4, t.len)
  at + t.len
}

fn parseInt(s: string): Option<int> {
  // the digits between the spaces around them (as s.trim(), with no trimmed copy made)
  var i = 0
  var n = s.len
  while i < n && __is_space(s.byteAt(i)) { i += 1 }
  while n > i && __is_space(s.byteAt(n - 1)) { n -= 1 }
  if n == i { return None }
  let neg = s.byteAt(i) == 45
  if neg || s.byteAt(i) == 43 { i += 1 }
  if i == n { return None }
  // count down from 0, so the most negative int fits; text out of range is None, not a panic
  var v = 0
  while i < n {
    let c = s.byteAt(i)
    if c < 48 || c > 57 { return None }
    let d = c - 48
    if v < -214748364 || (v == -214748364 && d > 8) { return None }
    v = v * 10 - d
    i += 1
  }
  if neg { return Some(v) }
  if v == -2147483647 - 1 { return None }
  Some(0 - v)
}

fn parseFloat(s: string): Option<float> {
  let v = __host_parse_float(s)
  if __host_parse_ok() { Some(v) } else { None }
}

// ── arrays ───────────────────────────────────────────────────────────────

fn map<T, U>(xs: T[], f: (T) => U): U[] {
  var out: U[] = []
  for x in xs { out.push(f(x)) }
  out
}

fn filter<T>(xs: T[], keep: (T) => bool): T[] {
  var out: T[] = []
  for x in xs {
    if keep(x) { out.push(x) }
  }
  out
}

fn reduce<T, A>(xs: T[], init: A, f: (A, T) => A): A {
  var acc = init
  for x in xs { acc = f(acc, x) }
  acc
}

fn each<T>(xs: T[], f: (T) => void) {
  for x in xs { f(x) }
}

fn sum<T>(xs: T[]): T {
  var acc: T = __zero()
  for x in xs { acc = acc + x }
  acc
}

fn count<T>(xs: T[], pred: (T) => bool): int {
  var n = 0
  for x in xs {
    if pred(x) { n += 1 }
  }
  n
}

fn any<T>(xs: T[], pred: (T) => bool): bool {
  for x in xs {
    if pred(x) { return true }
  }
  false
}

fn all<T>(xs: T[], pred: (T) => bool): bool {
  for x in xs {
    if !pred(x) { return false }
  }
  true
}

fn find<T>(xs: T[], pred: (T) => bool): Option<T> {
  for x in xs {
    if pred(x) { return Some(x) }
  }
  None
}

fn range(from: int, to: int): int[] {
  var out: int[] = []
  for i in from..to { out.push(i) }
  out
}

fn first<T>(xs: T[]): Option<T> {
  if xs.len == 0 { None } else { Some(xs[0]) }
}

fn last<T>(xs: T[]): Option<T> {
  if xs.len == 0 { None } else { Some(xs[xs.len - 1]) }
}

fn Array.slice<T>(xs: T[], from: int, to: int): T[] {
  let a = max(0, min(from, xs.len))
  let b = max(a, min(to, xs.len))
  var out: T[] = []
  for i in a..b { out.push(xs[i]) }
  out
}

fn Array.reverse<T>(xs: T[]): T[] {
  var out: T[] = []
  var i = xs.len - 1
  while i >= 0 {
    out.push(xs[i])
    i -= 1
  }
  out
}

fn Array.concat<T>(xs: T[], ys: T[]): T[] {
  var out: T[] = []
  for x in xs { out.push(x) }
  for y in ys { out.push(y) }
  out
}

fn Array.indexOf<T: Eq>(xs: T[], item: T): int {
  for i in 0..xs.len {
    if xs[i] == item { return i }
  }
  0 - 1
}

fn Array.contains<T: Eq>(xs: T[], item: T): bool => xs.indexOf(item) >= 0

/// Pairs of the items at the same position; as long as the shorter array.
fn zip<T, U>(xs: T[], ys: U[]): (T, U)[] {
  var out: (T, U)[] = []
  for i in 0..min(xs.len, ys.len) { out.push((xs[i], ys[i])) }
  out
}

/// f applied to every item, the arrays it gives joined into one.
fn flatMap<T, U>(xs: T[], f: (T) => U[]): U[] {
  var out: U[] = []
  for x in xs {
    for y in f(x) { out.push(y) }
  }
  out
}

/// The arrays joined into one.
fn flatten<T>(xss: T[][]): T[] {
  var out: T[] = []
  for xs in xss {
    for x in xs { out.push(x) }
  }
  out
}
fn Array.isEmpty<T>(xs: T[]): bool => xs.len == 0

/// Exchanges the items at i and j in place: xs.swap(0, xs.len - 1). Panics if either is out of bounds.
fn Array.swap<T>(xs: inout T[], i: int, j: int) {
  let t = xs[i]
  xs[i] = xs[j]
  xs[j] = t
}

/// A new array of n items, each a copy of value: filled(1000000, false). Panics if n is negative.
fn filled<T>(n: int, value: T): T[] => __filled(n, value)

fn __filled_owned<T>(n: int, value: T): T[] {
  if n < 0 { panic("filled: the length must not be negative") }
  var out: T[] = []
  for i in 0..n { out.push(__copy_val(value)) }
  out
}

/// A new array in ascending order. Stable: equal items keep their order.
fn sort<T: Ord>(xs: T[]): T[] {
  var out = xs.slice(0, xs.len)
  __raw_sort(&out, (a, b) => __less(a, b), true)
  out
}

// sort() on int[]: the checker calls this instead (same result: ints that compare equal are
// identical, so stability can't be seen). An LSD radix sort, 4 passes of 8 bits, O(n).
fn __sort_int(xs: int[]): int[] {
  let n = xs.len
  var a = xs.slice(0, n)
  if n < 256 {
    __raw_sort(&a, (x, y) => x < y, true)
    return a
  }
  var b = xs.slice(0, n)
  __radix_pass(&a, &b, 0)
  __radix_pass(&b, &a, 8)
  __radix_pass(&a, &b, 16)
  __radix_pass(&b, &a, 24)
  a
}

/// One stable counting pass on the byte at shift (the sign bit flipped, so negatives come first).
fn __radix_pass(src: inout int[], dst: inout int[], shift: int) {
  let flip = 0 - 2147483647 - 1
  var count: int[] = []
  for i in 0..257 { count.push(0) }
  let n = src.len
  for i in 0..n { count[(__shr_u(src[i] ^ flip, shift) & 255) + 1] += 1 }
  for i in 0..256 { count[i + 1] += count[i] }
  for i in 0..n {
    let x = src[i]
    let d = __shr_u(x ^ flip, shift) & 255
    dst[count[d]] = x
    count[d] += 1
  }
}

/// A new array ordered by less (true when its first argument goes first). Stable: items neither
/// is less than the other keep their order.
fn sortBy<T>(xs: T[], less: (T, T) => bool): T[] {
  var out = xs.slice(0, xs.len)
  __raw_sort(&out, less, false)
  out
}

// A stable merge sort, O(n log n) on every input. __raw functions move items without copying
// or freeing them, so each item is in exactly one place when the sort is done. With ord the
// comparison is __less, compiled for T (no closure call).
fn __raw_sort<T>(a: inout T[], less: (T, T) => bool, ord: bool) {
  let n = a.len
  if n < 2 { return }
  var tmp: T[] = []
  for x in a { tmp.push(x) }
  __raw_msort(&tmp, &a, 0, n, less, ord)
  __drop_flat(__ptr(tmp))
}

fn __raw_lt<T>(x: T, y: T, less: (T, T) => bool, ord: bool): bool => if ord { __less(x, y) } else { less(x, y) }

// Sort the items in lo..hi into dst, using src (which holds the same items there) as scratch.
fn __raw_msort<T>(src: inout T[], dst: inout T[], lo: int, hi: int, less: (T, T) => bool, ord: bool) {
  if hi - lo <= 16 {
    var i = lo + 1
    while i < hi {
      let x = dst[i]
      var j = i - 1
      while j >= lo && __raw_lt(x, dst[j], less, ord) {
        dst[j + 1] = dst[j]
        j -= 1
      }
      dst[j + 1] = x
      i += 1
    }
    return
  }
  let mid = (lo + hi) / 2
  __raw_msort(&dst, &src, lo, mid, less, ord)
  __raw_msort(&dst, &src, mid, hi, less, ord)
  var i = lo
  var j = mid
  var k = lo
  if !__raw_lt(src[mid], src[mid - 1], less, ord) {
    // already in order: one block move
    while k < hi {
      dst[k] = src[k]
      k += 1
    }
    return
  }
  while k < hi {
    if j >= hi || (i < mid && !__raw_lt(src[j], src[i], less, ord)) {
      dst[k] = src[i]
      i += 1
    } else {
      dst[k] = src[j]
      j += 1
    }
    k += 1
  }
}

// ── Option and Result ────────────────────────────────────────────────────

fn Option.isSome<T>(o: Option<T>): bool => match o { Some(_) => true, None => false }
fn Option.isNone<T>(o: Option<T>): bool => match o { Some(_) => false, None => true }
fn Option.or<T>(o: Option<T>, fallback: T): T => match o { Some(v) => v, None => fallback }
/// f applied to the value inside a Some, None unchanged.
fn Option.map<T, U>(o: Option<T>, f: (T) => U): Option<U> => match o { Some(v) => Some(f(v)), None => None }
fn Option.unwrap<T>(o: Option<T>): T => match o {
  Some(v) => v
  None => panic("unwrap() on None")
}

/// Some(v) becomes Ok(v), None becomes Err(err): lets ? use an Option in a function that returns Result.
fn Option.okOr<T, E>(o: Option<T>, err: E): Result<T, E> => match o { Some(v) => Ok(v), None => Err(err) }

fn Result.isOk<T, E>(r: Result<T, E>): bool => match r { Ok(_) => true, Err(_) => false }
fn Result.isErr<T, E>(r: Result<T, E>): bool => match r { Ok(_) => false, Err(_) => true }
fn Result.or<T, E>(r: Result<T, E>, fallback: T): T => match r { Ok(v) => v, Err(_) => fallback }
/// Ok(v) becomes Some(v), an Err becomes None: lets ? use a Result in a function that returns Option.
fn Result.ok<T, E>(r: Result<T, E>): Option<T> => match r { Ok(v) => Some(v), Err(_) => None }
/// The error turned into another one, Ok unchanged: lets ? pass an error up as the caller's type,
/// \`readFile(p).mapErr((e) => NotFound(e))?\`.
fn Result.mapErr<T, E, F>(r: Result<T, E>, f: (E) => F): Result<T, F> => match r { Ok(v) => Ok(v), Err(e) => Err(f(e)) }
/// f applied to the Ok value, an Err unchanged.
fn Result.map<T, E, U>(r: Result<T, E>, f: (T) => U): Result<U, E> => match r { Ok(v) => Ok(f(v)), Err(e) => Err(e) }
fn Result.unwrap<T, E>(r: Result<T, E>): T => match r {
  Ok(v) => v
  Err(e) => panic("unwrap() on Err({e})")
}

// ── Map: an insertion-ordered hash map ───────────────────────────────────
// keys and vals hold the entries in insertion order. From 8 entries on, __index is an
// open-addressing table (a power of two, at most half full) of entry positions + 1, 0 = free,
// keyed by __hash_val, which agrees with ==. An empty __index (a small map, or one that came
// from JSON) means: scan keys. Programs can't see or touch __index.

type Map<K, V> = { __keys: K[], __vals: V[], __index: int[] }

fn newMap<K, V>(): Map<K, V> {
  Map { __keys: [], __vals: [], __index: [] }
}

/// FNV-1a over the bytes.
fn __str_hash(s: string): int {
  let p = __ptr(s) + 4
  let n = s.len
  var h = -2128831035
  var i = 0
  while i < n {
    h = __mul_wrap(h ^ __load8(p + i), 16777619)
    i += 1
  }
  h
}

fn __arr_hash<T>(xs: T[]): int {
  var h = -2128831035
  for x in xs { h = __mul_wrap(h ^ __hash_val(x), 16777619) }
  h
}

/// Spread a hash over all bits (murmur3's finaliser), so masking keeps the low bits useful.
fn __mix(x: int): int {
  let a = __mul_wrap(x ^ __shr_u(x, 16), -2048144789)
  let b = __mul_wrap(a ^ __shr_u(a, 13), -1028477387)
  b ^ __shr_u(b, 16)
}

fn __map_find<K, V>(m: Map<K, V>, key: K): int {
  let n = m.__index.len
  if n == 0 {
    for i in 0..m.__keys.len {
      if m.__keys[i] == key { return i }
    }
    return -1
  }
  let mask = n - 1
  var j = __mix(__hash_val(key)) & mask
  while true {
    let e = m.__index[j]
    if e == 0 { return -1 }
    if m.__keys[e - 1] == key { return e - 1 }
    j = (j + 1) & mask
  }
  -1
}

/// Rebuild the index for the current entries: room for 4x as many, so it is at most a quarter full.
fn __map_reindex<K, V>(m: inout Map<K, V>) {
  var cap = 16
  while cap < m.__keys.len * 4 { cap = cap * 2 }
  var idx: int[] = []
  for i in 0..cap { idx.push(0) }
  let mask = cap - 1
  for i in 0..m.__keys.len {
    var j = __mix(__hash_val(m.__keys[i])) & mask
    while idx[j] != 0 { j = (j + 1) & mask }
    idx[j] = i + 1
  }
  m.__index = idx
}

fn Map.set<K, V>(m: inout Map<K, V>, key: K, value: V) {
  let at = __map_find(m, key)
  if at >= 0 {
    m.__vals[at] = value
    return
  }
  m.__keys.push(key)
  m.__vals.push(value)
  let n = m.__keys.len
  // a small map without an index is scanned; one that had an index (it was bigger, then shrank
  // through remove) keeps it, so the new key must go into it too
  if n < 8 && m.__index.len == 0 { return }
  if n * 2 > m.__index.len {
    __map_reindex(&m)
    return
  }
  let mask = m.__index.len - 1
  var j = __mix(__hash_val(key)) & mask
  while m.__index[j] != 0 { j = (j + 1) & mask }
  m.__index[j] = n
}

fn Map.get<K, V>(m: Map<K, V>, key: K): Option<V> {
  let at = __map_find(m, key)
  if at >= 0 { Some(m.__vals[at]) } else { None }
}

/// The value for key; panics if there is none. \`m[key]\` is the same. Use \`m.get(key)\` for an Option.
fn Map.at<K, V>(m: Map<K, V>, key: K): V {
  let at = __map_find(m, key)
  if at < 0 { panic("no key {__show(key)} in the map") }
  m.__vals[at]
}

fn Map.has<K, V>(m: Map<K, V>, key: K): bool => __map_find(m, key) >= 0
// m.len and s.len read these (the checker: a field, as for arrays, strings and Bytes)
fn __map_len<K, V>(m: Map<K, V>): int => m.__keys.len
fn __set_len<T>(s: Set<T>): int => s.__map.__keys.len

/// The keys, in the order they were first set (a new array).
fn Map.keys<K, V>(m: Map<K, V>): K[] => m.__keys.slice(0, m.__keys.len)
/// The values, in the same order as keys() (a new array).
fn Map.values<K, V>(m: Map<K, V>): V[] => m.__vals.slice(0, m.__vals.len)
/// (key, value) pairs in insertion order.
fn Map.entries<K, V>(m: Map<K, V>): (K, V)[] {
  var out: (K, V)[] = []
  for i, k in m.__keys { out.push((k, m.__vals[i])) }
  out
}
/// The value for key, or fallback.
fn Map.getOr<K, V>(m: Map<K, V>, key: K, fallback: V): V {
  let at = __map_find(m, key)
  if at >= 0 { m.__vals[at] } else { fallback }
}
/// Removes key and gives back its value, or None. Keeps the order of the rest; takes time in the size of the map.
fn Map.remove<K, V>(m: inout Map<K, V>, key: K): Option<V> {
  let at = __map_find(m, key)
  if at < 0 { return None }
  // the value goes out as its own copy, made before its slot is freed
  let out = Some(m.__vals[at])
  // in place: free the entry, move the later ones down one slot (no copies of keys or values),
  // and fix the index without hashing every key again
  __drop_val(m.__keys[at])
  __drop_val(m.__vals[at])
  __slot_remove(__ptr(m.__keys), at, __elem_size(m.__keys))
  __slot_remove(__ptr(m.__vals), at, __elem_size(m.__vals))
  if m.__index.len > 0 { __index_remove(&m, key, at) }
  out
}

/// Close the gap at item \`at\` of an array header \`a\` by moving the items after it down.
fn __slot_remove(a: int, at: int, es: int) {
  let n = __load32(a)
  let d = __load32(a + 8)
  __copy(d + at * es, d + (at + 1) * es, (n - at - 1) * es)
  __store32(a, n - 1)
}

/// The index after entry \`at\` (whose key is \`key\`) left: empty its slot, shift the probe chain
/// back over it (linear probing has no tombstones), and renumber the entries that moved down.
fn __index_remove<K, V>(m: inout Map<K, V>, key: K, at: int) {
  let mask = m.__index.len - 1
  var j = __mix(__hash_val(key)) & mask
  while m.__index[j] != at + 1 { j = (j + 1) & mask }
  m.__index[j] = 0
  var k = (j + 1) & mask
  while m.__index[k] != 0 {
    let e = m.__index[k]
    // e's key is at keys[e - 1] for e <= at, at keys[e - 2] for the entries that moved down
    let home = __mix(__hash_val(m.__keys[if e > at + 1 { e - 2 } else { e - 1 }])) & mask
    // move e back into the hole unless its home lies cyclically in (j, k]
    let stays = if j <= k { home > j && home <= k } else { home > j || home <= k }
    if !stays {
      m.__index[j] = e
      m.__index[k] = 0
      j = k
    }
    k = (k + 1) & mask
  }
  for i in 0..m.__index.len {
    if m.__index[i] > at + 1 { m.__index[i] -= 1 }
  }
}
/// Two maps are equal when they hold the same keys with equal values, in any order.
fn Map.equals<K, V>(a: Map<K, V>, b: Map<K, V>): bool {
  if a.__keys.len != b.__keys.len { return false }
  for i, k in a.__keys {
    let j = __map_find(b, k)
    if j < 0 { return false }
    if !__eq_val(a.__vals[i], b.__vals[j]) { return false }
  }
  true
}
/// Agrees with equals: the entries are combined in a way that ignores their order.
fn Map.hash<K, V>(m: Map<K, V>): int {
  var h = 0
  for i, k in m.__keys { h = h ^ __mix(__hash_val(k) ^ __mix(__hash_val(m.__vals[i]))) }
  h
}
/// A map holding these (key, value) pairs; a later pair replaces an earlier one with the same key.
fn mapOf<K, V>(pairs: (K, V)[]): Map<K, V> {
  var m: Map<K, V> = newMap()
  for p in pairs { m.set(p.0, p.1) }
  m
}

fn __map_to_str<K, V>(m: Map<K, V>): string {
  var out = "\{"
  for i, k in m.__keys {
    if i > 0 { out = out + ", " }
    out = out + __show(k) + ": " + __show(m.__vals[i])
  }
  out + "\}"
}
fn __map_keys_to_str<K, V>(m: Map<K, V>): string {
  var out = "\{"
  for i, k in m.__keys {
    if i > 0 { out = out + ", " }
    out = out + __show(k)
  }
  out + "\}"
}

/// A set of distinct values, in the order they were first added. Built on Map, so lookups hash.
type Set<T> = { __map: Map<T, bool> }

fn newSet<T>(): Set<T> {
  Set { __map: newMap() }
}
/// A set holding these values.
fn setOf<T>(xs: T[]): Set<T> {
  var s: Set<T> = newSet()
  for x in xs { s.add(x) }
  s
}
/// Two sets are equal when they hold the same values, in any order.
fn Set.equals<T>(a: Set<T>, b: Set<T>): bool {
  if a.len != b.len { return false }
  for x in a.__map.__keys { if !b.has(x) { return false } }
  true
}
/// Agrees with equals, whatever the order the values were added in.
fn Set.hash<T>(s: Set<T>): int {
  var h = 0
  for x in s.__map.__keys { h = h ^ __mix(__hash_val(x)) }
  h
}
/// Adds x; adding it again changes nothing.
fn Set.add<T>(s: inout Set<T>, x: T) {
  if !s.__map.has(x) { s.__map.set(x, true) }
}
fn Set.has<T>(s: Set<T>, x: T): bool => s.__map.has(x)
/// Removes x; gives whether it was there.
fn Set.remove<T>(s: inout Set<T>, x: T): bool => s.__map.remove(x).isSome()
/// The values in the order they were added (a new array).
fn Set.values<T>(s: Set<T>): T[] => s.__map.keys()
/// The values in both sets.
fn Set.union<T>(a: Set<T>, b: Set<T>): Set<T> {
  var out = a
  for x in b { out.add(x) }
  out
}
/// The values of a that are also in b.
fn Set.intersect<T>(a: Set<T>, b: Set<T>): Set<T> {
  var out: Set<T> = newSet()
  for x in a { if b.has(x) { out.add(x) } }
  out
}

// ── bytes ────────────────────────────────────────────────────────────────
// Binary data: any bytes, not only UTF-8 (a string is always valid UTF-8). Immutable, a value like
// a string; b.len counts bytes. Laid out like a string, so the host can hand over raw bytes.
type Bytes = { __s: string }

fn __bytes_raw(p: int): Bytes => Bytes { __s: __str(p) }
fn __bytes_new(n: int): int {
  let p = __alloc(4 + n)
  __store32(p, n)
  p
}

/// The UTF-8 bytes of a string.
fn string.bytes(s: string): Bytes => Bytes { __s: s }

/// Bytes from numbers 0..255; anything else panics.
fn bytesOf(xs: int[]): Bytes {
  let p = __bytes_new(xs.len)
  for i in 0..xs.len {
    let x = xs[i]
    if x < 0 || x > 255 { panic("bytesOf: {x} at index {i} is not a byte (0 to 255)") }
    __store8(p + 4 + i, x)
  }
  __bytes_raw(p)
}

/// The byte at i, 0..255.
fn Bytes.at(b: Bytes, i: int): int {
  if i < 0 || i >= b.__s.len { panic("at({i}) is out of range for bytes of length {b.__s.len}") }
  __load8(__ptr(b.__s) + 4 + i)
}

/// The bytes from \`from\` up to \`to\` (clamped).
fn Bytes.slice(b: Bytes, from: int, to: int): Bytes {
  let n = b.__s.len
  let a = max(0, min(from, n))
  let e = max(a, min(to, n))
  let p = __bytes_new(e - a)
  __copy(p + 4, __ptr(b.__s) + 4 + a, e - a)
  __bytes_raw(p)
}

/// These bytes followed by those.
fn Bytes.concat(a: Bytes, b: Bytes): Bytes {
  let la = a.__s.len
  let lb = b.__s.len
  let p = __bytes_new(la + lb)
  __copy(p + 4, __ptr(a.__s) + 4, la)
  __copy(p + 4 + la, __ptr(b.__s) + 4, lb)
  __bytes_raw(p)
}

/// Where \`byte\` first appears at or after \`from\`, or -1.
fn Bytes.indexOf(b: Bytes, byte: int, from: int): int {
  let p = __ptr(b.__s) + 4
  var i = max(0, from)
  while i < b.__s.len {
    if __load8(p + i) == byte { return i }
    i += 1
  }
  0 - 1
}

/// The bytes as numbers 0..255.
fn Bytes.toArray(b: Bytes): int[] {
  var out: int[] = []
  let p = __ptr(b.__s) + 4
  for i in 0..b.__s.len { out.push(__load8(p + i)) }
  out
}

/// The bytes as text, if they are valid UTF-8.
fn Bytes.text(b: Bytes): Result<string, string> {
  let p = __ptr(b.__s) + 4
  let n = b.__s.len
  var i = 0
  while i < n {
    let c = __load8(p + i)
    var more = 0
    var lo = 128
    var hi = 191
    if c < 128 { more = 0 }
    else if c >= 194 && c <= 223 { more = 1 }
    else if c >= 224 && c <= 239 {
      more = 2
      if c == 224 { lo = 160 }
      if c == 237 { hi = 159 }
    } else if c >= 240 && c <= 244 {
      more = 3
      if c == 240 { lo = 144 }
      if c == 244 { hi = 143 }
    } else { return Err("not UTF-8: byte {i} is {c}") }
    if i + more >= n { return Err("not UTF-8: the bytes end inside a character at byte {i}") }
    for k in 1..more + 1 {
      let d = __load8(p + i + k)
      let a = if k == 1 { lo } else { 128 }
      let z = if k == 1 { hi } else { 191 }
      if d < a || d > z { return Err("not UTF-8: byte {i + k} is {d}") }
    }
    i += more + 1
  }
  Ok(b.__s)
}

// At byte i of the n bytes at p: the length of the UTF-8 character there, or minus the number of bytes to
// replace with one U+FFFD (the "maximal subpart" of the WHATWG decoder, so the result is TextDecoder's).
fn __utf8_at(p: int, n: int, i: int): int {
  let c = __load8(p + i)
  if c < 128 { return 1 }
  var more = 0
  var lo = 128
  var hi = 191
  if c >= 194 && c <= 223 { more = 1 }
  else if c >= 224 && c <= 239 {
    more = 2
    if c == 224 { lo = 160 }
    if c == 237 { hi = 159 }
  } else if c >= 240 && c <= 244 {
    more = 3
    if c == 240 { lo = 144 }
    if c == 244 { hi = 143 }
  } else { return 0 - 1 }
  for k in 1..more + 1 {
    if i + k >= n { return 0 - k }
    let d = __load8(p + i + k)
    let a = if k == 1 { lo } else { 128 }
    let z = if k == 1 { hi } else { 191 }
    if d < a || d > z { return 0 - k }
  }
  more + 1
}

/// The bytes as text: each run of bytes that is not UTF-8 becomes U+FFFD, as TextDecoder does.
fn Bytes.textLossy(b: Bytes): string {
  let p = __ptr(b.__s) + 4
  let n = b.__s.len
  var i = 0
  var ok = true
  while i < n && ok {
    let k = __utf8_at(p, n, i)
    if k < 0 { ok = false } else { i += k }
  }
  if ok { return __copy_str(b.__s) }
  var parts: string[] = []
  var from = 0
  i = 0
  while i < n {
    let k = __utf8_at(p, n, i)
    if k > 0 { i += k } else {
      parts.push(b.slice(from, i).__s)
      parts.push("\u{fffd}")
      i -= k
      from = i
    }
  }
  parts.push(b.slice(from, n).__s)
  join(parts, "")
}

fn Bytes.show(b: Bytes): string => "bytes({b.__s.len}: {b.hex()})"

fn __hex_digit(d: int): int => if d < 10 { 48 + d } else { 87 + d }

/// Lower-case hex, two digits a byte.
fn Bytes.hex(b: Bytes): string {
  let n = b.__s.len
  let p = __alloc(4 + 2 * n)
  __store32(p, 2 * n)
  let src = __ptr(b.__s) + 4
  for i in 0..n {
    let x = __load8(src + i)
    __store8(p + 4 + 2 * i, __hex_digit(x.ushr(4)))
    __store8(p + 5 + 2 * i, __hex_digit(x & 15))
  }
  __str(p)
}

fn __hex_val(c: int): int {
  if c >= 48 && c <= 57 { return c - 48 }
  if c >= 97 && c <= 102 { return c - 87 }
  if c >= 65 && c <= 70 { return c - 55 }
  0 - 1
}

/// Bytes from hex text (either case, no separators).
fn hexBytes(s: string): Result<Bytes, string> {
  if s.len % 2 == 1 { return Err("hex text has an odd number of digits ({s.len})") }
  let p = __bytes_new(s.len / 2)
  for i in 0..s.len / 2 {
    let h = __hex_val(s.byteAt(2 * i))
    let l = __hex_val(s.byteAt(2 * i + 1))
    if h < 0 || l < 0 {
      __free(p)
      return Err("not a hex digit at {if h < 0 { 2 * i } else { 2 * i + 1 }}")
    }
    __store8(p + 4 + i, h * 16 + l)
  }
  Ok(__bytes_raw(p))
}

fn __b64_char(x: int): int {
  if x < 26 { return 65 + x }
  if x < 52 { return 71 + x }
  if x < 62 { return x - 4 }
  if x == 62 { 43 } else { 47 }
}

/// Standard base64 (RFC 4648, with = padding).
fn Bytes.base64(b: Bytes): string {
  let n = b.__s.len
  let m = (n + 2) / 3 * 4
  let p = __alloc(4 + m)
  __store32(p, m)
  let src = __ptr(b.__s) + 4
  let tab = __ptr("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/") + 4
  // whole groups of three bytes, four characters each, then the last one or two bytes with = padding
  let whole = n - n % 3
  var i = 0
  var o = p + 4
  while i < whole {
    let v = __load8(src + i).shl(16) | __load8(src + i + 1).shl(8) | __load8(src + i + 2)
    // the four characters in one store (the first in the lowest byte)
    __store32(o, __load8(tab + v.ushr(18)) | __load8(tab + (v.ushr(12) & 63)).shl(8) | __load8(tab + (v.ushr(6) & 63)).shl(16) | __load8(tab + (v & 63)).shl(24))
    i += 3
    o += 4
  }
  if i < n {
    let two = i + 1 < n
    let v = __load8(src + i).shl(16) | (if two { __load8(src + i + 1).shl(8) } else { 0 })
    __store8(o, __load8(tab + v.ushr(18)))
    __store8(o + 1, __load8(tab + (v.ushr(12) & 63)))
    __store8(o + 2, if two { __load8(tab + (v.ushr(6) & 63)) } else { 61 })
    __store8(o + 3, 61)
  }
  __str(p)
}

fn __b64_val(c: int): int {
  if c >= 65 && c <= 90 { return c - 65 }
  if c >= 97 && c <= 122 { return c - 71 }
  if c >= 48 && c <= 57 { return c + 4 }
  if c == 43 || c == 45 { return 62 }
  if c == 47 || c == 95 { return 63 }
  0 - 1
}

/// Bytes from base64 text: standard or URL-safe alphabet, padding optional, no whitespace.
fn base64Bytes(s: string): Result<Bytes, string> {
  var n = s.len
  let q = __ptr(s) + 4
  while n > 0 && __load8(q + n - 1) == 61 { n -= 1 }
  if n % 4 == 1 { return Err("base64 text has a bad length ({s.len})") }
  let p = __bytes_new(n * 3 / 4)
  // four characters at a time make three bytes; then the last two or three characters make one or two (and a
  // character that is not base64 is found and named there)
  var i = 0
  var o = p + 4
  let full = n - n % 4
  // long text: every byte's value in a table first (255: not base64), so a character is one load, not five tests
  if full >= 256 {
    let tv = __alloc(256)
    for c in 0..256 { __store8(tv + c, __b64_val(c) & 255) }
    while i < full {
      let a = __load8(tv + __load8(q + i))
      let b = __load8(tv + __load8(q + i + 1))
      let c = __load8(tv + __load8(q + i + 2))
      let d = __load8(tv + __load8(q + i + 3))
      // (a character that is not base64 is found again below, which names it)
      if (a | b | c | d) > 63 { break }
      let v = a.shl(18) | b.shl(12) | c.shl(6) | d
      __store8(o, v.ushr(16))
      __store8(o + 1, v.ushr(8) & 255)
      __store8(o + 2, v & 255)
      i += 4
      o += 3
    }
    __free(tv)
  }
  while i < full {
    let a = __b64_val(__load8(q + i))
    let b = __b64_val(__load8(q + i + 1))
    let c = __b64_val(__load8(q + i + 2))
    let d = __b64_val(__load8(q + i + 3))
    if (a | b | c | d) < 0 { break }
    let v = a.shl(18) | b.shl(12) | c.shl(6) | d
    __store8(o, v.ushr(16))
    __store8(o + 1, v.ushr(8) & 255)
    __store8(o + 2, v & 255)
    i += 4
    o += 3
  }
  while i < n {
    let k = min(4, n - i)
    var v = 0
    for j in 0..k {
      let x = __b64_val(__load8(q + i + j))
      if x < 0 {
        __free(p)
        return Err("not base64 at {i + j}")
      }
      v = v | x.shl(18 - 6 * j)
    }
    __store8(o, v.ushr(16))
    if k > 2 { __store8(o + 1, v.ushr(8) & 255) }
    if k > 3 { __store8(o + 2, v & 255) }
    i += k
    o += k - 1
  }
  Ok(__bytes_raw(p))
}

// ── json ─────────────────────────────────────────────────────────────────
// JSON as a value. Objects keep their keys in order, so text -> Json -> text is stable.
// stringify() writes what JavaScript's JSON.stringify writes (compact, same escapes and numbers).
/// Where parseJson is in its text (internal).
type JsonReader__ = { __s: string, __at: int, __err: string }
type Json = | Null | Bool(bool) | Num(float) | Str(string) | Arr(Json[]) | Obj((string, Json)[])

/// Read JSON text: exactly what JSON.parse accepts (RFC 8259). Err says where it went wrong.
/// A repeated key keeps its first place and its last value; a lone surrogate escape becomes U+FFFD.
fn parseJson(text: string): Result<Json, string> => __raw_parse_json(text)

/// JSON Lines (jsonlines.org): one JSON value per line; blank lines are skipped. Err names the line.
fn parseJsonl(text: string): Result<Json[], string> {
  var out: Json[] = []
  for line in __jsonl_lines(text)? { out.push(parseJson(line)?) }
  Ok(out)
}

/// Values as JSON Lines: each one's JSON text and a line break.
fn toJsonl(items: Json[]): string {
  var parts: string[] = []
  for j in items { parts.push(j.stringify() + "\n") }
  parts.join("")
}

// fromJson on the JavaScript host: Tin's own parser decides what is JSON (the same message on every host), then the host
// decodes the text into T (types[id]; the Result is types[rid]) as it decodes a typed agent reply, but strictly
fn __from_json<T>(text: string, id: int, rid: int): Result<T, string> {
  match parseJson(text) {
    Err(e) => return Err(e),
    Ok(_) => {}
  }
  __val(__host_json_decode(text, id, rid))
}

// The parser builds each value once and moves it into its parent (__raw: no implicit copies or frees,
// so every free here is written out). The first error is kept in r.__err; a value that fails is Null.
fn __raw_parse_json(text: string): Result<Json, string> {
  var r = JsonReader__ { __s: text, __at: 0, __err: "" }
  let v = __raw_json_value(&r)
  if r.__err.len == 0 {
    __json_space(&r)
    if r.__at < text.len {
      __drop_val(v)
      r.__err = __json_after(text, r.__at)
    }
  }
  let err = r.__err
  __free(__ptr(r))
  if err.len > 0 { return Err(err) }
  Ok(v)
}

fn __json_after(text: string, at: int): string => "JSON: unexpected '{text.charAt(at)}' after the value at byte {at}"

fn __json_space(r: inout JsonReader__) {
  let p = __ptr(r.__s) + 4
  let n = r.__s.len
  var i = r.__at
  while i < n {
    let c = __load8(p + i)
    if c != 32 && c != 10 && c != 13 && c != 9 { break }
    i += 1
  }
  r.__at = i
}

fn __json_msg(s: string, at: int, want: string): string {
  if at >= s.len { return "JSON: the text ends where {want} should be" }
  "JSON: expected {want} at byte {at}, found '{s.charAt(at)}'"
}

// keep the first error
fn __json_fail(r: inout JsonReader__, msg: string) {
  if r.__err.len == 0 { r.__err = msg }
}

fn __json_expect(r: inout JsonReader__, want: string) => __json_fail(&r, __json_msg(r.__s, r.__at, want))

fn __raw_json_value(r: inout JsonReader__): Json {
  __json_space(&r)
  if r.__at >= r.__s.len {
    __json_expect(&r, "a value")
    return Null
  }
  let c = r.__s.byteAt(r.__at)
  if c == 123 {
    r.__at += 1
    var fields: (string, Json)[] = []
    __json_space(&r)
    if r.__at < r.__s.len && r.__s.byteAt(r.__at) == 125 {
      r.__at += 1
      return Obj(fields)
    }
    // past 16 keys, the fields by their key's hash (see the repeat check below)
    var index: int[] = []
    while true {
      __json_space(&r)
      if r.__at >= r.__s.len || r.__s.byteAt(r.__at) != 34 {
        __json_expect(&r, "a key in quotes")
        __drop_val(fields)
        __drop_val(index)
        return Null
      }
      let k = __json_str(&r)
      if r.__err.len > 0 {
        __drop_val(fields)
        __drop_val(index)
        return Null
      }
      __json_space(&r)
      if r.__at >= r.__s.len || r.__s.byteAt(r.__at) != 58 {
        __json_expect(&r, "':'")
        __drop_val(k)
        __drop_val(fields)
        __drop_val(index)
        return Null
      }
      r.__at += 1
      let v = __raw_json_value(&r)
      if r.__err.len > 0 {
        __drop_val(k)
        __drop_val(fields)
        __drop_val(index)
        return Null
      }
      // a repeated key keeps its first place and takes the last value, as JSON.parse. Up to 16 keys a new one is
      // compared with the earlier ones; past that the index finds it (comparing with every earlier key is quadratic:
      // 50 million comparisons for an object of 10000 keys, which any request body could hold)
      var dup = 0 - 1
      if fields.len < 16 {
        for i in 0..fields.len { if fields[i].0 == k { dup = i } }
      } else { dup = __json_index_find(index, fields, k) }
      if dup >= 0 {
        __drop_val(fields[dup])
        fields[dup] = (k, v)
      } else {
        fields.push((k, v))
        if fields.len >= 16 { __json_index_put(&index, fields, fields.len - 1) }
      }
      __json_space(&r)
      if r.__at < r.__s.len && r.__s.byteAt(r.__at) == 44 { r.__at += 1 }
      else if r.__at < r.__s.len && r.__s.byteAt(r.__at) == 125 {
        r.__at += 1
        __drop_val(index)
        return Obj(fields)
      } else {
        __json_expect(&r, "',' or '}'")
        __drop_val(fields)
        __drop_val(index)
        return Null
      }
    }
  }
  if c == 91 {
    r.__at += 1
    var items: Json[] = []
    __json_space(&r)
    if r.__at < r.__s.len && r.__s.byteAt(r.__at) == 93 {
      r.__at += 1
      return Arr(items)
    }
    while true {
      let v = __raw_json_value(&r)
      if r.__err.len > 0 {
        __drop_val(items)
        return Null
      }
      items.push(v)
      __json_space(&r)
      if r.__at < r.__s.len && r.__s.byteAt(r.__at) == 44 { r.__at += 1 }
      else if r.__at < r.__s.len && r.__s.byteAt(r.__at) == 93 {
        r.__at += 1
        return Arr(items)
      } else {
        __json_expect(&r, "',' or ']'")
        __drop_val(items)
        return Null
      }
    }
  }
  if c == 34 {
    let s = __json_str(&r)
    if r.__err.len > 0 { return Null }
    return Str(s)
  }
  // (a number before the words: most values that are none of the above are numbers; each word only on its first byte)
  if c == 45 || (c >= 48 && c <= 57) { return __json_number(&r) }
  if c == 116 && __match_at(r.__s, "true", r.__at) {
    r.__at += 4
    return Bool(true)
  }
  if c == 102 && __match_at(r.__s, "false", r.__at) {
    r.__at += 5
    return Bool(false)
  }
  if c == 110 && __match_at(r.__s, "null", r.__at) {
    r.__at += 4
    return Null
  }
  __json_expect(&r, "a value")
  Null
}

// An object's fields by their key's hash, past its 16th (__raw_json_value): field + 1 in each used slot, a power of two
// long, at most half full. The field of key k, or -1.
fn __json_index_find(index: int[], fs: (string, Json)[], k: string): int {
  let mask = index.len - 1
  var j = __mix(__str_hash(k)) & mask
  while index[j] != 0 {
    if fs[index[j] - 1].0 == k { return index[j] - 1 }
    j = (j + 1) & mask
  }
  0 - 1
}
// field i (the last) into the index, which grows first when it would pass half full
fn __json_index_put(index: inout int[], fs: (string, Json)[], i: int) {
  if (i + 1) * 2 > index.len {
    var size = 64
    while size < (i + 1) * 4 { size = size * 2 }
    index = filled(size, 0)
    for f in 0..i { __json_index_at(&index, fs, f) }
  }
  __json_index_at(&index, fs, i)
}
fn __json_index_at(index: inout int[], fs: (string, Json)[], i: int) {
  let mask = index.len - 1
  var j = __mix(__str_hash(fs[i].0)) & mask
  while index[j] != 0 { j = (j + 1) & mask }
  index[j] = i + 1
}

// RFC 8259: -? (0 | [1-9][0-9]*) (. [0-9]+)? ([eE] [+-]? [0-9]+)?, as JSON.parse
fn __json_number(r: inout JsonReader__): Json {
  let from = r.__at
  if r.__s.byteAt(r.__at) == 45 { r.__at += 1 }
  let first = r.__at
  let digits = __json_digits(&r)
  if digits == 0 {
    __json_fail(&r, __json_msg(r.__s, first, "a digit"))
    return Null
  }
  if digits > 1 && r.__s.byteAt(first) == 48 {
    __json_fail(&r, "JSON: a number cannot start with 0 at byte {first}")
    return Null
  }
  if r.__at < r.__s.len && r.__s.byteAt(r.__at) == 46 {
    r.__at += 1
    if __json_digits(&r) == 0 {
      __json_expect(&r, "a digit after '.'")
      return Null
    }
  }
  if r.__at < r.__s.len && (r.__s.byteAt(r.__at) == 101 || r.__s.byteAt(r.__at) == 69) {
    r.__at += 1
    if r.__at < r.__s.len && (r.__s.byteAt(r.__at) == 43 || r.__s.byteAt(r.__at) == 45) { r.__at += 1 }
    if __json_digits(&r) == 0 {
      __json_expect(&r, "a digit in the exponent")
      return Null
    }
  }
  // most numbers: the value straight from the digits, when that is exact: at most 15 digits (a whole number below
  // 2^53), at most 22 of them after the point and no exponent, so the result is one division of two exact doubles,
  // rounded once, as JSON.parse rounds the text (Clinger's fast path); anything else is read by the host as before
  let q = __ptr(r.__s) + 4
  var mant = 0.0
  var nd = 0
  var frac = 0
  var simple = true
  var k = first
  while k < r.__at {
    let c = __load8(q + k)
    if c == 46 { frac = r.__at - k - 1 }
    else if c >= 48 && c <= 57 {
      mant = mant * 10.0 + float(c - 48)
      nd += 1
    } else { simple = false }
    k += 1
  }
  if simple && nd <= 15 && frac <= 22 {
    let v = if frac == 0 { mant } else { mant / __pow10(frac) }
    return Num(if from < first { -v } else { v })
  }
  let t = r.__s.slice(from, r.__at)
  match parseFloat(t) {
    Some(x) => Num(x),
    None => {
      __json_fail(&r, "JSON: '{t}' at byte {from} is not a number")
      Null
    }
  }
}

fn __json_digits(r: inout JsonReader__): int {
  let from = r.__at
  while r.__at < r.__s.len && r.__s.byteAt(r.__at) >= 48 && r.__s.byteAt(r.__at) <= 57 { r.__at += 1 }
  r.__at - from
}

fn __json_hex4(s: string, at: int): int {
  if at + 4 > s.len { return 0 - 1 }
  var v = 0
  for i in 0..4 {
    let d = __hex_val(s.byteAt(at + i))
    if d < 0 { return 0 - 1 }
    v = v * 16 + d
  }
  v
}

// a quoted string starting at the opening quote; at ends after the closing one ("" and r.__err on failure)
fn __json_str(r: inout JsonReader__): string {
  let start = r.__at
  // most strings have no escape: their bytes straight from the text, with no pieces to join
  let q = __ptr(r.__s) + 4
  var k = start + 1
  while k < r.__s.len {
    let b = __load8(q + k)
    if b == 34 {
      r.__at = k + 1
      return r.__s.slice(start + 1, k)
    }
    if b == 92 || b < 32 { break }
    k += 1
  }
  r.__at += 1
  var from = r.__at
  // the pieces around the escapes, joined once (adding each to a string copies the string every time)
  var parts: string[] = []
  while r.__at < r.__s.len {
    let c = r.__s.byteAt(r.__at)
    if c == 34 {
      let rest = r.__s.slice(from, r.__at)
      r.__at += 1
      if parts.len == 0 { return rest }
      parts.push(rest)
      return join(parts, "")
    }
    if c < 32 {
      __json_fail(&r, "JSON: a control character (byte {c}) inside a string at byte {r.__at}; write it as an escape")
      return ""
    }
    if c == 92 {
      if r.__at > from { parts.push(r.__s.slice(from, r.__at)) }
      if r.__at + 1 >= r.__s.len { break }
      let e = r.__s.byteAt(r.__at + 1)
      r.__at += 2
      if e == 110 { parts.push("\n") }
      else if e == 116 { parts.push("\t") }
      else if e == 114 { parts.push("\r") }
      else if e == 98 { parts.push(str(char(8))) }
      else if e == 102 { parts.push(str(char(12))) }
      else if e == 34 || e == 92 || e == 47 { parts.push(str(char(e))) }
      else if e == 117 {
        var u = __json_hex4(r.__s, r.__at)
        if u < 0 {
          __json_fail(&r, "JSON: bad \\u escape at byte {r.__at - 2}")
          return ""
        }
        r.__at += 4
        if u >= 55296 && u <= 56319 && r.__at + 6 <= r.__s.len && r.__s.byteAt(r.__at) == 92 && r.__s.byteAt(r.__at + 1) == 117 {
          let lo = __json_hex4(r.__s, r.__at + 2)
          if lo >= 56320 && lo <= 57343 {
            u = 65536 + (u - 55296) * 1024 + (lo - 56320)
            r.__at += 6
          }
        }
        // a lone surrogate cannot be UTF-8: it becomes U+FFFD, as TextDecoder does
        if u >= 55296 && u <= 57343 { u = 65533 }
        parts.push(str(char(u)))
      } else {
        __json_fail(&r, "JSON: unknown escape '\\{str(char(e))}' at byte {r.__at - 2}")
        return ""
      }
      from = r.__at
    } else { r.__at += 1 }
  }
  __json_fail(&r, "JSON: the string that starts at byte {start} never ends")
  ""
}

/// A string as a JSON string literal, quotes included.
fn jsonQuote(s: string): string => __raw_json_quote("", s)

fn __json_u00(c: int): string => "\\u00" + str(char(__hex_digit(c.ushr(4)))) + str(char(__hex_digit(c & 15)))

// out (given up) with s appended as a JSON string literal: unescaped runs are copied straight in
fn __raw_json_quote(out: string, s: string): string {
  var o = __raw_str_append(out, "\"")
  let p = __ptr(s) + 4
  var from = 0
  for i in 0..s.len {
    let c = __load8(p + i)
    if c < 32 || c == 34 || c == 92 {
      o = __raw_str_append_bytes(o, p + from, i - from)
      if c == 34 { o = __raw_str_append(o, "\\\"") }
      else if c == 92 { o = __raw_str_append(o, "\\\\") }
      else if c == 10 { o = __raw_str_append(o, "\\n") }
      else if c == 13 { o = __raw_str_append(o, "\\r") }
      else if c == 9 { o = __raw_str_append(o, "\\t") }
      else if c == 8 { o = __raw_str_append(o, "\\b") }
      else if c == 12 { o = __raw_str_append(o, "\\f") }
      else {
        let u = __json_u00(c)
        o = __raw_str_append(o, u)
        __drop_val(u)
      }
      from = i + 1
    }
  }
  o = __raw_str_append_bytes(o, p + from, s.len - from)
  __raw_str_append(o, "\"")
}

// 10^n for n from 0 to 22, each exact in a double
fn __pow10(n: int): float {
  var v = 1.0
  for i in 0..n { v = v * 10.0 }
  v
}

fn __json_num(x: float): string {
  if x != x || x - x != 0.0 { return "null" }
  // a whole number below 10^15 (most numbers in JSON): its digits straight from the integer, as JavaScript writes
  // them (-0 too: "0"), with no float formatting
  if x == floor(x) && x > -1e15 && x < 1e15 { return if x == 0.0 { "0" } else { __i64_to_str(i64(x)) } }
  let t = str(x)
  // JavaScript writes a whole number below 10^21 in full ("10000000000000000"), where str uses an exponent from 10^16
  let e = t.indexOf("e+")
  if e > 0 && x == floor(x) && x > -1e21 && x < 1e21 {
    let neg = t.startsWith("-")
    let digits = t.slice(if neg { 1 } else { 0 }, e).replace(".", "")
    let zeros = parseInt(t.slice(e + 2, t.len)).or(0) + 1 - digits.len
    return (if neg { "-" } else { "" }) + digits + "0".repeat(zeros)
  }
  if t.endsWith(".0") { t.slice(0, t.len - 2) } else { t }
}

// out (given up) with j's compact text appended
fn __raw_json_write(j: Json, out: string): string {
  var o = out
  match j {
    Null => o = __raw_str_append(o, "null"),
    Bool(b) => o = __raw_str_append(o, if b { "true" } else { "false" }),
    Num(x) => {
      // a whole number below 10^15 (as __json_num): its digits written straight into the text
      if x == floor(x) && x > -1e15 && x < 1e15 { o = __raw_str_append_i64(o, i64(x)) } else {
        let t = __json_num(x)
        o = __raw_str_append(o, t)
        __drop_val(t)
      }
    }
    Str(s) => o = __raw_json_quote(o, s),
    Arr(xs) => {
      o = __raw_str_append(o, "[")
      for i in 0..xs.len {
        if i > 0 { o = __raw_str_append(o, ",") }
        o = __raw_json_write(xs[i], o)
      }
      o = __raw_str_append(o, "]")
    }
    Obj(fs) => {
      o = __raw_str_append(o, "\{")
      for i in 0..fs.len {
        if i > 0 { o = __raw_str_append(o, ",") }
        o = __raw_json_quote(o, fs[i].0)
        o = __raw_str_append(o, ":")
        o = __raw_json_write(fs[i].1, o)
      }
      o = __raw_str_append(o, "}")
    }
  }
  o
}

/// Compact JSON text, the same text JavaScript's JSON.stringify gives.
fn Json.stringify(j: Json): string => __raw_json_text(j)

// Json.stringify's writer: the text grows in one block of its own (__p: a string's block, its length word written at the
// end), __n bytes written, room for __cap. A piece goes straight in: appending each to a string checked, every time,
// whether another value held it and how big its block was (more than half of what stringify cost).
type JsonWriter__ = { __p: int, __n: int, __cap: int }
fn __raw_json_text(j: Json): string {
  let p = __alloc(256)
  var w = JsonWriter__ { __p: p, __n: 0, __cap: __rotl(1, __load32(p - 8)) - 12 }
  __raw_json_put(j, &w)
  let q = w.__p
  __store32(q, w.__n)
  __free(__ptr(w))
  __str(q)
}
fn __raw_jw_room(w: inout JsonWriter__, k: int) {
  if w.__n + k <= w.__cap { return }
  var c = (w.__cap + 12) * 2
  while c - 12 < w.__n + k { c = c * 2 }
  let q = __alloc(c - 8)
  __copy(q + 4, w.__p + 4, w.__n)
  __free(w.__p)
  w.__p = q
  w.__cap = __rotl(1, __load32(q - 8)) - 12
}
fn __raw_jw_byte(w: inout JsonWriter__, b: int) {
  if w.__n >= w.__cap { __raw_jw_room(&w, 1) }
  __store8(w.__p + 4 + w.__n, b)
  w.__n += 1
}
fn __raw_jw_bytes(w: inout JsonWriter__, from: int, k: int) {
  if w.__n + k > w.__cap { __raw_jw_room(&w, k) }
  let to = w.__p + 4 + w.__n
  // a key, a short value, punctuation: in place (memory.copy is a libc call natively)
  if k <= 16 { for t in 0..k { __store8(to + t, __load8(from + t)) } } else { __copy(to, from, k) }
  w.__n += k
}
fn __raw_jw_quote(w: inout JsonWriter__, s: string) {
  __raw_jw_byte(&w, 34)
  let q = __ptr(s) + 4
  let n = s.len
  var from = 0
  var i = 0
  while i < n {
    // eight bytes at a time while none is below 32, a quote or a backslash (__find's test: a byte's top bit set by
    // the subtraction, and not by the byte itself)
    while i + 8 <= n {
      let x = __load64(q + i)
      let y = x ^ 2459565876494606882
      let z = x ^ 6655295901103053916
      let hit = (__add_wrap64(x, -2314885530818453536) & (x ^ -1)) | (__add_wrap64(y, -72340172838076673) & (y ^ -1)) | (__add_wrap64(z, -72340172838076673) & (z ^ -1))
      if (hit & -9187201950435737472) != 0 { break }
      i += 8
    }
    if i >= n { break }
    let c = __load8(q + i)
    if c < 32 || c == 34 || c == 92 {
      if i > from { __raw_jw_bytes(&w, q + from, i - from) }
      let e = if c == 34 { "\\\"" } else if c == 92 { "\\\\" } else if c == 10 { "\\n" } else if c == 13 { "\\r" } else if c == 9 { "\\t" } else if c == 8 { "\\b" } else if c == 12 { "\\f" } else { "" }
      if e.len > 0 { __raw_jw_bytes(&w, __ptr(e) + 4, e.len) } else {
        let u = __json_u00(c)
        __raw_jw_bytes(&w, __ptr(u) + 4, u.len)
        __drop_val(u)
      }
      from = i + 1
    }
    i += 1
  }
  if n > from { __raw_jw_bytes(&w, q + from, n - from) }
  __raw_jw_byte(&w, 34)
}
fn __raw_json_put(j: Json, w: inout JsonWriter__) {
  match j {
    Null => __raw_jw_bytes(&w, __ptr("null") + 4, 4),
    Bool(b) => if b { __raw_jw_bytes(&w, __ptr("true") + 4, 4) } else { __raw_jw_bytes(&w, __ptr("false") + 4, 5) },
    Num(x) => {
      // a whole number below 10^15 (as __json_num): its digits written in place, from the last
      if x == floor(x) && x > -1e15 && x < 1e15 {
        let v0 = i64(x)
        var v = if v0 < 0 { v0 } else { 0 - v0 }
        var k = if v0 < 0 { 1 } else { 0 }
        var t = v
        while t != 0 {
          k += 1
          t = t / 10
        }
        if v0 == 0 { k = 1 }
        __raw_jw_room(&w, k)
        let start = w.__p + 4 + w.__n
        var at = start + k
        if v0 == 0 { __store8(start, 48) }
        while v != 0 {
          at -= 1
          __store8(at, 48 - int(v % 10))
          v = v / 10
        }
        if v0 < 0 { __store8(start, 45) }
        w.__n += k
      } else {
        let t = __json_num(x)
        __raw_jw_bytes(&w, __ptr(t) + 4, t.len)
        __drop_val(t)
      }
    }
    Str(s) => __raw_jw_quote(&w, s),
    Arr(xs) => {
      __raw_jw_byte(&w, 91)
      for i in 0..xs.len {
        if i > 0 { __raw_jw_byte(&w, 44) }
        __raw_json_put(xs[i], &w)
      }
      __raw_jw_byte(&w, 93)
    }
    Obj(fs) => {
      __raw_jw_byte(&w, 123)
      for i in 0..fs.len {
        if i > 0 { __raw_jw_byte(&w, 44) }
        __raw_jw_quote(&w, fs[i].0)
        __raw_jw_byte(&w, 58)
        __raw_json_put(fs[i].1, &w)
      }
      __raw_jw_byte(&w, 125)
    }
  }
}

fn Json.show(j: Json): string => j.stringify()

// toJson(x) (src/checker.ts jsonText): the pieces of a value's JSON text, the shape a tool's result is written in
fn __json_quote(s: string): string => __raw_json_quote("", s)
fn __json_char(c: char): string => __raw_json_quote("", str(c))
fn __json_i64(x: i64): string => "\"{x}\""
fn __arr_to_json<T>(xs: T[]): string {
  var out = "["
  var first = true
  for x in xs {
    if !first { out = out + "," }
    first = false
    out = out + __json_text(x)
  }
  out + "]"
}
// a Map with string keys is an object; any other is a list of [key, value] pairs; a Set is the list of its values
fn __map_to_json<K, V>(m: Map<K, V>): string {
  var out = "\{"
  for i, k in m.__keys {
    if i > 0 { out = out + "," }
    out = out + __json_text(k) + ":" + __json_text(m.__vals[i])
  }
  out + "}"
}
fn __map_to_json_pairs<K, V>(m: Map<K, V>): string {
  var out = "["
  for i, k in m.__keys {
    if i > 0 { out = out + "," }
    out = out + "[" + __json_text(k) + "," + __json_text(m.__vals[i]) + "]"
  }
  out + "]"
}
fn __set_to_json<K, V>(m: Map<K, V>): string {
  var out = "["
  for i, k in m.__keys {
    if i > 0 { out = out + "," }
    out = out + __json_text(k)
  }
  out + "]"
}

/// An object's field, or Null when there is none (or this is not an object): j.field("a").field("b").
fn Json.field(j: Json, name: string): Json {
  match j {
    Obj(fs) => {
      // an Obj built by hand may repeat a key: the last one wins, as in JSON.parse
      var i = fs.len - 1
      while i >= 0 {
        if fs[i].0 == name { return fs[i].1 }
        i -= 1
      }
      Null
    }
    _ => Null,
  }
}

/// Whether an object has this field.
fn Json.has(j: Json, name: string): bool {
  match j {
    Obj(fs) => any(fs, (f) => f.0 == name),
    _ => false,
  }
}

/// An array's item i, or Null.
fn Json.item(j: Json, i: int): Json {
  match j {
    Arr(xs) => if i >= 0 && i < xs.len { xs[i] } else { Null },
    _ => Null,
  }
}

/// An array's items ([] for anything else).
fn Json.items(j: Json): Json[] {
  match j {
    Arr(xs) => xs,
    _ => [],
  }
}

/// An object's fields in order ([] for anything else).
fn Json.entries(j: Json): (string, Json)[] {
  match j {
    Obj(fs) => fs,
    _ => [],
  }
}

/// The same object with this field set (replaced in place, or added at the end).
fn Json.with(j: Json, name: string, value: Json): Json {
  var fs = j.entries()
  for i in 0..fs.len {
    if fs[i].0 == name {
      fs[i] = (name, value)
      return Obj(fs)
    }
  }
  fs.push((name, value))
  Obj(fs)
}

fn Json.asStr(j: Json): Option<string> => match j { Str(s) => Some(s), _ => None }
fn Json.asNum(j: Json): Option<float> => match j { Num(x) => Some(x), _ => None }
fn Json.asBool(j: Json): Option<bool> => match j { Bool(b) => Some(b), _ => None }
/// A number that is a whole int.
fn Json.asInt(j: Json): Option<int> {
  match j {
    Num(x) => if x == floor(x) && x >= -2147483648.0 && x <= 2147483647.0 { Some(int(x)) } else { None },
    _ => None,
  }
}
fn Json.isNull(j: Json): bool => match j { Null => true, _ => false }

// The compiler calls these where a program only looks at a part of a Json (src/checker.ts, "Json reads"): the answers
// of j.items().len, j.field("k").items().len and j.field("k").asInt(), without copying the part first.
fn __json_len(j: Json): int => match j { Arr(xs) => xs.len, _ => 0 }
fn __json_entry_count(j: Json): int => match j { Obj(fs) => fs.len, _ => 0 }
// where an object's field is (the last of a repeated key, as in Json.field), or -1
fn __json_find(fs: (string, Json)[], name: string): int {
  var i = fs.len - 1
  while i >= 0 {
    if fs[i].0 == name { return i }
    i -= 1
  }
  0 - 1
}
fn __json_field_len(j: Json, name: string): int {
  match j {
    Obj(fs) => {
      let i = __json_find(fs, name)
      if i < 0 { 0 } else { __json_len(fs[i].1) }
    }
    _ => 0,
  }
}
fn __json_field_entry_count(j: Json, name: string): int {
  match j {
    Obj(fs) => {
      let i = __json_find(fs, name)
      if i < 0 { 0 } else { __json_entry_count(fs[i].1) }
    }
    _ => 0,
  }
}
// j.field("k").asInt().or(d) and the others with a literal default (src/checker.ts "Json reads"): the value, or d
fn __json_field_bool_or(j: Json, name: string, d: bool): bool {
  match j {
    Obj(fs) => {
      let i = __json_find(fs, name)
      if i < 0 { d } else { match fs[i].1 { Bool(b) => b, _ => d } }
    }
    _ => d,
  }
}
fn __json_field_int_or(j: Json, name: string, d: int): int {
  match j {
    Obj(fs) => {
      let i = __json_find(fs, name)
      if i < 0 { d } else {
        match fs[i].1 {
          Num(x) => if x == floor(x) && x >= -2147483648.0 && x <= 2147483647.0 { int(x) } else { d },
          _ => d,
        }
      }
    }
    _ => d,
  }
}
fn __json_field_num_or(j: Json, name: string, d: float): float {
  match j {
    Obj(fs) => {
      let i = __json_find(fs, name)
      if i < 0 { d } else { match fs[i].1 { Num(x) => x, _ => d } }
    }
    _ => d,
  }
}
fn __json_field_str_or(j: Json, name: string, d: string): string {
  match j {
    Obj(fs) => {
      let i = __json_find(fs, name)
      if i < 0 { d } else { match fs[i].1 { Str(s) => s, _ => d } }
    }
    _ => d,
  }
}
fn __json_field_bool(j: Json, name: string): Option<bool> {
  match j {
    Obj(fs) => {
      let i = __json_find(fs, name)
      if i < 0 { None } else { fs[i].1.asBool() }
    }
    _ => None,
  }
}
fn __json_field_int(j: Json, name: string): Option<int> {
  match j {
    Obj(fs) => {
      let i = __json_find(fs, name)
      if i < 0 { None } else { fs[i].1.asInt() }
    }
    _ => None,
  }
}
fn __json_field_num(j: Json, name: string): Option<float> {
  match j {
    Obj(fs) => {
      let i = __json_find(fs, name)
      if i < 0 { None } else { fs[i].1.asNum() }
    }
    _ => None,
  }
}
fn __json_field_str(j: Json, name: string): Option<string> {
  match j {
    Obj(fs) => {
      let i = __json_find(fs, name)
      if i < 0 { None } else { fs[i].1.asStr() }
    }
    _ => None,
  }
}

// ── runtime support: TOML read into a Json value (std/toml, fromToml) ──
// toml-test 1.0.0: 716 of 717 files as the suite expects; the one left is an integer beyond 2^53, which is an Err here
// because a Json number is a float. Dates and times are kept as their text. Every name is internal (__toml_*).

type TomlP__ = { s: string, at: int, line: int, lineAt: int }
type TomlAct__ = | TomlSet__(Json) | TomlTable__ | TomlAppend__

fn __toml_err(p: TomlP__, msg: string): string => "TOML: line {p.line}, column {p.at - p.lineAt + 1}: {msg}"
fn __toml_peek(p: TomlP__): int => if p.at < p.s.len { p.s.byteAt(p.at) } else { 0 - 1 }
fn __toml_peek2(p: TomlP__, k: int): int => if p.at + k < p.s.len { p.s.byteAt(p.at + k) } else { 0 - 1 }
fn __toml_ws(p: inout TomlP__) {
  while p.at < p.s.len && (p.s.byteAt(p.at) == 32 || p.s.byteAt(p.at) == 9) { p.at += 1 }
}
fn __toml_newline(p: inout TomlP__) {
  p.line += 1
  p.lineAt = p.at
}
// a comment (if any) and the end of the line (or of the text)
fn __toml_eol(p: inout TomlP__): Result<bool, string> {
  __toml_ws(&p)
  if __toml_peek(p) == 35 {
    while p.at < p.s.len && p.s.byteAt(p.at) != 10 {
      let c = p.s.byteAt(p.at)
      if (c < 32 && c != 9 && !(c == 13 && __toml_peek2(p, 1) == 10)) || c == 127 { return Err(__toml_err(p, "a control character in a comment")) }
      p.at += 1
    }
  }
  if p.at >= p.s.len { return Ok(true) }
  let c = p.s.byteAt(p.at)
  if c == 13 && __toml_peek2(p, 1) == 10 { p.at += 1 }
  if __toml_peek(p) == 10 {
    p.at += 1
    __toml_newline(&p)
    return Ok(true)
  }
  Err(__toml_err(p, "expected the end of the line, found '{p.s.charAt(p.at)}'"))
}
// spaces, comments and line breaks (inside arrays)
fn __toml_wscnl(p: inout TomlP__): Result<bool, string> {
  while true {
    __toml_ws(&p)
    let c = __toml_peek(p)
    if c == 35 || c == 10 || (c == 13 && __toml_peek2(p, 1) == 10) { __toml_eol(&p)? } else { break }
  }
  Ok(true)
}
fn __toml_bare(c: int): bool => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 95 || c == 45

fn __toml_hex(c: int): int {
  if c >= 48 && c <= 57 { return c - 48 }
  if c >= 97 && c <= 102 { return c - 87 }
  if c >= 65 && c <= 70 { return c - 55 }
  0 - 1
}

// a basic string's escape at p.at (after the backslash)
fn __toml_escape(p: inout TomlP__): Result<string, string> {
  let c = __toml_peek(p)
  p.at += 1
  if c == 98 { return Ok("\u{8}") }
  if c == 116 { return Ok("\t") }
  if c == 110 { return Ok("\n") }
  if c == 102 { return Ok("\u{c}") }
  if c == 114 { return Ok("\r") }
  if c == 101 { return Ok("\u{1b}") }
  if c == 34 { return Ok("\"") }
  if c == 92 { return Ok("\\") }
  if c == 117 || c == 85 {
    let n = if c == 117 { 4 } else { 8 }
    var v = 0
    for k in 0..n {
      let h = __toml_hex(__toml_peek(p))
      if h < 0 { return Err(__toml_err(p, "\\{if c == 117 { "u" } else { "U" }} needs {n} hex digits")) }
      if v > 16777215 { return Err(__toml_err(p, "a \\U escape beyond U+10FFFF")) }
      v = v * 16 + h
      p.at += 1
    }
    if v > 1114111 || (v >= 55296 && v <= 57343) { return Err(__toml_err(p, "\\u{v:x} is not a Unicode scalar value")) }
    return Ok(fromChars([char(v)]))
  }
  p.at -= 1
  Err(__toml_err(p, "unknown escape '\\{p.s.charAt(p.at)}'"))
}

fn __toml_dig(p: TomlP__, k: int): bool => __toml_peek2(p, k) >= 48 && __toml_peek2(p, k) <= 57
fn __toml_ctl(c: int): bool => (c < 32 && c != 9) || c == 127

// a string at p.at (", ', """ or '''); p.at moves past it
fn __toml_string(p: inout TomlP__): Result<string, string> {
  let q = __toml_peek(p)
  let multi = __toml_peek2(p, 1) == q && __toml_peek2(p, 2) == q
  var parts: string[] = []
  if multi {
    p.at += 3
    // a line break right after the opening quotes is trimmed
    if __toml_peek(p) == 13 && __toml_peek2(p, 1) == 10 { p.at += 1 }
    if __toml_peek(p) == 10 {
      p.at += 1
      __toml_newline(&p)
    }
    var from = p.at
    while true {
      if p.at >= p.s.len { return Err(__toml_err(p, "a multi-line string is not closed")) }
      let c = p.s.byteAt(p.at)
      if c == q && __toml_peek2(p, 1) == q && __toml_peek2(p, 2) == q {
        // up to two more quotes belong to the string: """a"""" is a"
        var extra = 0
        while extra < 2 && __toml_peek2(p, 3 + extra) == q { extra += 1 }
        parts.push(p.s.slice(from, p.at + extra))
        p.at += 3 + extra
        break
      }
      if c == 92 && q == 34 {
        parts.push(p.s.slice(from, p.at))
        p.at += 1
        // a line-ending backslash: drop the break and the whitespace after it
        var k = p.at
        while k < p.s.len && (p.s.byteAt(k) == 32 || p.s.byteAt(k) == 9) { k += 1 }
        if k < p.s.len && (p.s.byteAt(k) == 10 || (p.s.byteAt(k) == 13 && k + 1 < p.s.len && p.s.byteAt(k + 1) == 10)) {
          p.at = k
          while p.at < p.s.len {
            let d = p.s.byteAt(p.at)
            if d == 32 || d == 9 { p.at += 1 }
            else if d == 13 && __toml_peek2(p, 1) == 10 { p.at += 1 }
            else if d == 10 {
              p.at += 1
              __toml_newline(&p)
            } else { break }
          }
        } else { parts.push(__toml_escape(&p)?) }
        from = p.at
        continue
      }
      if c == 10 {
        p.at += 1
        __toml_newline(&p)
        continue
      }
      if c == 13 && __toml_peek2(p, 1) == 10 {
        p.at += 1
        continue
      }
      if __toml_ctl(c) { return Err(__toml_err(p, "a control character in a string")) }
      p.at += 1
    }
    return Ok(parts.join(""))
  }
  p.at += 1
  var from = p.at
  while true {
    if p.at >= p.s.len || p.s.byteAt(p.at) == 10 { return Err(__toml_err(p, "a string is not closed on its line")) }
    let c = p.s.byteAt(p.at)
    if c == q {
      parts.push(p.s.slice(from, p.at))
      p.at += 1
      break
    }
    if c == 92 && q == 34 {
      parts.push(p.s.slice(from, p.at))
      p.at += 1
      parts.push(__toml_escape(&p)?)
      from = p.at
      continue
    }
    if __toml_ctl(c) { return Err(__toml_err(p, "a control character in a string")) }
    p.at += 1
  }
  Ok(parts.join(""))
}

// a key: bare or quoted parts joined by dots
fn __toml_key(p: inout TomlP__): Result<string[], string> {
  var keys: string[] = []
  while true {
    __toml_ws(&p)
    let c = __toml_peek(p)
    if c == 34 || c == 39 {
      if __toml_peek2(p, 1) == c && __toml_peek2(p, 2) == c { return Err(__toml_err(p, "a key cannot be a multi-line string")) }
      keys.push(__toml_string(&p)?)
    } else if __toml_bare(c) {
      let from = p.at
      while p.at < p.s.len && __toml_bare(p.s.byteAt(p.at)) { p.at += 1 }
      keys.push(p.s.slice(from, p.at))
    } else { return Err(__toml_err(p, if c < 0 { "expected a key at the end of the text" } else { "expected a key, found '{p.s.charAt(p.at)}'" })) }
    __toml_ws(&p)
    if __toml_peek(p) != 46 { break }
    p.at += 1
  }
  Ok(keys)
}

fn __toml_digits(s: string, base: int): bool {
  // digits of the base with single underscores between them
  if s.len == 0 || s.byteAt(0) == 95 || s.byteAt(s.len - 1) == 95 { return false }
  for i in 0..s.len {
    let c = s.byteAt(i)
    if c == 95 {
      if s.byteAt(i - 1) == 95 { return false }
      continue
    }
    let v = __toml_hex(c)
    if v < 0 || v >= base { return false }
  }
  true
}

fn __toml_number(p: inout TomlP__): Result<Json, string> {
  let from = p.at
  while p.at < p.s.len {
    let c = p.s.byteAt(p.at)
    if __toml_bare(c) || c == 43 || c == 46 { p.at += 1 } else { break }
  }
  let t = p.s.slice(from, p.at)
  let bad: Result<Json, string> = Err(__toml_err(p, "'{t}' is not a TOML value"))
  let sign = if t.len > 0 && (t.byteAt(0) == 43 || t.byteAt(0) == 45) { 1 } else { 0 }
  let body = t.slice(sign, t.len)
  let neg = sign == 1 && t.byteAt(0) == 45
  if body == "inf" { return Ok(Num(if neg { 0.0 - 1.0 / 0.0 } else { 1.0 / 0.0 })) }
  if body == "nan" { return Ok(Num(0.0 / 0.0)) }
  if body.len > 2 && body.byteAt(0) == 48 && (body.byteAt(1) == 120 || body.byteAt(1) == 111 || body.byteAt(1) == 98) {
    if sign == 1 { return bad }
    let base = if body.byteAt(1) == 120 { 16 } else if body.byteAt(1) == 111 { 8 } else { 2 }
    let ds = body.slice(2, body.len)
    if !__toml_digits(ds, base) { return bad }
    var v: i64 = 0
    for i in 0..ds.len {
      let c = ds.byteAt(i)
      if c != 95 {
        let d = i64(__toml_hex(c))
        if v > (i64(9007199254740991) - d) / i64(base) { return Err(__toml_err(p, "{t} is beyond 2^53: Tin reads TOML numbers as floats, which hold integers exactly up to 9007199254740991")) }
        v = v * i64(base) + d
      }
    }
    return Ok(Num(float(v)))
  }
  // decimal integer or float: [int][.frac][e[+-]exp]
  var ip = body
  var frac = ""
  var hasFrac = false
  var ex = ""
  var hasExp = false
  let e1 = body.indexOf("e")
  let e2 = body.indexOf("E")
  let e = if e1 >= 0 { e1 } else { e2 }
  if e >= 0 {
    hasExp = true
    ex = body.slice(e + 1, body.len)
    ip = body.slice(0, e)
  }
  let dot = ip.indexOf(".")
  if dot >= 0 {
    hasFrac = true
    frac = ip.slice(dot + 1, ip.len)
    ip = ip.slice(0, dot)
  }
  if !__toml_digits(ip, 10) { return bad }
  if ip.len > 1 && ip.byteAt(0) == 48 { return Err(__toml_err(p, "'{t}': a leading zero")) }
  if hasFrac && !__toml_digits(frac, 10) { return bad }
  if hasExp {
    let es = if ex.len > 0 && (ex.byteAt(0) == 43 || ex.byteAt(0) == 45) { ex.slice(1, ex.len) } else { ex }
    if !__toml_digits(es, 10) { return bad }
  }
  let clean = t.replace("_", "")
  if !hasFrac && !hasExp {
    var v: i64 = 0
    for i in sign..clean.len {
      let d = i64(clean.byteAt(i) - 48)
      if v > (i64(9007199254740991) - d) / i64(10) { return Err(__toml_err(p, "{t} is beyond 2^53: Tin reads TOML numbers as floats, which hold integers exactly up to 9007199254740991")) }
      v = v * i64(10) + d
    }
    return Ok(Num(if neg { 0.0 - float(v) } else { float(v) }))
  }
  match parseFloat(clean) {
    Some(x) => Ok(Num(x)),
    None => bad,
  }
}

// a date, time or date-time, kept as its text
fn __toml_dt(p: inout TomlP__): Result<Json, string> {
  let from = p.at
  while p.at < p.s.len {
    let c = p.s.byteAt(p.at)
    let digitAfterSpace = c == 32 && p.at - from == 10 && p.at + 1 < p.s.len && p.s.byteAt(p.at + 1) >= 48 && p.s.byteAt(p.at + 1) <= 57
    if (c >= 48 && c <= 57) || c == 45 || c == 58 || c == 46 || c == 43 || c == 84 || c == 116 || c == 90 || c == 122 || digitAfterSpace { p.at += 1 } else { break }
  }
  let t = p.s.slice(from, p.at)
  let shape = __toml_dt_ok(t)
  if !shape { return Err(__toml_err(p, "'{t}' is not a TOML date or time")) }
  Ok(Str(t))
}
fn __toml_dd(t: string, at: int, n: int, hi: int): bool {
  if at + n > t.len { return false }
  var v = 0
  for i in at..at + n {
    let c = t.byteAt(i)
    if c < 48 || c > 57 { return false }
    v = v * 10 + c - 48
  }
  v <= hi
}
fn __toml_time_ok(t: string, at: int): int {
  // hh:mm:ss[.frac] → where it ends, or -1
  if !(__toml_dd(t, at, 2, 23) && t.slice(at + 2, at + 3) == ":" && __toml_dd(t, at + 3, 2, 59) && t.slice(at + 5, at + 6) == ":" && __toml_dd(t, at + 6, 2, 60)) { return 0 - 1 }
  var k = at + 8
  if k < t.len && t.byteAt(k) == 46 {
    k += 1
    let f = k
    while k < t.len && t.byteAt(k) >= 48 && t.byteAt(k) <= 57 { k += 1 }
    if k == f { return 0 - 1 }
  }
  k
}
fn __toml_dt_ok(t: string): bool {
  if t.len >= 8 && t.byteAt(2) == 58 { return __toml_time_ok(t, 0) == t.len }
  if !(__toml_dd(t, 0, 4, 9999) && t.slice(4, 5) == "-" && __toml_dd(t, 5, 2, 12) && t.slice(7, 8) == "-" && __toml_dd(t, 8, 2, 31)) { return false }
  let y = int(parseFloat(t.slice(0, 4)).or(0.0))
  let m = int(parseFloat(t.slice(5, 7)).or(0.0))
  let d = int(parseFloat(t.slice(8, 10)).or(0.0))
  let dim = if m == 2 { if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 { 29 } else { 28 } } else if m == 4 || m == 6 || m == 9 || m == 11 { 30 } else { 31 }
  if m < 1 || d < 1 || d > dim { return false }
  if t.len == 10 { return true }
  let sep = t.byteAt(10)
  if sep != 84 && sep != 116 && sep != 32 { return false }
  let k = __toml_time_ok(t, 11)
  if k < 0 { return false }
  if k == t.len { return true }
  let z = t.byteAt(k)
  if (z == 90 || z == 122) && k + 1 == t.len { return true }
  (z == 43 || z == 45) && k + 6 == t.len && __toml_dd(t, k + 1, 2, 23) && t.slice(k + 3, k + 4) == ":" && __toml_dd(t, k + 4, 2, 59)
}

fn __toml_value(p: inout TomlP__): Result<Json, string> {
  let c = __toml_peek(p)
  if c == 34 || c == 39 { return Ok(Str(__toml_string(&p)?)) }
  if c == 91 {
    p.at += 1
    var xs: Json[] = []
    while true {
      __toml_wscnl(&p)?
      if __toml_peek(p) == 93 {
        p.at += 1
        break
      }
      xs.push(__toml_value(&p)?)
      __toml_wscnl(&p)?
      let d = __toml_peek(p)
      if d == 44 { p.at += 1 }
      else if d == 93 {
        p.at += 1
        break
      } else { return Err(__toml_err(p, if d < 0 { "an array is not closed" } else { "expected ',' or ']' in an array, found '{p.s.charAt(p.at)}'" })) }
    }
    return Ok(Arr(xs))
  }
  if c == 123 {
    p.at += 1
    var t = Obj([])
    var kinds: Map<string, string> = newMap()
    __toml_ws(&p)
    if __toml_peek(p) == 125 {
      p.at += 1
      return Ok(t)
    }
    while true {
      let keys = __toml_key(&p)?
      __toml_ws(&p)
      if __toml_peek(p) != 61 { return Err(__toml_err(p, "expected '=' after a key")) }
      p.at += 1
      __toml_ws(&p)
      let v = __toml_value(&p)?
      t = __toml_insert(p, t, &kinds, "", keys, v)?
      __toml_ws(&p)
      let d = __toml_peek(p)
      if d == 44 {
        p.at += 1
        __toml_ws(&p)
        if __toml_peek(p) == 125 { return Err(__toml_err(p, "a trailing comma in an inline table")) }
      } else if d == 125 {
        p.at += 1
        break
      } else { return Err(__toml_err(p, if d == 10 || d == 13 { "an inline table must be on one line" } else if d < 0 { "an inline table is not closed" } else { "expected ',' or '}' in an inline table, found '{p.s.charAt(p.at)}'" })) }
    }
    return Ok(t)
  }
  if c == 116 && p.s.slice(p.at, p.at + 4) == "true" && !__toml_bare(__toml_peek2(p, 4)) {
    p.at += 4
    return Ok(Bool(true))
  }
  if c == 102 && p.s.slice(p.at, p.at + 5) == "false" && !__toml_bare(__toml_peek2(p, 5)) {
    p.at += 5
    return Ok(Bool(false))
  }
  // a date or a time starts with 4 digits and '-', or 2 digits and ':'
  if __toml_dig(p, 0) && __toml_dig(p, 1) && ((__toml_dig(p, 2) && __toml_dig(p, 3) && __toml_peek2(p, 4) == 45) || __toml_peek2(p, 2) == 58) { return __toml_dt(&p) }
  if c < 0 { return Err(__toml_err(p, "expected a value at the end of the text")) }
  if c == 10 || c == 13 || c == 35 { return Err(__toml_err(p, "expected a value after '='")) }
  __toml_number(&p)
}

fn __toml_loc(prefix: string, k: string): string => prefix + "\u{1}" + k

// set value v at keys (dotted) under the table at loc prefix in root
fn __toml_insert(p: TomlP__, root: Json, kinds: inout Map<string, string>, prefix: string, keys: string[], v: Json): Result<Json, string> {
  var loc = prefix
  for i in 0..keys.len - 1 {
    loc = __toml_loc(loc, keys[i])
    match kinds.get(loc) {
      None => kinds.set(loc, "dotted"),
      Some(k) => if k != "dotted" { return Err(__toml_err(p, "'{keys.slice(0, i + 1).join(".")}' is already {__toml_what(k)}")) },
    }
  }
  loc = __toml_loc(loc, keys[keys.len - 1])
  match kinds.get(loc) {
    Some(k) => return Err(__toml_err(p, "'{keys.join(".")}' is already {__toml_what(k)}")),
    None => kinds.set(loc, "value"),
  }
  Ok(__toml_put(root, __toml_path(prefix).concat(keys), 0, TomlSet__(v)))
}
fn __toml_what(k: string): string => if k == "value" { "defined" } else if k.startsWith("aot") { "an array of tables" } else if k == "dotted" { "a table (made by dotted keys)" } else { "a table" }
// the keys of a loc ("\1a\1b#2\1c" → a, b, c; #n marks an array of tables' element, always the last)
fn __toml_path(loc: string): string[] {
  if loc.len == 0 { return [] }
  var out: string[] = []
  for part in loc.slice(1, loc.len).split("\u{1}") {
    let h = part.lastIndexOf("#")
    out.push(if h >= 0 && __toml_isnum(part.slice(h + 1, part.len)) { part.slice(0, h) } else { part })
  }
  out
}
fn __toml_isnum(s: string): bool {
  if s.len == 0 { return false }
  for i in 0..s.len { if s.byteAt(i) < 48 || s.byteAt(i) > 57 { return false } }
  true
}

fn __toml_put(j: Json, keys: string[], i: int, act: TomlAct__): Json {
  match j {
    Arr(xs) => {
      // an array of tables: into its last element
      var ys = xs
      if ys.len > 0 { ys[ys.len - 1] = __toml_put(ys[ys.len - 1], keys, i, act) }
      Arr(ys)
    },
    Obj(ps) => {
      var qs = ps
      let k = keys[i]
      var at = 0 - 1
      for n in 0..qs.len { if qs[n].0 == k { at = n } }
      if i == keys.len - 1 {
        match act {
          TomlSet__(v) => qs.push((k, v)),
          TomlTable__ => if at < 0 { qs.push((k, Obj([]))) },
          TomlAppend__ => if at < 0 { qs.push((k, Arr([Obj([])]))) } else {
            match qs[at].1 {
              Arr(xs) => {
                var ys = xs
                ys.push(Obj([]))
                qs[at] = (k, Arr(ys))
              },
              _ => {},
            }
          },
        }
        return Obj(qs)
      }
      if at < 0 {
        qs.push((k, Obj([])))
        at = qs.len - 1
      }
      qs[at] = (k, __toml_put(qs[at].1, keys, i + 1, act))
      Obj(qs)
    },
    _ => j,
  }
}

// TOML 1.0 text as a Json value: tables are objects, arrays arrays, strings, numbers and booleans as JSON has them,
/// dates and times as their text. Err says the line and column.
fn __toml_parse(text: string): Result<Json, string> {
  var p = TomlP__ { s: text, at: 0, line: 1, lineAt: 0 }
  var root = Obj([])
  var kinds: Map<string, string> = newMap()
  // aot counters: loc of an array of tables → its element count
  var table = ""
  // the UTF-8 byte order mark
  if text.startsWith("\u{feff}") { p.at = 3 }
  while p.at < p.s.len {
    __toml_ws(&p)
    let c = __toml_peek(p)
    if c == 35 || c == 10 || c == 13 || c < 0 {
      __toml_eol(&p)?
      continue
    }
    if c == 91 {
      let aot = __toml_peek2(p, 1) == 91
      p.at += if aot { 2 } else { 1 }
      let keys = __toml_key(&p)?
      if __toml_peek(p) != 93 || (aot && __toml_peek2(p, 1) != 93) { return Err(__toml_err(p, "expected '{if aot { "]]" } else { "]" }}' to close the table header")) }
      p.at += if aot { 2 } else { 1 }
      var loc = ""
      for i in 0..keys.len - 1 {
        loc = __toml_loc(loc, keys[i])
        match kinds.get(loc) {
          None => kinds.set(loc, "implicit"),
          Some(k) => {
            if k == "value" { return Err(__toml_err(p, "'{keys.slice(0, i + 1).join(".")}' is a value, not a table")) }
            if k.startsWith("aot") { loc = loc + "#" + k.slice(3, k.len) }
          },
        }
      }
      loc = __toml_loc(loc, keys[keys.len - 1])
      let name = keys.join(".")
      match kinds.get(loc) {
        None => {
          if aot {
            kinds.set(loc, "aot1")
            root = __toml_put(root, __toml_path(loc), 0, TomlAppend__)
            loc = loc + "#1"
          } else {
            kinds.set(loc, "explicit")
            root = __toml_put(root, __toml_path(loc), 0, TomlTable__)
          }
        },
        Some(k) => {
          if aot {
            if !k.startsWith("aot") { return Err(__toml_err(p, "'{name}' is already {__toml_what(k)}, not an array of tables")) }
            let n = int(parseFloat(k.slice(3, k.len)).or(0.0)) + 1
            kinds.set(loc, "aot{n}")
            root = __toml_put(root, __toml_path(loc), 0, TomlAppend__)
            loc = loc + "#{n}"
          } else if k == "implicit" {
            kinds.set(loc, "explicit")
          } else if k == "explicit" { return Err(__toml_err(p, "table [{name}] is defined twice")) }
          else { return Err(__toml_err(p, "'{name}' is already {__toml_what(k)}")) }
        },
      }
      table = loc
      __toml_eol(&p)?
      continue
    }
    let keys = __toml_key(&p)?
    __toml_ws(&p)
    if __toml_peek(p) != 61 { return Err(__toml_err(p, "expected '=' after the key '{keys.join(".")}'")) }
    p.at += 1
    __toml_ws(&p)
    let v = __toml_value(&p)?
    root = __toml_insert(p, root, &kinds, table, keys, v)?
    __toml_eol(&p)?
  }
  Ok(root)
}

// fromJsonl(text) (src/checker.ts builtin): the lines checked one by one (an error names its line), then joined into one
// array for fromJson's decoder, so $[3] is the fourth record
fn __from_jsonl<T>(text: string): Result<T, string> {
  let items = __jsonl_lines(text)?
  __json_into("[" + items.join(",") + "]")
}
// the non-blank lines of JSON Lines text, each checked to be one JSON value
fn __jsonl_lines(text: string): Result<string[], string> {
  var out: string[] = []
  var n = 0
  for raw in text.split("\n") {
    n += 1
    let line = if raw.endsWith("\r") { raw.slice(0, raw.len - 1) } else { raw }
    if line.trim().len == 0 { continue }
    match parseJson(line) {
      Ok(_) => out.push(line),
      Err(e) => return Err("JSON Lines: line {n}: {e}"),
    }
  }
  Ok(out)
}

// fromToml(text) (src/checker.ts builtin): TOML into a Json value, then fromJson's decoder for T
fn __from_toml<T>(text: string): Result<T, string> {
  let j = __toml_parse(text)?
  __json_into(j.stringify())
}

// ── runtime support: CSV (std/csv, fromCsv) ───────────────────────────────
fn __csv_parse(text: string): Result<string[][], string> {
  var rows: string[][] = []
  var row: string[] = []
  var field = ""
  var i = 0
  var line = 1
  var col = 1
  let n = text.len
  var started = false
  while i < n {
    let c = text.byteAt(i)
    if c == 34 && field.len == 0 && !started {
      // a quoted field: up to the closing quote; "" is one quote
      let qline = line
      let qcol = col
      i += 1
      col += 1
      var closed = false
      var from = i
      var parts: string[] = []
      while i < n {
        let d = text.byteAt(i)
        if d == 34 {
          parts.push(text.slice(from, i))
          if i + 1 < n && text.byteAt(i + 1) == 34 {
            parts.push("\"")
            i += 2
            col += 2
            from = i
            continue
          }
          i += 1
          col += 1
          closed = true
          break
        }
        if d == 10 {
          line += 1
          col = 1
        } else { col += 1 }
        i += 1
      }
      if !closed { return Err("line {qline}, column {qcol}: a quoted field is not closed") }
      field = parts.join("")
      started = true
      if i < n {
        let e = text.byteAt(i)
        if e != 44 && e != 10 && !(e == 13 && i + 1 < n && text.byteAt(i + 1) == 10) {
          return Err("line {line}, column {col}: '{text.slice(i, i + 1)}' after a closing quote (a field ends at the quote)")
        }
      }
      continue
    }
    if c == 44 {
      row.push(field)
      field = ""
      started = false
      i += 1
      col += 1
    } else if c == 10 || (c == 13 && i + 1 < n && text.byteAt(i + 1) == 10) {
      row.push(field)
      rows.push(row)
      row = []
      field = ""
      started = false
      i += if c == 13 { 2 } else { 1 }
      line += 1
      col = 1
    } else if c == 34 {
      return Err("line {line}, column {col}: a quote inside an unquoted field (quote the whole field and write it as \"\")")
    } else {
      // the run of plain bytes up to the next comma, quote or line break
      let from = i
      while i < n {
        let d = text.byteAt(i)
        if d == 44 || d == 10 || d == 34 || (d == 13 && i + 1 < n && text.byteAt(i + 1) == 10) { break }
        i += 1
      }
      field = field + text.slice(from, i)
      col += i - from
      started = true
    }
  }
  if started || row.len > 0 {
    row.push(field)
    rows.push(row)
  }
  Ok(rows)
}

// fromCsv (src/checker.ts builtin): the rows as JSON text for fromJson's decoder, each cell typed by the schema the
// checker wrote from the row type: one line per field, "<kind> <name>", kind s (string), i (int), I (i64), f (float),
// b (bool), with ? first for an Option (an empty cell is None)
fn __csv_json(text: string, schema: string): Result<string, string> {
  let rows = __csv_parse(text)?
  if rows.len == 0 { return Err("CSV: no header line") }
  let header = rows[0]
  for a in 0..header.len {
    for b in 0..a { if header[a] == header[b] { return Err("CSV: the header has '{header[a]}' twice") } }
  }
  var names: string[] = []
  var kinds: string[] = []
  var cols: int[] = []
  for line in schema.split("\n") {
    let sp = line.indexOf(" ")
    let kind = line.slice(0, sp)
    let name = line.slice(sp + 1, line.len)
    var col = 0 - 1
    for k in 0..header.len { if header[k] == name { col = k } }
    if col < 0 && !kind.startsWith("?") { return Err("CSV: no column '{name}' in the header ({header.join(", ")})") }
    names.push(name)
    kinds.push(kind)
    cols.push(col)
  }
  var out: string[] = []
  for r in 1..rows.len {
    let row = rows[r]
    let at = "$[{r - 1}]"
    if row.len != header.len { return Err("{at}: line {r + 1} has {row.len} fields, the header has {header.len}") }
    var fields: string[] = []
    for f in 0..names.len {
      let cell = if cols[f] < 0 { "" } else { row[cols[f]] }
      var kind = kinds[f]
      let opt = kind.startsWith("?")
      if opt { kind = kind.slice(1, kind.len) }
      let v = if opt && cell.len == 0 { Null } else { __csv_cell(cell, kind, "{at}.{names[f]}")? }
      fields.push(Str(names[f]).stringify() + ":" + v.stringify())
    }
    out.push("\{" + fields.join(",") + "}")
  }
  Ok("[" + out.join(",") + "]")
}

fn __csv_cell(cell: string, kind: string, at: string): Result<Json, string> {
  if kind == "s" { return Ok(Str(cell)) }
  if kind == "b" {
    if cell == "true" { return Ok(Bool(true)) }
    if cell == "false" { return Ok(Bool(false)) }
    return Err("{at}: expected true or false, got {Str(cell).stringify()}")
  }
  if kind == "i" || kind == "I" {
    // digits with an optional minus, nothing else (no spaces, no 1e3, no 0x)
    let neg = cell.startsWith("-")
    let ds = if neg { cell.slice(1, cell.len) } else { cell }
    var ok = ds.len > 0
    for i in 0..ds.len { if ds.byteAt(i) < 48 || ds.byteAt(i) > 57 { ok = false } }
    if !ok { return Err("{at}: expected an integer, got {Str(cell).stringify()}") }
    let x = parseFloat(cell).or(0.0)
    let lim = if kind == "i" { 2147483647.0 } else { 9007199254740991.0 }
    if x > lim || x < 0.0 - lim - (if kind == "i" { 1.0 } else { 0.0 }) { return Err("{at}: {cell} is out of range for {if kind == "i" { "int" } else { "i64 (read through a float: up to 2^53)" }}") }
    return Ok(Num(x))
  }
  // float: what parseFloat reads, but not empty and not a hex or Infinity spelling JSON cannot carry
  match parseFloat(cell) {
    Some(x) => if x != x || x - x != 0.0 { Err("{at}: {cell} is not a finite number") } else { Ok(Num(x)) },
    None => Err("{at}: expected a number, got {Str(cell).stringify()}"),
  }
}

fn __from_csv<T>(text: string, schema: string): Result<T, string> {
  let j = __csv_json(text, schema)?
  __json_into(j)
}

// std/url makes every Url through here (src/taint.ts urlSink): model output may not be this text unapproved
fn __url_from(text: string): string => text
// url.encode (std/url): percent-encode a URL component, as encodeUri does
fn __url_encode(s: string): string {
  var out: string[] = []
  var from = 0
  let hex = "0123456789ABCDEF"
  for i in 0..s.len {
    let c = s.byteAt(i)
    let keep = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 45 || c == 46 || c == 95 || c == 126
    if !keep {
      // a run of kept bytes is ASCII, so it starts and ends on character boundaries
      if i > from { out.push(s.slice(from, i)) }
      out.push("%" + hex.slice(c.ushr(4), c.ushr(4) + 1) + hex.slice(c & 15, (c & 15) + 1))
      from = i + 1
    }
  }
  if s.len > from { out.push(s.slice(from, s.len)) }
  out.join("")
}

// ── runtime support: SQL text (std/sqlite) ───────────────────────────────
// A SqlText is SQL the program wrote: the checker makes one only from a constant string (a literal, a top-level let
// of one, or + of those; src/checker.ts constSql), so request or model text cannot become a statement.
type SqlText = { __sql: string }
fn __sql_text(s: string): SqlText => SqlText { __sql: s }
/// The statement's text.
fn SqlText.text(q: SqlText): string => q.__sql
fn __sqlite_open(path: string): int => __host_sqlite_open(path)
/// a database is a file the program writes (its grants check, src/grants.ts); :memory: is none
fn __sqlite_grant(path: string): string => if path == ":memory:" { "" } else { __grant("fs.write", path) }
fn __sqlite_answer(): string => __host_sqlite_answer()
fn __sqlite_run(h: int, sql: SqlText, values: Bytes, mode: int): string => __host_sqlite_run(h, sql.__sql, values.__s, mode)
fn __sqlite_close(h: int) => __host_sqlite_close(h)

// ── SQL values (std/sqlite) ──────────────────────────────────────────────
/// A value for a ? placeholder in a std/sqlite statement.
type SqlValue = | SqlNull | SqlInt(int) | SqlI64(i64) | SqlFloat(float) | SqlStr(string) | SqlBlob(Bytes)

// a float's 8 bytes, little-endian, as raw text (std/sqlite's values)
fn __f64_le(x: float): string {
  let b = x.bits()
  var out: int[] = []
  for i in 0..8 { out.push(b.ushr(8 * i).lo32() & 255) }
  bytesOf(out).__s
}

// the values as the hosts read them (src/sqlite-host.ts): <t><len>:<payload> each
fn __sql_values(vs: SqlValue[]): Bytes {
  var parts: string[] = []
  for v in vs {
    let (t, p) = match v {
      SqlNull => ("n", ""),
      SqlInt(n) => ("i", "{n}"),
      SqlI64(n) => ("i", "{n}"),
      SqlFloat(x) => ("f", __f64_le(x)),
      SqlStr(s) => ("s", s),
      SqlBlob(b) => ("b", b.__s),
    }
    parts.push("{t}{p.len}:")
    parts.push(p)
  }
  Bytes { __s: parts.join("") }
}

// ── hashing ──────────────────────────────────────────────────────────────

fn __sha256_k(): int[] {
  let k: i64[] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]
  var out: int[] = []
  for x in k { out.push(x.lo32()) }
  out
}

/// The SHA-256 digest of the bytes (32 bytes).
fn sha256(data: Bytes): Bytes {
  let k = __sha256_k()
  let init: i64[] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
  var h: int[] = []
  for x in init { h.push(x.lo32()) }
  let n = data.len
  // the message, a 1 bit, zeros, and the bit length (64-bit big-endian) fill whole 64-byte blocks
  let total = (n + 9 + 63) / 64 * 64
  let buf = __alloc(total)
  __copy(buf, __ptr(data.__s) + 4, n)
  for i in n..total { __store8(buf + i, 0) }
  __store8(buf + n, 128)
  let bits: i64 = i64(n) * 8
  for i in 0..8 { __store8(buf + total - 1 - i, bits.ushr(8 * i).lo32() & 255) }
  // the schedule w and the constants k as raw words, read through pointers with constant offsets (no index checks
  // in the 64 rounds of every block); a message word is one load, its bytes swapped (big-endian)
  let wp = __alloc(256)
  let kp = __alloc(256)
  for t in 0..64 { __store32(kp + 4 * t, k[t]) }
  var block = 0
  while block < total {
    for t in 0..16 {
      let x = __load32(buf + block + 4 * t)
      __store32(wp + 4 * t, (x.rotr(8) & -16711936) | (x.rotl(8) & 16711935))
    }
    // pw: w[t - 16]; w[t - 15] is 4 past it, w[t - 7] 36, w[t - 2] 56 and w[t] 64
    var pw = wp
    for t in 16..64 {
      let a = __load32(pw + 4)
      let b = __load32(pw + 56)
      let s0 = a.rotr(7) ^ a.rotr(18) ^ a.ushr(3)
      let s1 = b.rotr(17) ^ b.rotr(19) ^ b.ushr(10)
      __store32(pw + 64, __load32(pw).wrapAdd(s0).wrapAdd(__load32(pw + 36)).wrapAdd(s1))
      pw += 4
    }
    var a = h[0]
    var b = h[1]
    var c = h[2]
    var d = h[3]
    var e = h[4]
    var f = h[5]
    var g = h[6]
    var hh = h[7]
    var pr = 0
    while pr < 256 {
      let S1 = e.rotr(6) ^ e.rotr(11) ^ e.rotr(25)
      let ch = (e & f) ^ ((e ^ (0 - 1)) & g)
      let t1 = hh.wrapAdd(S1).wrapAdd(ch).wrapAdd(__load32(kp + pr)).wrapAdd(__load32(wp + pr))
      let S0 = a.rotr(2) ^ a.rotr(13) ^ a.rotr(22)
      let maj = (a & b) ^ (a & c) ^ (b & c)
      let t2 = S0.wrapAdd(maj)
      hh = g
      g = f
      f = e
      e = d.wrapAdd(t1)
      d = c
      c = b
      b = a
      a = t1.wrapAdd(t2)
      pr += 4
    }
    h[0] = h[0].wrapAdd(a)
    h[1] = h[1].wrapAdd(b)
    h[2] = h[2].wrapAdd(c)
    h[3] = h[3].wrapAdd(d)
    h[4] = h[4].wrapAdd(e)
    h[5] = h[5].wrapAdd(f)
    h[6] = h[6].wrapAdd(g)
    h[7] = h[7].wrapAdd(hh)
    block += 64
  }
  __free(buf)
  __free(wp)
  __free(kp)
  let p = __bytes_new(32)
  for i in 0..8 {
    let x = h[i]
    __store8(p + 4 + 4 * i, x.ushr(24))
    __store8(p + 5 + 4 * i, x.ushr(16) & 255)
    __store8(p + 6 + 4 * i, x.ushr(8) & 255)
    __store8(p + 7 + 4 * i, x & 255)
  }
  __bytes_raw(p)
}

/// HMAC-SHA256 of the message under the key (RFC 2104): 32 bytes.
fn hmacSha256(key: Bytes, message: Bytes): Bytes {
  let k = if key.len > 64 { sha256(key) } else { key }
  var ipad: int[] = filled(64, 54)
  var opad: int[] = filled(64, 92)
  for i in 0..k.len {
    ipad[i] = ipad[i] ^ k.at(i)
    opad[i] = opad[i] ^ k.at(i)
  }
  let inner = sha256(bytesOf(ipad).concat(message))
  sha256(bytesOf(opad).concat(inner))
}

// 64-bit words from (high, low) 32-bit halves: hex literals above 2^63 do not fit an i64
fn __w64(xs: i64[]): i64[] {
  var out: i64[] = []
  var i = 0
  while i < xs.len {
    out.push(xs[i].shl(32) | xs[i + 1])
    i += 2
  }
  out
}
fn __sha512_k(): i64[] => __w64([
  0x428a2f98, 0xd728ae22, 0x71374491, 0x23ef65cd, 0xb5c0fbcf, 0xec4d3b2f, 0xe9b5dba5, 0x8189dbbc,
  0x3956c25b, 0xf348b538, 0x59f111f1, 0xb605d019, 0x923f82a4, 0xaf194f9b, 0xab1c5ed5, 0xda6d8118,
  0xd807aa98, 0xa3030242, 0x12835b01, 0x45706fbe, 0x243185be, 0x4ee4b28c, 0x550c7dc3, 0xd5ffb4e2,
  0x72be5d74, 0xf27b896f, 0x80deb1fe, 0x3b1696b1, 0x9bdc06a7, 0x25c71235, 0xc19bf174, 0xcf692694,
  0xe49b69c1, 0x9ef14ad2, 0xefbe4786, 0x384f25e3, 0x0fc19dc6, 0x8b8cd5b5, 0x240ca1cc, 0x77ac9c65,
  0x2de92c6f, 0x592b0275, 0x4a7484aa, 0x6ea6e483, 0x5cb0a9dc, 0xbd41fbd4, 0x76f988da, 0x831153b5,
  0x983e5152, 0xee66dfab, 0xa831c66d, 0x2db43210, 0xb00327c8, 0x98fb213f, 0xbf597fc7, 0xbeef0ee4,
  0xc6e00bf3, 0x3da88fc2, 0xd5a79147, 0x930aa725, 0x06ca6351, 0xe003826f, 0x14292967, 0x0a0e6e70,
  0x27b70a85, 0x46d22ffc, 0x2e1b2138, 0x5c26c926, 0x4d2c6dfc, 0x5ac42aed, 0x53380d13, 0x9d95b3df,
  0x650a7354, 0x8baf63de, 0x766a0abb, 0x3c77b2a8, 0x81c2c92e, 0x47edaee6, 0x92722c85, 0x1482353b,
  0xa2bfe8a1, 0x4cf10364, 0xa81a664b, 0xbc423001, 0xc24b8b70, 0xd0f89791, 0xc76c51a3, 0x0654be30,
  0xd192e819, 0xd6ef5218, 0xd6990624, 0x5565a910, 0xf40e3585, 0x5771202a, 0x106aa070, 0x32bbd1b8,
  0x19a4c116, 0xb8d2d0c8, 0x1e376c08, 0x5141ab53, 0x2748774c, 0xdf8eeb99, 0x34b0bcb5, 0xe19b48a8,
  0x391c0cb3, 0xc5c95a63, 0x4ed8aa4a, 0xe3418acb, 0x5b9cca4f, 0x7763e373, 0x682e6ff3, 0xd6b2b8a3,
  0x748f82ee, 0x5defb2fc, 0x78a5636f, 0x43172f60, 0x84c87814, 0xa1f0ab72, 0x8cc70208, 0x1a6439ec,
  0x90befffa, 0x23631e28, 0xa4506ceb, 0xde82bde9, 0xbef9a3f7, 0xb2c67915, 0xc67178f2, 0xe372532b,
  0xca273ece, 0xea26619c, 0xd186b8c7, 0x21c0c207, 0xeada7dd6, 0xcde0eb1e, 0xf57d4f7f, 0xee6ed178,
  0x06f067aa, 0x72176fba, 0x0a637dc5, 0xa2c898a6, 0x113f9804, 0xbef90dae, 0x1b710b35, 0x131c471b,
  0x28db77f5, 0x23047d84, 0x32caab7b, 0x40c72493, 0x3c9ebe0a, 0x15c9bebc, 0x431d67c4, 0x9c100d4c,
  0x4cc5d4be, 0xcb3e42b6, 0x597f299c, 0xfc657e2a, 0x5fcb6fab, 0x3ad6faec, 0x6c44198c, 0x4a475817,
])

/// The SHA-512 digest of the bytes (64 bytes, FIPS 180-4).
fn sha512(data: Bytes): Bytes {
  let k = __sha512_k()
  var h = __w64([
    0x6a09e667, 0xf3bcc908, 0xbb67ae85, 0x84caa73b, 0x3c6ef372, 0xfe94f82b, 0xa54ff53a, 0x5f1d36f1,
    0x510e527f, 0xade682d1, 0x9b05688c, 0x2b3e6c1f, 0x1f83d9ab, 0xfb41bd6b, 0x5be0cd19, 0x137e2179,
  ])
  let n = data.len
  // the message, a 1 bit, zeros, and the bit length (128-bit big-endian) fill whole 128-byte blocks
  let total = (n + 17 + 127) / 128 * 128
  let buf = __alloc(total)
  __copy(buf, __ptr(data.__s) + 4, n)
  for i in n..total { __store8(buf + i, 0) }
  __store8(buf + n, 128)
  let bits: i64 = i64(n) * 8
  for i in 0..8 { __store8(buf + total - 1 - i, bits.ushr(8 * i).lo32() & 255) }
  var w: i64[] = filled(80, i64(0))
  var block = 0
  while block < total {
    for t in 0..16 {
      let p = buf + block + 8 * t
      var x: i64 = 0
      for j in 0..8 { x = x.shl(8) | i64(__load8(p + j)) }
      w[t] = x
    }
    for t in 16..80 {
      let a = w[t - 15]
      let b = w[t - 2]
      let s0 = a.rotr(1) ^ a.rotr(8) ^ a.ushr(7)
      let s1 = b.rotr(19) ^ b.rotr(61) ^ b.ushr(6)
      w[t] = w[t - 16].wrapAdd(s0).wrapAdd(w[t - 7]).wrapAdd(s1)
    }
    var a = h[0]
    var b = h[1]
    var c = h[2]
    var d = h[3]
    var e = h[4]
    var f = h[5]
    var g = h[6]
    var hh = h[7]
    for t in 0..80 {
      let S1 = e.rotr(14) ^ e.rotr(18) ^ e.rotr(41)
      let ch = (e & f) ^ ((e ^ i64(0 - 1)) & g)
      let t1 = hh.wrapAdd(S1).wrapAdd(ch).wrapAdd(k[t]).wrapAdd(w[t])
      let S0 = a.rotr(28) ^ a.rotr(34) ^ a.rotr(39)
      let maj = (a & b) ^ (a & c) ^ (b & c)
      let t2 = S0.wrapAdd(maj)
      hh = g
      g = f
      f = e
      e = d.wrapAdd(t1)
      d = c
      c = b
      b = a
      a = t1.wrapAdd(t2)
    }
    h[0] = h[0].wrapAdd(a)
    h[1] = h[1].wrapAdd(b)
    h[2] = h[2].wrapAdd(c)
    h[3] = h[3].wrapAdd(d)
    h[4] = h[4].wrapAdd(e)
    h[5] = h[5].wrapAdd(f)
    h[6] = h[6].wrapAdd(g)
    h[7] = h[7].wrapAdd(hh)
    block += 128
  }
  __free(buf)
  let p = __bytes_new(64)
  for i in 0..8 {
    let x = h[i]
    for j in 0..8 { __store8(p + 4 + 8 * i + j, x.ushr(56 - 8 * j).lo32() & 255) }
  }
  __bytes_raw(p)
}

// one SHA-256 block (64 bytes at p) into the 8-word state at h; w is 64 words of scratch, k the 64 round constants
// (all words in linear memory: PBKDF2 runs this hundreds of thousands of times, and arrays cost a bounds check each)
fn __sha256_block(h: int, w: int, k: int, p: int) {
  for t in 0..16 {
    let q = p + 4 * t
    __store32(w + 4 * t, __load8(q).shl(24) | __load8(q + 1).shl(16) | __load8(q + 2).shl(8) | __load8(q + 3))
  }
  for t in 16..64 {
    let a = __load32(w + 4 * (t - 15))
    let b = __load32(w + 4 * (t - 2))
    let s0 = __rotr(a, 7) ^ __rotr(a, 18) ^ a.ushr(3)
    let s1 = __rotr(b, 17) ^ __rotr(b, 19) ^ b.ushr(10)
    __store32(w + 4 * t, __add_wrap(__add_wrap(__add_wrap(__load32(w + 4 * (t - 16)), s0), __load32(w + 4 * (t - 7))), s1))
  }
  var a = __load32(h)
  var b = __load32(h + 4)
  var c = __load32(h + 8)
  var d = __load32(h + 12)
  var e = __load32(h + 16)
  var f = __load32(h + 20)
  var g = __load32(h + 24)
  var hh = __load32(h + 28)
  for t in 0..64 {
    let S1 = __rotr(e, 6) ^ __rotr(e, 11) ^ __rotr(e, 25)
    let ch = (e & f) ^ ((e ^ (0 - 1)) & g)
    let t1 = __add_wrap(__add_wrap(__add_wrap(__add_wrap(hh, S1), ch), __load32(k + 4 * t)), __load32(w + 4 * t))
    let S0 = __rotr(a, 2) ^ __rotr(a, 13) ^ __rotr(a, 22)
    let maj = (a & b) ^ (a & c) ^ (b & c)
    let t2 = __add_wrap(S0, maj)
    hh = g
    g = f
    f = e
    e = __add_wrap(d, t1)
    d = c
    c = b
    b = a
    a = __add_wrap(t1, t2)
  }
  __store32(h, __add_wrap(__load32(h), a))
  __store32(h + 4, __add_wrap(__load32(h + 4), b))
  __store32(h + 8, __add_wrap(__load32(h + 8), c))
  __store32(h + 12, __add_wrap(__load32(h + 12), d))
  __store32(h + 16, __add_wrap(__load32(h + 16), e))
  __store32(h + 20, __add_wrap(__load32(h + 20), f))
  __store32(h + 24, __add_wrap(__load32(h + 24), g))
  __store32(h + 28, __add_wrap(__load32(h + 28), hh))
}
fn __sha256_init_at(h: int) {
  let init: i64[] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
  for i in 0..8 { __store32(h + 4 * i, init[i].lo32()) }
}
// n words at h, big-endian, to p
fn __store_be(p: int, h: int, n: int) {
  for i in 0..n {
    let x = __load32(h + 4 * i)
    __store8(p + 4 * i, x.ushr(24))
    __store8(p + 4 * i + 1, x.ushr(16) & 255)
    __store8(p + 4 * i + 2, x.ushr(8) & 255)
    __store8(p + 4 * i + 3, x & 255)
  }
}

/// PBKDF2 with HMAC-SHA256 (RFC 8018): \`length\` bytes (1 to 1024) of key from a password and a salt, after
/// \`iterations\` rounds (1 to 100000000). Each round after the first costs two SHA-256 blocks: the key's inner
/// and outer pads are hashed once, not every round.
fn pbkdf2Sha256(password: Bytes, salt: Bytes, iterations: int, length: int): Bytes {
  if iterations < 1 || iterations > 100000000 { panic("pbkdf2Sha256: {iterations} iterations is out of range (1 to 100000000)") }
  if length < 1 || length > 1024 { panic("pbkdf2Sha256: a length of {length} bytes is out of range (1 to 1024)") }
  let key = if password.len > 64 { sha256(password) } else { password }
  // scratch: k 256, w 256, the pads' states 32 + 32, s 32, u 32, t 32, one message block 64
  let k = __alloc(736)
  let w = k + 256
  let ist = w + 256
  let ost = ist + 32
  let st = ost + 32
  let u = st + 32
  let t = u + 32
  let m = t + 32
  let kk = __sha256_k()
  for i in 0..64 { __store32(k + 4 * i, kk[i]) }
  // the pads' states, once
  __sha256_init_at(ist)
  __sha256_init_at(ost)
  for i in 0..64 { __store8(m + i, 54 ^ (if i < key.len { key.at(i) } else { 0 })) }
  __sha256_block(ist, w, k, m)
  for i in 0..64 { __store8(m + i, 92 ^ (if i < key.len { key.at(i) } else { 0 })) }
  __sha256_block(ost, w, k, m)
  let blocks = (length + 31) / 32
  let out = __bytes_new(blocks * 32)
  for bi in 1..blocks + 1 {
    // U1 = HMAC(P, salt || INT(bi))
    let u1 = hmacSha256(password, salt.concat(bytesOf([bi.ushr(24), bi.ushr(16) & 255, bi.ushr(8) & 255, bi & 255])))
    for j in 0..8 {
      let x = u1.at(4 * j).shl(24) | u1.at(4 * j + 1).shl(16) | u1.at(4 * j + 2).shl(8) | u1.at(4 * j + 3)
      __store32(u + 4 * j, x)
      __store32(t + 4 * j, x)
    }
    // the one block a 32-byte message pads to after a 64-byte pad: U, 0x80, zeros, the bit length 768
    for i in 32..64 { __store8(m + i, 0) }
    __store8(m + 32, 128)
    __store8(m + 62, 3)
    for r in 1..iterations {
      __store_be(m, u, 8)
      __copy(st, ist, 32)
      __sha256_block(st, w, k, m)
      __store_be(m, st, 8)
      __copy(st, ost, 32)
      __sha256_block(st, w, k, m)
      for j in 0..8 {
        let x = __load32(st + 4 * j)
        __store32(u + 4 * j, x)
        __store32(t + 4 * j, __load32(t + 4 * j) ^ x)
      }
    }
    __store_be(out + 4 + 32 * (bi - 1), t, 8)
  }
  __free(k)
  __bytes_raw(out).slice(0, length)
}

/// HMAC-SHA512 of the message under the key (RFC 2104): 64 bytes.
fn hmacSha512(key: Bytes, message: Bytes): Bytes {
  let k = if key.len > 128 { sha512(key) } else { key }
  var ipad: int[] = filled(128, 54)
  var opad: int[] = filled(128, 92)
  for i in 0..k.len {
    ipad[i] = ipad[i] ^ k.at(i)
    opad[i] = opad[i] ^ k.at(i)
  }
  let inner = sha512(bytesOf(ipad).concat(message))
  sha512(bytesOf(opad).concat(inner))
}

/// The SHA-1 digest of the bytes (20 bytes). SHA-1 is broken for collisions: use it only where a protocol
/// requires it (WebSocket handshakes, git object ids, old HMAC-SHA1 APIs), and sha256 for anything new.
fn sha1(data: Bytes): Bytes {
  let init: i64[] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]
  var h: int[] = []
  for x in init { h.push(x.lo32()) }
  let n = data.len
  let total = (n + 9 + 63) / 64 * 64
  let buf = __alloc(total)
  __copy(buf, __ptr(data.__s) + 4, n)
  for i in n..total { __store8(buf + i, 0) }
  __store8(buf + n, 128)
  let bits: i64 = i64(n) * 8
  for i in 0..8 { __store8(buf + total - 1 - i, bits.ushr(8 * i).lo32() & 255) }
  let k1 = i64(0x5a827999).lo32()
  let k2 = i64(0x6ed9eba1).lo32()
  let k3 = i64(0x8f1bbcdc).lo32()
  let k4 = i64(0xca62c1d6).lo32()
  var w: int[] = filled(80, 0)
  var block = 0
  while block < total {
    for t in 0..16 {
      let p = buf + block + 4 * t
      w[t] = __load8(p).shl(24) | __load8(p + 1).shl(16) | __load8(p + 2).shl(8) | __load8(p + 3)
    }
    for t in 16..80 { w[t] = (w[t - 3] ^ w[t - 8] ^ w[t - 14] ^ w[t - 16]).rotl(1) }
    var a = h[0]
    var b = h[1]
    var c = h[2]
    var d = h[3]
    var e = h[4]
    for t in 0..80 {
      let f = if t < 20 { (b & c) | ((b ^ (0 - 1)) & d) } else if t < 40 || t >= 60 { b ^ c ^ d } else { (b & c) | (b & d) | (c & d) }
      let kt = if t < 20 { k1 } else if t < 40 { k2 } else if t < 60 { k3 } else { k4 }
      let tmp = a.rotl(5).wrapAdd(f).wrapAdd(e).wrapAdd(kt).wrapAdd(w[t])
      e = d
      d = c
      c = b.rotl(30)
      b = a
      a = tmp
    }
    h[0] = h[0].wrapAdd(a)
    h[1] = h[1].wrapAdd(b)
    h[2] = h[2].wrapAdd(c)
    h[3] = h[3].wrapAdd(d)
    h[4] = h[4].wrapAdd(e)
    block += 64
  }
  __free(buf)
  let p = __bytes_new(20)
  for i in 0..5 {
    let x = h[i]
    __store8(p + 4 + 4 * i, x.ushr(24))
    __store8(p + 5 + 4 * i, x.ushr(16) & 255)
    __store8(p + 6 + 4 * i, x.ushr(8) & 255)
    __store8(p + 7 + 4 * i, x & 255)
  }
  __bytes_raw(p)
}

// ── secure random ─────────────────────────────────────────────────────────
// random() above is a fast generator for simulations and games; these are for secrets.

/// n bytes from the operating system's secure random source (crypto.getRandomValues; WASI random_get; getentropy
/// natively): for keys, tokens, salts and nonces. n is 0 to 65536. Needs \`random\`; a tape records them.
fn randomBytes(n: int): Bytes {
  if n < 0 || n > 65536 { panic("randomBytes: {n} bytes is out of range (0 to 65536)") }
  Bytes { __s: __host_random_bytes(n) }
}

fn __uuid_text(b: Bytes): string {
  let h = b.hex()
  "{h.slice(0, 8)}-{h.slice(8, 12)}-{h.slice(12, 16)}-{h.slice(16, 20)}-{h.slice(20, 32)}"
}
fn __uuid_mark(b: int[], version: int): Bytes {
  var x = b
  x[6] = (x[6] & 15) | version.shl(4)
  x[8] = (x[8] & 63) | 128
  bytesOf(x)
}

/// A random UUID, version 4 (RFC 9562): 122 bits from randomBytes, as lower-case
/// \`xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx\`. Needs \`random\`.
fn uuid(): string => __uuid_text(__uuid_mark(randomBytes(16).toArray(), 4))

/// A UUID version 7 (RFC 9562): the Unix time in milliseconds in the first 48 bits, then 74 random bits, so ids
/// made later sort after earlier ones (to the millisecond). Needs \`random\`; a tape records the bytes and the time.
fn uuidV7(): string {
  var b = randomBytes(16).toArray()
  let ms = i64(unixMillis())
  for i in 0..6 { b[i] = ms.ushr(8 * (5 - i)).lo32() & 255 }
  __uuid_text(__uuid_mark(b, 7))
}

/// Whether a and b hold the same bytes, in a time that does not depend on where they differ: for comparing
/// MACs, tokens and password hashes (== stops at the first difference, which leaks it). Lengths are compared
/// first and are not hidden.
fn constantTimeEquals(a: Bytes, b: Bytes): bool {
  if a.len != b.len { return false }
  var d = 0
  for i in 0..a.len { d = d | (a.at(i) ^ b.at(i)) }
  d == 0
}

// ── bits ─────────────────────────────────────────────────────────────────
// x.shl(n), x.shr(n), x.ushr(n) are built in. Shifts are methods, since >> would also close a
// generic type: Map<K, Option<V>>.
/// The 32 bits of x rotated left by n (any n; taken mod 32).
fn int.rotl(x: int, n: int): int => __rotl(x, n)
/// The 32 bits of x rotated right by n (any n; taken mod 32).
fn int.rotr(x: int, n: int): int => __rotr(x, n)
/// x + y wrapping around at 32 bits (hashes, checksums); plain + panics on overflow.
fn int.wrapAdd(x: int, y: int): int => __add_wrap(x, y)
/// x - y wrapping around at 32 bits.
fn int.wrapSub(x: int, y: int): int => __sub_wrap(x, y)
/// x * y wrapping around at 32 bits.
fn int.wrapMul(x: int, y: int): int => __mul_wrap(x, y)
/// The 32 bits of x read as unsigned: 0..4294967295.
fn int.u32(x: int): i64 => __u32(x)
fn i64.rotl(x: i64, n: int): i64 => __rotl64(x, n)
fn i64.rotr(x: i64, n: int): i64 => __rotr64(x, n)
fn i64.wrapAdd(x: i64, y: i64): i64 => __add_wrap64(x, y)
fn i64.wrapMul(x: i64, y: i64): i64 => __mul_wrap64(x, y)
/// The low 32 bits of x as an int (wraps: 0xFFFFFFFF becomes -1). int(x) panics instead.
fn i64.lo32(x: i64): int => __lo32(x)

// ── numbers ──────────────────────────────────────────────────────────────

// the Ord order: for floats NaN comes after every number, so min skips a NaN and max returns it
fn min<T: Ord>(a: T, b: T): T => if __less(b, a) { b } else { a }
fn max<T: Ord>(a: T, b: T): T => if __less(a, b) { b } else { a }
/// The smallest item, or None for an empty array. Floats use the sort() order, where NaN is larger than every number.
fn Array.min<T: Ord>(xs: T[]): Option<T> {
  if xs.len == 0 { return None }
  var best = 0
  for i in 1..xs.len { if __less(xs[i], xs[best]) { best = i } }
  Some(xs[best])
}
/// The largest item, or None for an empty array. Floats use the sort() order, where NaN is larger than every number.
fn Array.max<T: Ord>(xs: T[]): Option<T> {
  if xs.len == 0 { return None }
  var best = 0
  for i in 1..xs.len { if __less(xs[best], xs[i]) { best = i } }
  Some(xs[best])
}
/// The item whose key is smallest (the first of equal keys), or None for an empty array: rows.minBy((r) => r.age).
fn Array.minBy<T, K: Ord>(xs: T[], key: (T) => K): Option<T> {
  if xs.len == 0 { return None }
  var best = 0
  var bk = key(xs[0])
  for i in 1..xs.len {
    let k = key(xs[i])
    if __less(k, bk) {
      best = i
      bk = k
    }
  }
  Some(xs[best])
}
/// The item whose key is largest (the first of equal keys), or None for an empty array: rows.maxBy((r) => r.score).
fn Array.maxBy<T, K: Ord>(xs: T[], key: (T) => K): Option<T> {
  if xs.len == 0 { return None }
  var best = 0
  var bk = key(xs[0])
  for i in 1..xs.len {
    let k = key(xs[i])
    if __less(bk, k) {
      best = i
      bk = k
    }
  }
  Some(xs[best])
}
/// x, kept between lo and hi: clamp(15, 0, 10) is 10.
fn clamp<T: Ord>(x: T, lo: T, hi: T): T => if __less(x, lo) { lo } else if __less(hi, x) { hi } else { x }

fn int.compare(a: int, b: int): int => if a < b { 0 - 1 } else if a > b { 1 } else { 0 }
fn i64.compare(a: i64, b: i64): int => if a < b { 0 - 1 } else if a > b { 1 } else { 0 }
/// A total order: NaN equals NaN and comes after every number (like Rust's total_cmp, but -0.0 == 0.0).
fn float.compare(a: float, b: float): int => if __less(a, b) { 0 - 1 } else if __less(b, a) { 1 } else { 0 }
fn string.compare(a: string, b: string): int => __str_cmp(a, b).compare(0)
fn Duration.compare(a: Duration, b: Duration): int => if __less(a, b) { 0 - 1 } else if __less(b, a) { 1 } else { 0 }
fn Frequency.compare(a: Frequency, b: Frequency): int => if __less(a, b) { 0 - 1 } else if __less(b, a) { 1 } else { 0 }
fn Angle.compare(a: Angle, b: Angle): int => if __less(a, b) { 0 - 1 } else if __less(b, a) { 1 } else { 0 }
/// The angle as a plain number of radians.
fn Angle.rad(a: Angle): float => a / 1rad
/// The angle as a plain number of degrees.
fn Angle.deg(a: Angle): float => a / 1deg
fn Angle.sin(a: Angle): float => sin(a / 1rad)
fn Angle.cos(a: Angle): float => cos(a / 1rad)
/// The angle wrapped into (-180deg, 180deg].
fn Angle.wrap(a: Angle): Angle {
  let r = a / 1rad
  let w = r - 6.283185307179586 * floor((r + 3.141592653589793) / 6.283185307179586)
  if w == 0.0 - 3.141592653589793 { 3.141592653589793 * 1rad } else { w * 1rad }
}
/// The angle limited to lo..hi.
fn Angle.clamp(a: Angle, lo: Angle, hi: Angle): Angle => if a < lo { lo } else if a > hi { hi } else { a }

fn abs<T>(x: T): T {
  let zero: T = __zero()
  if x < zero { zero - x } else { x }
}

fn sqrt(x: float): float => __f64_sqrt(x)
fn floor(x: float): float => __f64_floor(x)
fn ceil(x: float): float => __f64_ceil(x)
// halves round up. floor(x + 0.5) would be wrong twice: 0.49999999999999994 + 0.5 is 1.0, and an odd x past 2^52 gains one
fn round(x: float): float {
  let f = __f64_floor(x)
  if x - f >= 0.5 { f + 1.0 } else { f }
}
fn pow(base: float, exponent: float): float => __host_pow(base, exponent)
fn sin(x: float): float => __host_sin(x)
fn cos(x: float): float => __host_cos(x)
fn tan(x: float): float => __host_tan(x)
fn exp(x: float): float => __host_exp(x)
fn ln(x: float): float => __host_ln(x)

// an agent's \`system:\` that is not a literal is a closure its host holds (src/checker.ts dynamicSystem)
fn __sys_dup(f: () => string): () => string => f
fn __raw_sys_copy(p: int): int {
  let f: () => string = __val(p)
  __ptr(__sys_dup(f))
}
fn __raw_sys_drop(p: int): int {
  let f: () => string = __val(p)
  __drop_val(f)
  0
}
fn __sys_call(f: () => string, slot: int) {
  let s = f()
  let _ = __host_agent_ctl(21, slot, __ptr(s), 0)
}

/// Format with a fixed number of decimals: (3.14159).fixed(2) is "3.14".
fn float.fixed(x: float, digits: int): string => __host_float_fixed(x, digits)
/// The IEEE 754 bits of x as an i64 (for writing a float out byte by byte); floatFromBits turns them back.
fn float.bits(x: float): i64 => __f64_bits(x)
/// The float whose IEEE 754 bits are b: floatFromBits(x.bits()) is x.
fn floatFromBits(b: i64): float => __f64_from_bits(b)

/// A float in [0, 1). Fast and not for secrets (Math.random on tin run): use randomBytes for keys, tokens and salts.
fn random(): float => __host_random()
fn randomInt(from: int, to: int): int => from + int(random() * float(to - from))

// ── time, io ─────────────────────────────────────────────────────────────

/// Unix time in milliseconds, from the wall clock (for dates and signatures; use now() to measure time).
fn unixMillis(): float => __host_wall_ms()

/// Time since the program started.
fn now(): Duration => __host_now()

/// From here on, now(), unixMillis(), sleep and within run on a clock only this program sees, with unixMillis() at
/// \`start\` (Unix ms) now. It moves only by advanceClock, or when every task is waiting on it: then it jumps to the next
/// sleep's end, so tasks wake in the order of their deadlines with no real waiting. For tests of timeouts, retries, rates:
/// only tests may call it (from main or a tool it is a compile error).
fn fakeClock(start: float) {
  __host_clock_fake(start)
}

/// Move the fake clock forward (fakeClock first): sleeps and withins that end by then wake, in order.
fn advanceClock(by: Duration) {
  __host_clock_advance(by)
}

/// Suspend this task; other tasks keep running.
fn sleep(time: Duration) {
  __host_sleep(time)
}

/// Wait at most the given time for a task. Some(result) if it finished in time;
/// otherwise the task is stopped, along with everything it started, and the answer is None.
/// The time a task ran before spawn returned counts too, so work that never pauses and takes longer is None.
fn within<T>(t: Task<T>, limit: Duration): Option<T> {
  if __host_task_wait(__ptr(t), limit) {
    if t.stopped() { return None }
    return Some(await t)
  }
  t.stop()
  None
}

/// Values that arrive over time: a device's events, mesh samples, or whatever a function gives on demand. A stream
/// is a resource: every holder reads the same one. "for x in s" takes each value as it comes and ends when the stream
/// ends; s.within(limit) waits at most that long for the next one.
resource type Stream<T> = { __pull: (Duration) => Result<Option<T>, string>, __done: bool }

/// A stream from a function that gives the next value within the time it is given: Ok(Some(v)), Ok(None) when none
/// came in time, Err once there will be no more (the error says why).
fn stream<T>(pull: (Duration) => Result<Option<T>, string>): Stream<T> => Stream { __pull: pull, __done: false }

/// The next value, waiting as long as it takes; None once the stream has ended (what a for loop over it calls).
fn Stream.next<T>(s: inout Stream<T>): Option<T> {
  while !s.__done {
    match (s.__pull)(1s) {
      Ok(Some(v)) => return Some(v)
      Ok(None) => {}
      Err(_) => { s.__done = true }
    }
  }
  None
}

/// The next value within limit: Ok(Some(v)), Ok(None) when none came in time, Err once the stream has ended.
fn Stream.within<T>(s: Stream<T>, limit: Duration): Result<Option<T>, string> {
  if s.__done { return Err("the stream has ended") }
  match (s.__pull)(limit) {
    Ok(v) => Ok(v)
    Err(e) => {
      s.__done = true
      Err(e)
    }
  }
}

/// Has the stream ended?
fn Stream.ended<T>(s: Stream<T>): bool => s.__done

/// Print a line on stderr (diagnostics, progress), not stdout.
fn eprint(s: string) {
  __host_eprint(s)
}

fn input(prompt: string): string => __host_input(prompt)
/// Print \`text\`, then the next line the user types: Some(line), or None once input has ended (Ctrl-D, the end of a
/// pipe). \`while true { match prompt("> ") { Some(q) => …, None => break } }\` is a chat loop that ends cleanly.
fn prompt(text: string): Option<string> {
  let line = __host_input(text)
  if line.len == 0 && __host_input_ended() { return None }
  Some(line)
}
/// The next line of input without its newline, or None once input has ended. Unlike input(""), a blank
/// line is Some(""), so \`while true { match readLine() { Some(l) => …, None => break } }\` reads all of stdin.
/// A line ends at a line feed (a carriage return just before it is dropped) on every host, so a JSON line keeps
/// a U+2028 in its text.
fn readLine(): Option<string> {
  let line = __host_input("")
  if line.len == 0 && __host_input_ended() { return None }
  Some(line)
}
fn env(name: string): string {
  if __grant("env", name).len > 0 { return "" }
  __host_env(name)
}

// grants (src/grants.ts): before the host is asked, every grant the running code is inside must allow it

/// "" when every grant the running code is inside allows kind on arg; else why not, for an Err.
fn __grant_check(kind: string, arg: string): string {
  let m = __grants_get()
  if m == 0 || (m & __grants_runtime()) != 0 { return "" }
  let lines = __grants_table().split("\n")
  let want = __grant_subject(kind, arg)
  if (kind == "fs.read" || kind == "fs.write") && __host_fs_real(arg).len == 0 {
    // where the host cannot resolve links (WASI), a path through one is refused: its target is not known here
    let link = __grant_link_in(want)
    if link.len > 0 { return "refused: {link} is a link, which grants follow only where the host resolves links (tin run, native)" }
  }
  var b = 0
  while b < 31 {
    if (__shr_u(m, b) & 1) == 1 {
      let tag = "{b}"
      var owner = ""
      var listed = ""
      var ok = false
      for line in lines {
        let f = line.split("\t")
        if f.len == 3 && f[0] == tag {
          if f[1] == "@" {
            owner = f[2]
          } else if f[1] == kind {
            listed = if listed.len == 0 { "\"" + f[2] + "\"" } else { listed + ", \"" + f[2] + "\"" }
            if f[2] == "*" || __grant_match(kind, f[2], want) { ok = true }
          }
        }
      }
      if !ok {
        if listed.len == 0 { return "refused: {owner} does not grant {kind} ({arg})" }
        return "refused: {kind} {want} is outside the grants of {owner}: {kind}({listed})"
      }
    }
    b += 1
  }
  ""
}

/// What a grant is compared with: a path made absolute with its links resolved, a URL's host, the rest as given.
fn __grant_subject(kind: string, arg: string): string {
  if kind == "fs.read" || kind == "fs.write" { return __grant_real(arg) }
  if kind == "net.fetch" || kind == "net.connect" { return __grant_host(arg) }
  arg
}

fn __grant_match(kind: string, granted: string, want: string): bool {
  if kind == "fs.read" || kind == "fs.write" {
    let g = __grant_real(granted)
    return g == "/" || want == g || want.startsWith(g + "/")
  }
  if kind == "net.fetch" || kind == "net.connect" { return __grant_host_match(__grant_host(granted), want) }
  granted == want
}

/// A path as the grants check compares it: absolute with its links resolved where the host can say (tin run, native),
/// else as written with . and .. taken out (WASI, whose preopens bound every path; the browser's files).
fn __grant_real(p: string): string {
  let r = __host_fs_real(p)
  if r.len > 0 { return r }
  let abs = p.startsWith("/")
  var out: string[] = []
  for part in p.split("/") {
    if part == ".." {
      if out.len > 0 && out[out.len - 1] != ".." { out.pop() } else if !abs { out.push("..") }
    } else if part != "" && part != "." { out.push(part) }
  }
  let body = join(out, "/")
  if abs { "/" + body } else if body.len == 0 { "." } else { body }
}

/// The first part of a normalized path that is a link ("" when none is).
fn __grant_link_in(p: string): string {
  var at = if p.startsWith("/") { 1 } else { 0 }
  while at <= p.len {
    var end = __find(p, "/", at)
    if end < 0 { end = p.len }
    let part = p.slice(0, end)
    if part.len > 0 && part != "/" {
      let info = __host_fs_info(part)
      if info.byteAt(0) == 43 && info.len > 18 && info.byteAt(18) == 1 { return part }
    }
    at = end + 1
  }
  ""
}

/// "https://me@API.example.com:8443/x?q" is "api.example.com:8443" (the port only when it is written).
fn __grant_host(url: string): string {
  var s = url
  let scheme = s.indexOf("://")
  if scheme >= 0 { s = s.slice(scheme + 3, s.len) }
  var end = s.len
  var i = 0
  while i < s.len {
    let c = s.byteAt(i)
    if c == 47 || c == 63 || c == 35 {
      end = i
      i = s.len
    }
    i += 1
  }
  s = s.slice(0, end)
  let at = s.lastIndexOf("@")
  if at >= 0 { s = s.slice(at + 1, s.len) }
  s.lower()
}

/// A host and the port written after it ("" when none); an IPv6 address is in brackets.
fn __grant_port(h: string): (string, string) {
  let c = h.lastIndexOf(":")
  if c < 0 || h.endsWith("]") { return (h, "") }
  let port = h.slice(c + 1, h.len)
  if port.len == 0 { return (h, "") }
  for k in 0..port.len {
    if port.byteAt(k) < 48 || port.byteAt(k) > 57 { return (h, "") }
  }
  (h.slice(0, c), port)
}

/// pattern: a host, *.host for its subdomains or * for any, with a port when only that port is granted.
fn __grant_host_match(pattern: string, want: string): bool {
  let p = __grant_port(pattern)
  let w = __grant_port(want)
  if p.1.len > 0 && p.1 != w.1 { return false }
  if p.0 == "*" { return true }
  if p.0.startsWith("*.") { return w.0.endsWith(p.0.slice(1, p.0.len)) }
  p.0 == w.0
}

/// host:port for a grants check (an IPv6 address in brackets).
fn __grant_hostport(host: string, port: int): string {
  if host.contains(":") && !host.startsWith("[") { "[{host}]:{port}" } else { "{host}:{port}" }
}
/// The program's command-line arguments: \`tin run f.tin a b\` gives ["a", "b"].
fn args(): string[] {
  let all = __host_args()
  if all.len == 0 { return [] }
  all.split("\0")
}

/// Runs \`body\` inside a telemetry span named \`name\` and returns what it returns. Written
/// \`span("load") { ... }\` as well. Agent calls, tool calls and fetch() inside become its children.
/// Without telemetry (no OTEL_* configuration) it just runs \`body\`.
fn span<T>(name: string, body: () => T): T {
  let id = __host_span_start(name)
  let r = body()
  __host_span_end(id)
  r
}

fn __span_void(name: string, body: () => void) {
  let id = __host_span_start(name)
  body()
  __host_span_end(id)
}

/// Sets an attribute on the innermost \`span\` the code runs in (nothing without telemetry).
/// Values are exported as text (a key written \`"#name"\` exports an integer); secrets read with env() are redacted.
fn spanAttr(key: string, value: string) {
  __host_span_attr(key, value)
}

fn fetch(url: string): Result<string, string> {
  let no = __grant("net.fetch", url)
  if no.len > 0 { return Err(no) }
  let reply = __host_fetch(url)
  let body = reply.slice(1, reply.len)
  if reply.byteAt(0) == 43 { Ok(body) } else { Err(body) }
}

/// The mesh's raw replies, for std/mesh (import "std/mesh"): '+' then the answer, or '-' then why. Needs \`mesh\`.
fn __mesh_reply(reply: string): Result<string, string> {
  let body = reply.slice(1, reply.len)
  if reply.byteAt(0) == 43 { Ok(body) } else { Err(body) }
}
fn __mesh_peers(): Result<string, string> => __mesh_reply(__host_mesh_peers())
fn __mesh_ask(peer: string, text: string, limit: Duration): Result<string, string> => __mesh_reply(__host_mesh_ask(peer, text, limit))
fn __mesh_put(key: string, json: string): Result<string, string> => __mesh_reply(__host_mesh_put(key, json))
fn __mesh_sub(key: string): int => __host_mesh_sub(key)
fn __mesh_events(tenant: string, device: string): int => __host_mesh_events(tenant, device)
fn __mesh_next(h: int, limit: Duration): Result<string, string> => __mesh_reply(__host_mesh_next(h, limit))
fn __mesh_estop(tenant: string, selector: string): Result<string, string> => __mesh_reply(__host_mesh_estop(tenant, selector))
fn __mesh_serve(name: string, open: bool): Result<string, string> => __mesh_reply(__host_mesh_serve(name, if open { 1 } else { 0 }))
fn __mesh_take(h: int, limit: Duration): Result<string, string> => __mesh_reply(__host_mesh_take(h, limit))
fn __mesh_devices(tenant: string, limit: Duration): Result<string, string> => __mesh_reply(__host_mesh_devices(tenant, limit))
fn __mesh_rpc(tenant: string, device: string, name: string, args: string, limit: Duration): Result<string, string> => __mesh_reply(__host_mesh_rpc(tenant, device, name, args, limit))
fn __mesh_act(tenant: string, device: string, args: string, limit: Duration): Result<string, string> => __mesh_reply(__host_mesh_act(tenant, device, args, limit))
fn __mesh_answer(h: int, turn: string, text: string, ok: bool): Result<string, string> => __mesh_reply(__host_mesh_answer(h, turn, text, if ok { 1 } else { 0 }))
/// Answer asks from the mesh with this agent, as peer \`name\`: signed asks only, as mesh.serve(name) does (this machine
/// needs a mesh identity: tin mesh cert NAME). Each ask is a question of its own, and its answer goes back. It runs until
/// the program stops; a question that fails ends it, as a.ask does. Needs \`mesh.serve\`.
fn Agent.serve(a: Agent, name: string): Result<bool, string> => __agent_serve(a, name, false)
/// serve() for asks no one signed (tiny-tech, devduck): only on a network the person running it vouches for
/// (TIN_MESH_TRUSTED=1). While it serves, the program may not ask or publish on the mesh itself.
fn Agent.serveOpen(a: Agent, name: string): Result<bool, string> => __agent_serve(a, name, true)
fn __agent_serve(a: Agent, name: string, open: bool): Result<bool, string> {
  let h = parseInt(__mesh_serve(name, open)?).or(0)
  while true {
    let text = __mesh_take(h, 60s)?
    if text.len > 0 {
      let ask = parseJson(text)?
      let answer: string = a.ask(ask.field("text").asStr().or(""))
      __mesh_answer(h, ask.field("turn").asStr().or(""), answer, true)?
    }
  }
  Ok(true)
}
fn __mesh_mount(tenant: string, device: string, record: string, w: int, real: bool): Result<string, string> => __mesh_reply(__host_mesh_mount(tenant, device, record, w, if real { 1 } else { 0 }))
fn __mesh_emit(h: int, name: string, json: string): Result<string, string> => __mesh_reply(__host_mesh_emit(h, name, json))

/// A file's bytes. Needs \`fs.read\`. Err says why (no such file, a directory, no permission...).
fn readBytes(path: string): Result<Bytes, string> {
  let no = __grant("fs.read", path)
  if no.len > 0 { return Err(no) }
  let reply = __host_fs_read(path)
  // the bytes after the +/- mark, cut as bytes: a binary file may start inside what UTF-8 calls a character
  let body = Bytes { __s: reply }.slice(1, reply.len)
  if reply.byteAt(0) == 43 { Ok(body) } else { Err(body.text().or("could not read {path}")) }
}

/// A file's text (it must be UTF-8). Needs \`fs.read\`.
fn readFile(path: string): Result<string, string> {
  let b = readBytes(path)?
  match b.text() {
    Ok(t) => Ok(t),
    Err(_) => Err("{path} is not UTF-8 text: read it with readBytes"),
  }
}

/// Write bytes to a file, replacing it (its directory must exist). Ok is the number of bytes. Needs \`fs.write\`.
fn writeBytes(path: string, data: Bytes): Result<int, string> {
  let no = __grant("fs.write", path)
  if no.len > 0 { return Err(no) }
  let err = __host_fs_write(path, data.__s)
  if err.len == 0 { Ok(data.__s.len) } else { Err(err) }
}

/// Write text to a file as UTF-8, replacing it. Ok is the number of bytes. Needs \`fs.write\`.
fn writeFile(path: string, text: string): Result<int, string> => writeBytes(path, text.bytes())

/// Is there a file or directory at path? Needs \`fs.read\`.
fn exists(path: string): bool => __grant("fs.read", path).len == 0 && __host_fs_stat(path) > 0

/// Is path a directory? Needs \`fs.read\`.
fn isDir(path: string): bool => __grant("fs.read", path).len == 0 && __host_fs_stat(path) == 2

/// The names in a directory (no \`.\` or \`..\`), sorted. Needs \`fs.read\`.
fn listDir(path: string): Result<string[], string> {
  let no = __grant("fs.read", path)
  if no.len > 0 { return Err(no) }
  let reply = __host_fs_list(path)
  let body = reply.slice(1, reply.len)
  if reply.byteAt(0) != 43 { return Err(body) }
  if body.len == 0 { return Ok([]) }
  Ok(body.split("\n").sort())
}

/// What stat found: a file, a directory, or neither (a device, a socket...); its size in bytes and when it last changed.
/// isLink: path itself is a symbolic link (the rest describe what it names).
type FileStat = { isFile: bool, isDir: bool, isLink: bool, size: i64, modified: float }

fn __le64(b: Bytes, at: int): i64 {
  var x: i64 = 0
  for k in 0..8 { x = x * 256 + i64(b.at(at + 7 - k)) }
  x
}

/// What is at path, following links: kind, size and last change (\`modified\`, unix ms like \`unixMillis()\`). Needs \`fs.read\`.
fn stat(path: string): Result<FileStat, string> {
  let no = __grant("fs.read", path)
  if no.len > 0 { return Err(no) }
  let reply = __host_fs_info(path)
  let b = Bytes { __s: reply }
  if reply.byteAt(0) != 43 { return Err(b.slice(1, b.len).text().or("could not stat {path}")) }
  let k = b.at(1)
  Ok(FileStat { isFile: k == 102, isDir: k == 100, isLink: b.at(18) == 1, size: __le64(b, 2), modified: float(__le64(b, 10)) })
}

/// Make one directory (its parent must exist; Err if path is already there). Ok is the path. Needs \`fs.write\`.
fn mkdir(path: string): Result<string, string> {
  let no = __grant("fs.write", path)
  if no.len > 0 { return Err(no) }
  let err = __host_fs_mkdir(path)
  if err.len == 0 { Ok(path) } else { Err(err) }
}

fn __no_trailing_slash(p: string): string {
  var n = p.len
  while n > 1 && p.byteAt(n - 1) == 47 { n -= 1 }
  p.slice(0, n)
}

/// Make a directory and any parents it needs; Ok when it is already a directory. Ok is the path. Needs \`fs.write\`.
fn mkdirAll(path: string): Result<string, string> {
  let no = __grant("fs.write", path)
  if no.len > 0 { return Err(no) }
  if isDir(path) { return Ok(path) }
  let p = __no_trailing_slash(path)
  if exists(p) { return Err("{p}: not a directory") }
  let cut = p.lastIndexOf("/")
  if cut > 0 { mkdirAll(p.slice(0, cut))? }
  let err = __host_fs_mkdir(p)
  // another program may have made it in between: that is fine
  if err.len == 0 || isDir(p) { Ok(path) } else { Err(err) }
}

/// Remove a file, a link (not what it names) or an empty directory. Ok is the path. Needs \`fs.write\`.
fn remove(path: string): Result<string, string> {
  let no = __grant("fs.write", path)
  if no.len > 0 { return Err(no) }
  let err = __host_fs_remove(path)
  if err.len == 0 { Ok(path) } else { Err(err) }
}

/// Remove path and, for a directory, everything in it (a link is removed, never followed); Ok when nothing is
/// there. Ok is the path. Needs \`fs.read\` and \`fs.write\`.
fn removeAll(path: string): Result<string, string> {
  let no = __grant("fs.write", path)
  if no.len > 0 { return Err(no) }
  let err = __host_fs_remove(path)
  if err.len == 0 || __host_fs_stat(path) == 0 { return Ok(path) }
  if !isDir(path) { return Err(err) }
  let p = __no_trailing_slash(path)
  for name in listDir(p)? { removeAll(p + "/" + name)? }
  let again = __host_fs_remove(p)
  if again.len == 0 { Ok(path) } else { Err(again) }
}

/// A new empty directory only this program uses, under $TMPDIR (else /tmp): Ok is its path. Remove it with
/// removeAll when done. Needs \`fs.write\` (and \`env\`, \`random\` for its name); under WASI, give that directory with --dir.
fn tempDir(): Result<string, string> {
  let base = __no_trailing_slash(if env("TMPDIR") != "" { env("TMPDIR") } else { "/tmp" })
  var last = ""
  for i in 0..16 {
    // mkdir fails when the name is taken, so two programs never share one
    let name = base + "/tin-{int(random() * 2147483647.0)}-{i}"
    let no = __grant("fs.write", name)
    if no.len > 0 { return Err(no) }
    let err = __host_fs_mkdir(name)
    if err.len == 0 { return Ok(name) }
    last = err
    if !last.endsWith("already exists") { return Err(last) }
  }
  Err(last)
}

/// Move or rename a file or directory, replacing a file at \`to\`. Ok is \`to\`. Needs \`fs.write\`.
fn rename(from: string, to: string): Result<string, string> {
  let no = __grant("fs.write", from)
  if no.len > 0 { return Err(no) }
  let no2 = __grant("fs.write", to)
  if no2.len > 0 { return Err(no2) }
  let err = __host_fs_rename(from, to)
  if err.len == 0 { Ok(to) } else { Err(err) }
}

/// Add bytes to the end of a file, making it if needed. Ok is the number of bytes added. Needs \`fs.write\`.
fn appendBytes(path: string, data: Bytes): Result<int, string> {
  let no = __grant("fs.write", path)
  if no.len > 0 { return Err(no) }
  let err = __host_fs_append(path, data.__s)
  if err.len == 0 { Ok(data.__s.len) } else { Err(err) }
}

/// Add text to the end of a file as UTF-8, making it if needed. Ok is the number of bytes added. Needs \`fs.write\`.
fn appendFile(path: string, text: string): Result<int, string> => appendBytes(path, text.bytes())

/// {a,b} alternatives, expanded (nested ones too): "src/{a,b{c,d}}.tin" → src/a.tin, src/bc.tin, src/bd.tin
fn __glob_braces(p: string): Result<string[], string> {
  var depth = 0
  var open = -1
  var i = 0
  while i < p.len {
    let c = p.byteAt(i)
    if c == 92 { i += 1 } else if c == 123 {
      if depth == 0 { open = i }
      depth += 1
    } else if c == 125 && depth > 0 {
      depth -= 1
      if depth == 0 {
        // the alternatives between open and i, split at top-level commas
        var alts: string[] = []
        var d = 0
        var from = open + 1
        for k in open + 1..i {
          let b = p.byteAt(k)
          if b == 123 { d += 1 } else if b == 125 { d -= 1 } else if b == 44 && d == 0 {
            alts.push(p.slice(from, k))
            from = k + 1
          }
        }
        alts.push(p.slice(from, i))
        var out: string[] = []
        for a in alts {
          for x in __glob_braces(p.slice(0, open) + a + p.slice(i + 1, p.len))? { out.push(x) }
        }
        return Ok(out)
      }
    }
    i += 1
  }
  if depth > 0 { return Err("glob: '{p}' has a \{ without a }") }
  Ok([p])
}

/// Does name match one path segment of a pattern (* ? [set] and \\x for a literal x)? Err for a [ without ].
fn __glob_match(pat: string, name: string): Result<bool, string> {
  var p = 0
  var n = 0
  var starP = -1
  var starN = 0
  while n < name.len {
    if p < pat.len {
      let c = pat.byteAt(p)
      if c == 42 {
        starP = p
        starN = n
        p += 1
        continue
      }
      // the length of the character at n (UTF-8), so ? and [set] take one character, not one byte
      let b0 = name.byteAt(n)
      let w = if b0 < 128 { 1 } else if b0 >= 240 { 4 } else if b0 >= 224 { 3 } else { 2 }
      if c == 63 {
        p += 1
        n += w
        continue
      }
      if c == 91 {
        var q = p + 1
        let neg = q < pat.len && (pat.byteAt(q) == 33 || pat.byteAt(q) == 94)
        if neg { q += 1 }
        var hit = false
        var first = true
        while q < pat.len && (first || pat.byteAt(q) != 93) {
          first = false
          let lo = pat.byteAt(q)
          if q + 2 < pat.len && pat.byteAt(q + 1) == 45 && pat.byteAt(q + 2) != 93 {
            if b0 >= lo && b0 <= pat.byteAt(q + 2) { hit = true }
            q += 3
          } else {
            if b0 == lo { hit = true }
            q += 1
          }
        }
        if q >= pat.len { return Err("glob: '{pat}' has a [ without a ]") }
        if hit != neg {
          p = q + 1
          n += w
          continue
        }
      } else if c == 92 && p + 1 < pat.len && pat.byteAt(p + 1) == b0 {
        p += 2
        n += 1
        continue
      } else if c == b0 {
        p += 1
        n += 1
        continue
      }
    }
    // a mismatch: let the last * take one more byte, or fail
    if starP < 0 { return Ok(false) }
    p = starP + 1
    starN += 1
    n = starN
  }
  while p < pat.len && pat.byteAt(p) == 42 { p += 1 }
  Ok(p == pat.len)
}

fn __glob_magic(seg: string): bool => seg.contains("*") || seg.contains("?") || seg.contains("[") || seg.contains("\\")

/// join for display: "" is the current directory
fn __glob_join(dir: string, name: string): string => if dir == "" { name } else if dir.endsWith("/") { dir + name } else { dir + "/" + name }

fn __glob_walk(dir: string, segs: string[], i: int, out: inout string[]): Result<int, string> {
  if i == segs.len {
    if dir != "" { out.push(dir) }
    return Ok(0)
  }
  let seg = segs[i]
  let here = if dir == "" { "." } else { dir }
  if seg == "**" {
    // no directory at all, then into each subdirectory (not .hidden ones, never through a link: no loops); a
    // trailing ** is everything below dir, not dir itself
    if i + 1 < segs.len { __glob_walk(dir, segs, i + 1, &out)? }
    for name in listDir(here).or([]) {
      if name.startsWith(".") { continue }
      let full = __glob_join(dir, name)
      if i + 1 == segs.len { out.push(full) }
      match stat(full) {
        Ok(fi) => if fi.isDir && !fi.isLink { __glob_walk(full, segs, i, &out)? }
        Err(_) => {}
      }
    }
    return Ok(0)
  }
  if !__glob_magic(seg) {
    let full = __glob_join(dir, seg)
    if exists(full) { __glob_walk(full, segs, i + 1, &out)? }
    return Ok(0)
  }
  for name in listDir(here).or([]) {
    // a name starting with . matches only a pattern that starts with . (as shells and Bun's Glob do)
    if name.startsWith(".") && !seg.startsWith(".") { continue }
    if __glob_match(seg, name)? {
      let full = __glob_join(dir, name)
      if i + 1 == segs.len || isDir(full) { __glob_walk(full, segs, i + 1, &out)? }
    }
  }
  Ok(0)
}

/// The paths that match a pattern, sorted. In one name: * any characters, ? one, [abc] [a-z] [!x] one of a set,
/// \\* a literal *; {a,b} either; ** any number of directories (hidden ones and links are not walked into). Names
/// starting with . match only a pattern that does. "src/**/*.tin", "/etc/*.conf", "{docs,examples}/**/*.md".
/// Directories that can't be read are skipped. Needs \`fs.read\`.
fn glob(pattern: string): Result<string[], string> {
  if pattern == "" { return Err("glob: empty pattern") }
  var out: string[] = []
  for p in __glob_braces(pattern)? {
    let abs = p.startsWith("/")
    var segs: string[] = []
    for s in p.split("/") {
      if s != "" && s != "." { segs.push(s) }
    }
    __glob_walk(if abs { "/" } else { "" }, segs, 0, &out)?
  }
  // sorted, each path once (** and overlapping {a,b} can reach one twice)
  let sorted = out.sort()
  var once: string[] = []
  for x in sorted {
    if once.len == 0 || once[once.len - 1] != x { once.push(x) }
  }
  Ok(once)
}

/// What a finished program left: its exit status (128 + the signal when one stopped it) and what it wrote.
type ExecResult = { status: int, stdout: string, stderr: string }

fn __exec_args(args: string[]): string {
  var out = ""
  let nul = bytesOf([0]).__s
  for a in args { out = out + a + nul }
  out
}

/// Run a program and wait for it: cmd is looked up on PATH (or a path with a /), args go to it as they are (no shell).
/// Its stdout and stderr come back in the ExecResult (bytes that are not UTF-8 as U+FFFD); a program that ran and
/// failed is Ok with that status.
/// Err only when it could not start (no such program, not allowed). Needs \`proc\`.
fn exec(cmd: string, args: string[]): Result<ExecResult, string> {
  let no = __grant("proc", cmd)
  if no.len > 0 { return Err(no) }
  __exec_reply(__host_proc_run(cmd, __exec_args(args), false))
}

fn __exec_reply(reply: string): Result<ExecResult, string> {
  if reply.byteAt(0) != 43 { return Err(reply.slice(1, reply.len)) }
  let nl = reply.indexOf("\n")
  let status = parseInt(reply.slice(1, nl)).or(0)
  let rest = reply.slice(nl + 1, reply.len)
  let nl2 = rest.indexOf("\n")
  let n = parseInt(rest.slice(0, nl2)).or(0)
  let body = Bytes { __s: rest }.slice(nl2 + 1, rest.len)
  // a program may write any bytes: text that is not UTF-8 becomes U+FFFD, so the strings stay strings
  let out = body.slice(0, n).textLossy()
  let err = body.slice(n, body.__s.len).textLossy()
  Ok(ExecResult { status, stdout: out, stderr: err })
}

/// Run a program on this program's own terminal (its stdin, stdout and stderr) and wait: Ok is its exit status.
/// Err only when it could not start. Needs \`proc\`.
fn execInherit(cmd: string, args: string[]): Result<int, string> {
  let no = __grant("proc", cmd)
  if no.len > 0 { return Err(no) }
  let reply = __host_proc_run(cmd, __exec_args(args), true)
  if reply.byteAt(0) != 43 { return Err(reply.slice(1, reply.len)) }
  Ok(parseInt(reply.slice(1, reply.indexOf("\n"))).or(0))
}

/// A program to run with options, set one at a time (as Rust's std::process::Command and Go's exec.Cmd): make one with
/// \`command(cmd, args)\`, then \`.cwd(dir)\`, \`.env(name, value)\`, \`.clearEnv()\`, \`.stdin(text)\`, \`.timeout(5s)\`, and \`.run()\`.
type ExecCommand = { cmd: string, args: string[], __cwd: string, __env: (string, string)[], __clear: bool, __stdin: Bytes, __timeout: int }

/// An ExecCommand for cmd with args (no shell): nothing runs until .run() or .runInherit().
fn command(cmd: string, args: string[]): ExecCommand => ExecCommand { cmd, args, __cwd: "", __env: [], __clear: false, __stdin: "".bytes(), __timeout: 0 }

/// Run it in this directory (default: this program's).
fn ExecCommand.cwd(c: ExecCommand, dir: string): ExecCommand {
  var x = c
  x.__cwd = dir
  x
}

/// Set one environment variable for it (on top of this program's environment, unless .clearEnv()).
fn ExecCommand.env(c: ExecCommand, name: string, value: string): ExecCommand {
  var x = c
  x.__env.push((name, value))
  x
}

/// Start it with no environment except what .env() sets.
fn ExecCommand.clearEnv(c: ExecCommand): ExecCommand {
  var x = c
  x.__clear = true
  x
}

/// What it reads on its standard input (default: nothing; it sees the end of input at once).
fn ExecCommand.stdin(c: ExecCommand, text: string): ExecCommand => c.stdinBytes(text.bytes())

/// Bytes for its standard input.
fn ExecCommand.stdinBytes(c: ExecCommand, data: Bytes): ExecCommand {
  var x = c
  x.__stdin = data
  x
}

/// Stop it (SIGKILL) if it runs longer than this; run() is then Err("<cmd>: timed out after ...").
fn ExecCommand.timeout(c: ExecCommand, limit: Duration): ExecCommand {
  var x = c
  x.__timeout = max(1, int(limit / 1ms))
  x
}

fn __command_opts(c: ExecCommand): Result<string, string> {
  let nul = bytesOf([0]).__s
  for kv in c.__env {
    if kv.0 == "" || kv.0.contains("=") || kv.0.contains(nul) { return Err("{c.cmd}: '{kv.0}' is not an environment variable name") }
    if kv.1.contains(nul) { return Err("{c.cmd}: the value of {kv.0} has a NUL byte") }
  }
  if c.__cwd.contains(nul) { return Err("{c.cmd}: the directory has a NUL byte") }
  var out = c.__cwd + nul + "{c.__timeout}" + nul + (if c.__clear { "1" } else { "0" }) + nul
  for kv in c.__env { out = out + kv.0 + "=" + kv.1 + nul }
  Ok(out)
}

/// Run it and wait, as exec does: Ok(ExecResult) with its status, stdout and stderr; Err when it could not start
/// (no such program, no such directory) or ran past its timeout. Needs \`proc\`.
fn ExecCommand.run(c: ExecCommand): Result<ExecResult, string> {
  let no = __grant("proc", c.cmd)
  if no.len > 0 { return Err(no) }
  let reply = __host_proc_run2(c.cmd, __exec_args(c.args), __command_opts(c)?, c.__stdin.__s, false)
  __exec_reply(reply)
}

/// Run it on this program's terminal (stdout and stderr; stdin too unless .stdin() set it) and wait: Ok is its
/// exit status. Needs \`proc\`.
fn ExecCommand.runInherit(c: ExecCommand): Result<int, string> {
  let no = __grant("proc", c.cmd)
  if no.len > 0 { return Err(no) }
  let reply = __host_proc_run2(c.cmd, __exec_args(c.args), __command_opts(c)?, c.__stdin.__s, true)
  if reply.byteAt(0) != 43 { return Err(reply.slice(1, reply.len)) }
  Ok(parseInt(reply.slice(1, reply.indexOf("\n"))).or(0))
}

/// A program that is running (ExecCommand.start, as Go's cmd.Start): write to its stdin, read its stdout and stderr as they come, wait for it.
type ExecProcess = { cmd: string, __h: int }

/// Start it and return at once (its .timeout does not apply: stop it with kill). Err when it cannot start. Needs \`proc\`.
fn ExecCommand.start(c: ExecCommand): Result<ExecProcess, string> {
  let no = __grant("proc", c.cmd)
  if no.len > 0 { return Err(no) }
  let h = __host_proc_spawn(c.cmd, __exec_args(c.args), __command_opts(c)?)
  if h == 0 { return Err(__host_proc_error()) }
  Ok(ExecProcess { cmd: c.cmd, __h: h })
}

fn __proc_read(p: ExecProcess, what: int): Option<Bytes> {
  let r = __host_proc_read(p.__h, what)
  if r.byteAt(0) != 43 { return None }
  Some(Bytes { __s: r }.slice(1, r.len))
}

/// The next bytes it wrote to stdout, as they arrive; None once it closed stdout.
fn ExecProcess.read(p: ExecProcess): Option<Bytes> => __proc_read(p, 1)

/// The next bytes it wrote to stderr; None once it closed stderr.
fn ExecProcess.readErr(p: ExecProcess): Option<Bytes> => __proc_read(p, 2)

/// The next line of its stdout, without the line break (bytes that are not UTF-8 as U+FFFD); None at the end.
fn ExecProcess.readLine(p: ExecProcess): Option<string> => __proc_read(p, 3).map((b) => b.textLossy())

/// Send text to its stdin. Err once it closed it.
fn ExecProcess.write(p: ExecProcess, text: string): Result<int, string> => p.writeBytes(text.bytes())

/// Send bytes to its stdin. Err once it closed it.
fn ExecProcess.writeBytes(p: ExecProcess, data: Bytes): Result<int, string> {
  let err = __host_proc_write(p.__h, data.__s)
  if err.len == 0 { Ok(data.len) } else { Err("{p.cmd}: {err}") }
}

/// Close its stdin: it sees the end of its input.
fn ExecProcess.closeStdin(p: ExecProcess) {
  __host_proc_close(p.__h)
}

/// Close its stdin, wait for it to exit, and give its status (128 + the signal when one stopped it).
fn ExecProcess.wait(p: ExecProcess): Result<int, string> {
  let s = __host_proc_wait(p.__h)
  if s < 0 { Err("{p.cmd}: already waited for") } else { Ok(s) }
}

/// Stop it now (SIGKILL); wait() then gives 137.
fn ExecProcess.kill(p: ExecProcess) {
  __host_proc_kill(p.__h)
}

/// An HTTP response. The body arrives in chunks: read() them, or take it whole with body()/text().
type HttpResponse = { status: int, headers: Map<string, string>, __h: int }

/// A WebSocket connection from wsConnect: send text or bytes, recv the next message (None once it is closed),
/// or walk them with \`for msg in ws { … }\`.
type WsConn = { url: string, __h: int }

/// A message from a WebSocket: text or bytes.
type WsMessage =
  | WsText(string)
  | WsBinary(Bytes)

/// Open a WebSocket (ws:// or wss://) and wait for the handshake, at most 30 s. Needs \`net.fetch\`. headers are (name,
/// value) pairs sent with the handshake (a token, a subprotocol): wsConnect("wss://host/ws", [("authorization", "Bearer ...")])
fn wsConnect(url: string, headers: (string, string)[]): Result<WsConn, string> => wsConnectWithin(url, headers, 30s)

/// Open a WebSocket as wsConnect does, giving up when the handshake has not finished within d.
fn wsConnectWithin(url: string, headers: (string, string)[], d: Duration): Result<WsConn, string> {
  let scheme = url.slice(0, max(0, url.indexOf("://"))).lower()
  if url.indexOf("://") < 0 || !(scheme == "ws" || scheme == "wss" || scheme == "http" || scheme == "https") { return Err("{url}: a WebSocket URL starts with ws:// or wss://") }
  if url.contains("#") { return Err("{url}: a WebSocket URL cannot have a #fragment") }
  let no = __grant("net.fetch", url)
  if no.len > 0 { return Err(no) }
  var head = ""
  for kv in headers {
    if kv.0.contains("\n") || kv.0.contains(":") || kv.1.contains("\n") || kv.1.contains("\r") { return Err("header '{kv.0}' has a line break or a colon in the wrong place") }
    head = head + kv.0 + ": " + kv.1 + "\n"
  }
  let h = __host_wsc_open(url, head, max(1, int(d / 1ms)))
  if h < 0 { return Err(__host_wsc_error(h)) }
  Ok(WsConn { url: url, __h: h })
}

/// Send one text message; its length on success.
fn WsConn.send(c: WsConn, text: string): Result<int, string> {
  let why = __host_wsc_send(c.__h, 1, text)
  if why != "" { return Err(why) }
  Ok(text.len)
}

/// Send one binary message; its length on success.
fn WsConn.sendBytes(c: WsConn, data: Bytes): Result<int, string> {
  let why = __host_wsc_send(c.__h, 2, data.__s)
  if why != "" { return Err(why) }
  Ok(data.len)
}

/// The next message, waiting for it; None once the other side has closed. Err when the connection failed.
fn WsConn.recv(c: WsConn): Result<Option<WsMessage>, string> {
  let k = __host_wsc_recv(c.__h)
  if k == 1 { return Ok(Some(WsText(__host_wsc_data(c.__h)))) }
  if k == 2 { return Ok(Some(WsBinary(Bytes { __s: __host_wsc_data(c.__h) }))) }
  if k == 0 { return Ok(None) }
  let why = __host_wsc_error(c.__h)
  Err(if why == "" { "the WebSocket is closed" } else { why })
}

/// The next message for \`for msg in ws { … }\`: the walk ends when the other side closes or the connection fails;
/// ws.error() then says which (None after a normal close).
fn WsConn.next(c: inout WsConn): Option<WsMessage> {
  match c.recv() {
    Ok(m) => m,
    Err(_) => None,
  }
}

/// Why the connection failed: Some(why), or None while it is fine or after a normal close.
fn WsConn.error(c: WsConn): Option<string> {
  let why = __host_wsc_error(c.__h)
  if why == "" { None } else { Some(why) }
}

/// Close it (normal closure).
fn WsConn.close(c: WsConn) {
  __host_wsc_close(c.__h)
}

/// A TCP connection (tcpConnect, or a TcpListener's accept). Needs net.connect / net.listen. What it reads came from
/// the other side: the compiler treats it as untrusted input.
type TcpConn = { remote: string, __h: int }

/// A listening TCP socket: accept() each connection, spawn a task to serve it.
type TcpListener = { port: int, __h: int }

/// Connect to host:port (10 s to connect). Needs net.connect; tin caps lists host:port when both are written here.
fn tcpConnect(host: string, port: int): Result<TcpConn, string> => tcpConnectWithin(host, port, 10s)

/// Connect to host:port, giving up after d.
fn tcpConnectWithin(host: string, port: int, d: Duration): Result<TcpConn, string> {
  if port < 1 || port > 65535 { return Err("port {port} is out of range (1 to 65535)") }
  if __grants_get() != 0 {
    let target = __grant_hostport(host, port)
    let no = __grant("net.connect", target)
    if no.len > 0 { return Err(no) }
  }
  let h = __host_tcp_connect(host, port, max(1, int(d / 1ms)))
  if h < 0 { return Err(__host_tcp_error(-h)) }
  Ok(TcpConn { remote: __host_tcp_remote(h), __h: h })
}

/// Listen on 127.0.0.1:port (0: any free port, l.port says which). Needs net.listen.
fn tcpListen(port: int): Result<TcpListener, string> => tcpListenOn("127.0.0.1", port)

/// Listen on address:port ("0.0.0.0" or "::" for every interface).
fn tcpListenOn(address: string, port: int): Result<TcpListener, string> {
  if port < 0 || port > 65535 { return Err("port {port} is out of range (0 to 65535)") }
  if __grants_get() != 0 {
    let p = "{port}"
    let no = __grant("net.listen", p)
    if no.len > 0 { return Err(no) }
  }
  let h = __host_tcp_listen(address, port)
  if h < 0 { return Err(__host_tcp_error(-h)) }
  Ok(TcpListener { port: __host_tcp_port(h), __h: h })
}

/// The next connection, waiting for it.
fn TcpListener.accept(l: TcpListener): Result<TcpConn, string> {
  let h = __host_tcp_accept(l.__h)
  if h < 0 { return Err(__host_tcp_error(-h)) }
  Ok(TcpConn { remote: __host_tcp_remote(h), __h: h })
}

/// Stop listening.
fn TcpListener.close(l: TcpListener) => __host_tcp_close(l.__h)

/// Send text (as UTF-8); its length in bytes.
fn TcpConn.write(c: TcpConn, text: string): Result<int, string> {
  let why = __host_tcp_write(c.__h, text)
  if why != "" { return Err(why) }
  Ok(text.len)
}

/// Send bytes; how many.
fn TcpConn.writeBytes(c: TcpConn, data: Bytes): Result<int, string> {
  let why = __host_tcp_write(c.__h, data.__s)
  if why != "" { return Err(why) }
  Ok(data.len)
}

/// The next bytes that arrive (at most max, at least one), waiting for them; None once the other side has closed.
fn TcpConn.read(c: TcpConn, max: int): Result<Option<Bytes>, string> {
  let k = __host_tcp_read(c.__h, max)
  if k == 1 { return Ok(Some(Bytes { __s: __host_tcp_data(c.__h) })) }
  if k == 0 { return Ok(None) }
  Err(__host_tcp_error(c.__h))
}

/// The next line (without its \n or \r\n), waiting for it; None at the end. A line over 1 MiB, or not UTF-8, is an Err.
fn TcpConn.readLine(c: TcpConn): Result<Option<string>, string> {
  let k = __host_tcp_line(c.__h)
  if k == 1 { return Ok(Some(__host_tcp_data(c.__h))) }
  if k == 0 { return Ok(None) }
  Err(__host_tcp_error(c.__h))
}

/// Every later read and write gives up (Err "timed out") after d.
fn TcpConn.timeout(c: TcpConn, d: Duration) => __host_tcp_timeout(c.__h, max(1, int(d / 1ms)))

/// Close the connection.
fn TcpConn.close(c: TcpConn) => __host_tcp_close(c.__h)

/// A UDP socket (udpBind): datagrams to and from anywhere, for telemetry and robots. Needs net.listen to bind and
/// net.connect to send. What arrives came from whoever sent it: untrusted input.
type UdpSocket = { port: int, __h: int }

/// One datagram: who sent it (address and port) and its bytes.
type Datagram = { from: string, port: int, data: Bytes }

/// A UDP socket on 127.0.0.1:port (0: any free port; s.port says which).
fn udpBind(port: int): Result<UdpSocket, string> => udpBindOn("127.0.0.1", port)

/// A UDP socket on address:port ("0.0.0.0" or "::" for every interface).
fn udpBindOn(address: string, port: int): Result<UdpSocket, string> {
  if port < 0 || port > 65535 { return Err("port {port} is out of range (0 to 65535)") }
  if __grants_get() != 0 {
    let p = "{port}"
    let no = __grant("net.listen", p)
    if no.len > 0 { return Err(no) }
  }
  let h = __host_udp_bind(address, port)
  if h < 0 { return Err(__host_udp_error(-h)) }
  Ok(UdpSocket { port: __host_udp_port(h), __h: h })
}

/// Send one datagram (at most 65507 bytes) to host:port; its length.
fn UdpSocket.sendTo(s: UdpSocket, host: string, port: int, data: Bytes): Result<int, string> {
  if data.len > 65507 { return Err("a datagram is at most 65507 bytes, not {data.len}") }
  if port < 1 || port > 65535 { return Err("port {port} is out of range (1 to 65535)") }
  if __grants_get() != 0 {
    let target = __grant_hostport(host, port)
    let no = __grant("net.connect", target)
    if no.len > 0 { return Err(no) }
  }
  let why = __host_udp_send(s.__h, host, port, data.__s)
  if why != "" { return Err(why) }
  Ok(data.len)
}

/// Send text (UTF-8) as one datagram.
fn UdpSocket.sendTextTo(s: UdpSocket, host: string, port: int, text: string): Result<int, string> => s.sendTo(host, port, Bytes { __s: text })

/// The next datagram, waiting for it (Err "timed out" after s.timeout).
fn UdpSocket.recvFrom(s: UdpSocket): Result<Datagram, string> {
  if __host_udp_recv(s.__h) != 1 { return Err(__host_udp_error(s.__h)) }
  Ok(Datagram { from: __host_udp_from(s.__h), port: __host_udp_from_port(s.__h), data: Bytes { __s: __host_udp_data(s.__h) } })
}

/// Every later recvFrom gives up (Err "timed out") after d.
fn UdpSocket.timeout(s: UdpSocket, d: Duration) => __host_udp_timeout(s.__h, max(1, int(d / 1ms)))

/// Close the socket.
fn UdpSocket.close(s: UdpSocket) => __host_udp_close(s.__h)

/// The addresses of host (IPv4 and IPv6, in the order the resolver gives). Needs net.connect.
fn resolve(host: string): Result<string[], string> {
  let no = __grant("net.connect", host)
  if no.len > 0 { return Err(no) }
  let r = __host_dns_resolve(host)
  if r.startsWith("-") { return Err(r.slice(1, r.len)) }
  Ok(r.slice(1, r.len).split("\n").filter((a: string) => a.len > 0))
}

/// Send an HTTP request and wait for the status line and headers (not the body).
/// headers are (name, value) pairs; header names in the response are lower-case. Needs \`net.fetch\`.
/// Err only when there is no response (DNS, refused, TLS...): a 404 or 500 is an Ok with that status.
fn http(method: string, url: string, headers: (string, string)[], body: Bytes): Result<HttpResponse, string> {
  let no = __grant("net.fetch", url)
  if no.len > 0 { return Err(no) }
  var head = ""
  for kv in headers {
    let k = kv.0
    let v = kv.1
    if k.contains("\n") || k.contains("\r") || k.contains(":") || v.contains("\n") || v.contains("\r") {
      return Err("header '{k}' has a line break or a colon in the wrong place")
    }
    head = head + k + ": " + v + "\n"
  }
  let h = __host_http_start(method, url, head, body.__s)
  if h < 0 { return Err(__host_http_error(h)) }
  let status = __host_http_head(h)
  if status < 0 {
    let msg = __host_http_error(h)
    __host_http_close(h)
    return Err(msg)
  }
  var hs: Map<string, string> = newMap()
  for line in __host_http_headers(h).split("\n") {
    let at = line.indexOf(": ")
    if at > 0 { hs[line.slice(0, at)] = line.slice(at + 2, line.len) }
  }
  Ok(HttpResponse { status: status, headers: hs, __h: h })
}

/// The next chunk of the body, None at the end (the response is then closed).
fn HttpResponse.read(r: HttpResponse): Result<Option<Bytes>, string> {
  let chunk = __host_http_read(r.__h)
  if chunk.len > 0 { return Ok(Some(Bytes { __s: chunk })) }
  let err = __host_http_error(r.__h)
  __host_http_close(r.__h)
  if err.len > 0 { Err(err) } else { Ok(None) }
}

/// The rest of the body, all of it.
fn HttpResponse.body(r: HttpResponse): Result<Bytes, string> {
  var parts: Bytes[] = []
  var n = 0
  while true {
    match r.read() {
      Ok(Some(b)) => {
        n += b.len
        parts.push(b)
      }
      Ok(None) => break,
      Err(e) => return Err(e),
    }
  }
  let p = __bytes_new(n)
  var at = 0
  for b in parts {
    __copy(p + 4 + at, __ptr(b.__s) + 4, b.len)
    at += b.len
  }
  Ok(__bytes_raw(p))
}

/// The rest of the body as text (it must be UTF-8).
fn HttpResponse.text(r: HttpResponse): Result<string, string> {
  let b = r.body()?
  b.text()
}

/// Stop reading: drops the connection. Safe to call more than once.
fn HttpResponse.close(r: HttpResponse) {
  __host_http_close(r.__h)
}

/// Panics unless the two values print the same. Works on every type.
fn assertEq<T>(actual: T, expected: T) {
  let a = "{actual}"
  let b = "{expected}"
  if a != b {
    __host_test_fail("assertEq", b, a)
    panic("expected {b}, got {a}")
  }
}

fn __assertEqAt<T>(actual: T, expected: T, call: string) {
  let a = "{actual}"
  let b = "{expected}"
  if a != b {
    __host_test_fail(call, b, a)
    panic("{call}: expected {b}, got {a}")
  }
}

/// Panics unless the value prints as it did when its snapshot was saved (\`__snapshots__/<file>.snap\`, next to the file).
/// The first run saves it; \`tin test --update\` saves the new value when it changed on purpose. Works under tin test.
fn assertSnapshot<T>(value: T) {
  let text = "{value}"
  let err = __host_snapshot(text)
  if err.len > 0 { panic(err) }
}

fn assert(condition: bool, message: string) {
  if !condition { panic("assertion failed: {message}") }
}

// ── talking agents (speech to speech) ────────────────────────────────────
/// A piece of sound: 16-bit mono PCM held by the host, not copied into the program's memory.
type Audio = { handle: int }
/// Where sound comes from: \`mic()\`, or a file/pipe given with \`tin run --mic\`.
type AudioIn = { handle: int }
/// Where sound goes: \`speaker()\`, or a file/pipe given with \`tin run --speaker\`.
type AudioOut = { handle: int }
/// One live conversation with a \`voice agent\`, from \`A.open()\`.
type Session = { handle: int }
/// What a live session reports, in order. \`s.next()\` waits for the next one.
type VoiceEvent =
  | Connected(string)
  | Speech(Audio)
  | Hearing(string)
  | Heard(string)
  | Saying(string)
  | Said(string)
  | Wrote(string)
  | CallingTool { name: string, input: string }
  | ToolReturned { name: string, output: string, ok: bool }
  | BargedIn
  | TurnDone
  | TokensUsed { input: int, output: int }
  | RestartSoon(int)
  | Reconnected { reason: string, interrupted: bool }
  | HungUp(string)

/// The microphone (or the \`--mic\` file). Needs the \`mic\` capability.
fn mic(): AudioIn => AudioIn { handle: __host_audio_mic() }
/// The speaker (or the \`--speaker\` file). Needs the \`speaker\` capability.
fn speaker(): AudioOut => AudioOut { handle: __host_audio_speaker() }
/// The next chunk of input, or None when the input has ended.
fn AudioIn.read(i: AudioIn): Option<Audio> {
  let h = __host_audio_read(i.handle)
  if h == 0 { None } else { Some(Audio { handle: h }) }
}
fn AudioOut.play(o: AudioOut, a: Audio) => __host_audio_play(o.handle, a.handle)
/// Drop everything queued but not yet played (what a barge-in does).
fn AudioOut.clear(o: AudioOut) => __host_audio_clear(o.handle)
fn Audio.seconds(a: Audio): float => __host_audio_seconds(a.handle)
fn Audio.rate(a: Audio): int => __host_audio_rate(a.handle)
/// Loudness from 0.0 (silence) to 1.0 (root mean square).
fn Audio.level(a: Audio): float => __host_audio_level(a.handle)
fn Audio.show(a: Audio): string => "Audio({a.seconds().fixed(2)}s)"
/// A sine tone: \`tone(440Hz, 200ms)\`.
fn tone(pitch: Frequency, length: Duration): Audio => Audio { handle: __host_audio_tone(pitch / 1Hz, length) }
fn silence(length: Duration): Audio => Audio { handle: __host_audio_silence(length) }

fn __session(h: int): Session => Session { handle: h }
/// Send a user message as text.
fn Session.say(s: Session, text: string) => __host_voice_say(s.handle, text)
/// Show the model a picture: \`s.see(image(png, "image/png"))\` (or image/jpeg; a robot's frame: \`image(im.png(), "image/png")\`).
/// It answers when you next speak or say something. Pictures are not kept for a reconnect: show the current one again.
fn Session.see(s: Session, picture: MessagePart) => __host_voice_see(s.handle, picture.__block.stringify())
/// Stream a chunk of audio to the model.
fn Session.send(s: Session, a: Audio) => __host_voice_send(s.handle, a.handle)
/// Wait for the next event. After the session ends it is HungUp, again and again.
fn Session.next(s: Session): VoiceEvent => __voice_next(s.handle)
/// Cancel the reply being spoken.
fn Session.interrupt(s: Session) => __host_voice_interrupt(s.handle)
fn Session.stop(s: Session) => __host_voice_stop(s.handle)
/// The conversation so far, as JSON (the shape \`A.save()\` gives).
fn Session.save(s: Session): string => __host_voice_save(s.handle)
`
