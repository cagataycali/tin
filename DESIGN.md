# Tin: design note

Why Tin is the way it is.

> One language for the whole stack, from the microcontroller to the browser to the agent.
> The compiler understands agents.

## Why another language

Languages don't win on features. They win by owning a platform: JS the browser, Swift iOS,
Go cloud infra, Python ML, Rust "C++ without the crashes." Tin's platform is **agents and
AI-written code**. It's new, nobody owns it yet, and there's no legacy code to defend.

A robot project today is four languages: Python for ML, C++ for control, JS for UI, Rust for
infra. That means four toolchains, four type systems, and glue at every seam. Tin replaces the
seams, not just one of the languages.

## Principles

1. **Agents are part of the language.** `agent`, `tool fn` and `guarded tool fn` are syntax.
   Tool schemas come from types and `///` docs, so they can't drift.
2. **Capabilities are types.** The compiler knows what every function and agent can reach.
   "Can anything reach `send_money`?" and "is every `guarded` call approved on every path?"
   are compile-time questions.
3. **No garbage collector and no borrow checker.** Memory safety comes from value semantics.
4. **One source file, every target.** Native, wasm/browser, microcontroller.
5. **Borrow ecosystems, don't build one.** Import from Python, npm and C directly.
6. **Built for AI to write.** One way to format, small regular grammar, fast compiles, and
   every error message comes with a fix a model can apply.
7. **No rewrite from prototype to production.** Script and shipped product are the same code.

## Memory model (decide first)

- **Mutable value semantics.** Assigning or passing a value copies it, at least logically.
  There's no shared mutable aliasing, so data races and use-after-free can't be written.
- **Copy-on-write with reference counting** for large values (arrays, strings, structs).
  Copies are cheap until something mutates.
- **`inout` parameters** for in-place mutation without aliasing (Swift/Hylo style). The call
  site says so too: `addJoint(&arm, 1.5)`, so a reader (or a model) sees every call that can
  change a variable. A method call on a `var` (`arm.addJoint(1.5)`) needs no mark. A callee may also
  replace an inout argument outright (`xs = [0]`): the new value is written into the caller's storage.
  `inout` takes arrays and structs only: their storage has a fixed size, so a callee can change or
  replace it in place. An enum value's size depends on its variant, and a scalar has no storage of
  its own, so for those a function returns the new value instead.
- **Deterministic destruction.** No pauses, so it's safe for a 135 Hz control loop.
- **Escape hatch:** `unsafe` blocks plus a C ABI for drivers and hot paths. The compiler
  records them as capabilities.

**Status (value semantics):** implemented as ownership plus copy-on-share, not yet COW.
- A `var` owns its value: a value entering one is copied unless it is new (a literal, a call
  result, a block result), and a value read out of one into a `let` is copied.
- Call arguments are **borrowed**: no copy. The callee copies whatever it keeps (into a struct,
  an array, a closure) or returns, so a call result is always a new value the caller owns.
- A `let` bound to a new value or a copy owns it; `let b = a` borrows. Loop and match bindings
  borrow.
- A borrow never outlives a change. A `let` read out of a `var` (also through a match binding's
  source, `?` or a match result) is copied. A `match` or a loop whose body changes what it reads
  works on a copy. Inside one expression, an operand that a later operand (or an `inout`
  argument) changes is copied. In an assignment whose value changes the target's variable
  (`xs[idx()].f = grow(&xs)`, `m[key()] = f(&m)`) the indexes and keys still run first, left to
  right and once, then the value, and only then is the place found, so bounds are checked against
  what the value left. In `xs[idx()].list.push(f(&xs))` the pushed value runs before `idx()`.
  `xs[idx()].name += s` runs `idx()` once, for the read and the write. The
  check is by variable and field path, not by what a callee really changes, so it sometimes copies
  more than needed.
- Changing in place needs a `var` or `inout` root, marked `&` at the call. An inout argument is
  exclusive: it can't be passed twice, or also borrowed in the same call.
- Strings and enum values never change in place, so a "copy" of one is one more holder of the same
  block, counted in the block's header (closures work the same way); the last holder frees it and what
  it owns. A count that reaches its largest value stays there and the block is kept for good: a count may
  only ever be too high. Arrays and structs are copied. The observable behaviour is that of copies. What keeps this
  sound: nothing writes into a string or enum block that another value may hold (appending in place writes
  only when its place is the one holder), checked by `tests/share-stores.test.ts`. `TIN_SHARE=0`
  compiles with deep copies, to compare the two.
- `x = x + a`, `s.f += a` and `xs[i] = xs[i] + a` append to the place's own string (amortised O(len a),
  also in the standard library), when the chain starts with that place, its variable is in no other piece
  and any index only reads. If a later piece can leave the statement (`?`, return, break, continue), every
  piece of a variable or field runs first (an item then builds a new string, so its index still runs
  before the pieces). The old string would have been given up by this assignment anyway; a Map entry
  (`m[k] += a`) still builds a new string.

**Status (memory):** a size-class free-list allocator (`src/codegen.ts`). Every owner gives up its
value at a known point, so the compiler frees deterministically: owned locals (`var`s and owning `let`s) at
the end of their block, the old value on reassignment, and a replaced element or field. A new array,
struct or enum value passed straight into a call (`check(make(d))`) is freed when the call returns. A block's
value is moved out (an owned local) or copied first (any other place). A control loop that copies
a pose, or calls `norm(p)`, every tick runs in constant memory. Closures are reference-counted:
they are immutable, so copies share one environment, and the last reference frees it and what it
captured. `return`, `break`, `continue` and
`?` free what the blocks they leave own. Running out of memory panics with `out of memory`;
dividing a Duration or Frequency by zero panics too.
The frees are checked by `tests/poison.test.ts`: every example runs again with freed memory
poisoned (filled, never reused, double free traps), so a use-after-free changes its output.
That test runs on every `npm test`, together with `tests/poison/*.tin` (programs written to
attack ownership); `TIN_POISON=1 npm test` poisons the whole suite.

## Concurrency and agents

- **Structured concurrency.** `spawn` and `await` live inside a scope, and a parent can't
  outlive its children. Cancellation (`stop`) reaches every running task.
- **Agents are values.** You can pass, spawn, supervise and restart them. A supervisor is
  ordinary code: `A.try(prompt)` turns a failed agent loop into `Err(AgentError)`, `within`
  bounds its time, and `A.fresh()` / `A.restore(state)` restart it. Actor/critic or
  planner/workers setups are ordinary code.
- **Agent state belongs to the runtime.** `A.save()` gives the conversation as JSON and
  `A.restore(state)` puts it back, so an agent resumes after a crash or moves to another device
  between questions (not in the middle of one: a question in flight is a task, and tasks don't move).
- **A conversation is always one a provider accepts**, on every host: every tool call has one result, on every way
  out of a question.
  - An agent answers one question at a time; later ones wait, and one cancelled while it waits is never sent. While
    a question runs, `save()` gives the chat as it was before it, `reset()` takes effect when it ends and `restore()`
    is refused. `restore` also refuses a call without its result and another agent's chat.
  - A question that ends without an answer (a limit, a refusal, a provider error, a panic, its task stopped) keeps
    what its tools did: finished calls with their results, the others answered "interrupted", then a note. One that
    ran no tool leaves the chat as it was. When the model could not take the chat (context full, 400, 413), what
    unanswered questions left is cut: long results first, then a record of the question and the tools it called.
  - A question that would wait for itself is a compile error where the code names the agent, else a named error at
    run time (`A.fresh()` is another conversation). Agents nest 16 deep at most, and a helper's tokens count against
    the budgets of the questions it works for.
  - `A.with { ... }` is a value of its own for the same agent: its options go with the first question asked through
    it, whatever waits in between.
  - `system:` that is not a literal is a closure, run before every model call: it captures by value (a `var` as it was
    when the agent was made), and `?` and `inout` values are not available in it. The taint and capability checks
    follow what it captures.
- **Code as action.** An agent can emit a Tin snippet. The checker confirms it only uses the
  agent's granted capabilities before it runs.
- **Record and replay** of model calls, sensor input and the network, for deterministic tests.
  Turn and token budgets are agent fields (`maxTurns`, `tokenBudget`) checked by the runtime per
  question; latency is bounded with `within`. Static budget checking is not planned for v0.1.

### Model names

- **One syntax: `model: "provider:model"`**, e.g. `"openai:gpt-5.1"`. The provider is the text before
  the first colon when it is a provider Tin knows, so the model id keeps its own colons
  (`"openai:org/model:tag"`). Bare Claude names and `"mock"` keep working unchanged.
- **Endpoints are configuration, not part of the name.** A URL in a model string would fight with
  ports and colons, and would put a deployment detail in source code. The CLI reads the base URL,
  key and extra headers from the environment (`OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_HEADERS`);
  a host passes them as provider options (`docs/HOST-API.md`). The same program runs against
  OpenAI, a local vLLM or a proxy by changing the environment only.
- Providers are plain `fetch` (`src/openai-provider.ts`), so each one runs in the CLI and, where the
  endpoint allows browser calls (CORS), in the browser too.
- **A provider keeps no state; an upload is remembered in the conversation.** The OpenAI Responses API reads a
  video only from its Files API, and every turn resends the whole conversation. Tin has no globals and the
  providers run in pooled instances (natively, inside the program), so the content hash → file id of each upload
  goes back with the reply (`raw.uploads`) and comes in with the next request; the TypeScript hosts also keep it
  for the process. An id that no longer opens (expired after its day, deleted, another project) shows as a failed
  read before any text, and the clip is uploaded again. The API's own reads (frames inline) stay out of the
  conversation and the tape.
- **Routing lives in the model name too**, because it is a choice about models, not code:
  `"a | b"` is fallback, `"route(by: c; label: m; …)"` is a classifier pick per question
  (`src/routing.ts`). Both are a resolver wrapper, so every host gets them. Choosing between agents
  on the program's own terms (cost, a typed answer) stays ordinary Tin code.

## Talking agents (speech to speech)

A `voice agent` holds one live, two-way connection to a speech-to-speech model: audio and text go
in while audio, transcripts and tool calls come out, at the same time. It is the same idea as the
reference bidirectional agent in strands-agents/harness-sdk (`strands/bidi`), written as a
language feature instead of a library: the declaration, the event type, the capabilities and the
tool rules are checked by the compiler.

```tin
/// Weather for a city.
tool fn weather(city: string): string => "18C and clear in {city}"

voice agent Concierge {
  model: "openai-realtime:gpt-realtime-mini"
  system: "You are a concierge. Keep answers to one sentence."
  voice: "marin"
  tools: [weather]
  on transcript(role, text) => print("{role}: {text}")
  on bargeIn() => print("(interrupted)")
}

fn main() {
  // the whole conversation: microphone in, speaker out, until stop() or the input ends
  Concierge.talk(mic(), speaker())
}
```

Or step by step, with the events in your hands:

```tin
fn main() {
  let s = Concierge.open()
  s.say("What's the weather in Paris?")
  loop {
    match s.next() {
      Transcript(role, text) => print("{role}: {text}")
      Audio(chunk) => speaker().play(chunk)
      ToolUse(name, input) => print("calling {name} {input}")
      BargeIn => speaker().clear()
      Done => s.stop()
      Closed(reason) => break
      _ => {}
    }
  }
}
```

### The surface
- **`voice agent Name { ... }`** takes the text agent's `model`, `system` and `tools`
  plus `voice` (a provider voice name) and `restartAfter` (a Duration; see restarts). Of the request options it
  takes `effort:` only (openai-realtime's `session.reasoning.effort`), lowered like a text agent's options
  (`agent_opts`) and read when a session opens; a provider without it refuses it by name. `maxTurns` and
  `code` are not allowed: a live session has no turn loop the program drives, and code-as-action
  needs a reply to check before it runs. Handlers: `on transcript(role, text)` (final user and
  assistant transcripts), `on text(t)`, `on toolCall(name, input)`, `on toolResult(name, output, ok)`,
  `on bargeIn()`, `on restart(reason)`. The text agent's `text/toolCall/toolResult` keep their meaning.
- **`A.open(): Session`** connects. **`A.talk(input: AudioIn, output: AudioOut): string`** runs a whole
  conversation (input pumped to the model, audio played, barge-in clears the speaker) and returns the
  transcript. A voice agent cannot be called like a text agent (`Concierge("hi")` is a compile error
  with a fix to `.open()` / `.talk(...)`), and a text agent has no `.open`/`.talk`.
- **`Session`**: `say(text)` sends a user message, `see(picture: MessagePart)` puts a still image in the
  conversation without asking for a reply (the model answers the next thing said; OpenAI: a user item with
  `input_image`, Gemini Live: one `realtimeInput.video` frame), `send(chunk: Audio)` streams audio, `next(): VoiceEvent`
  waits for the next event, `interrupt()` cancels the reply being spoken, `stop()` closes, `save()` gives
  the conversation as JSON (same shape as `A.save()`; a voice agent can be restored into a text agent
  and back). Many sessions of one agent can be open at once; each has its own history. Pictures are not
  history: a reconnect does not replay them (a camera's next frame is newer anyway), and `save()` holds none.
- **`VoiceEvent`** is an ordinary prelude enum, so `match` is checked for exhaustiveness:
  `Started(model) | Audio(Audio) | Text(string) | Transcript(Role, string) | Partial(Role, string) |
  ToolUse(string, string) | ToolResult(string, string, bool) | BargeIn | Done | Usage(int, int) |
  Warning(Duration) | Restart(string, bool) | Closed(string)`. `Role` is `User | Assistant`. The event
  set is the reference taxonomy (connection start/restart/warning/stop, response start/stop, audio
  start/delta/stop, text, reasoning, transcript start/delta/stop/block, barge-in, usage, tool-use
  blocks) folded into what a program acts on: start/delta/stop triples arrive as `Partial` deltas and one
  final `Transcript`/`Text`; reasoning is kept in the history but not surfaced (no provider streams it
  over audio today).
- **`Audio`** is an opaque value: PCM16 mono held by the host, never copied into wasm memory unless
  asked. Methods: `seconds(): float`, `rate(): int`, `samples(): int[]` (copies), `Audio.silence(d)`,
  `Audio.tone(hz, d)`. Resampling between the mic, the model and the speaker is the runtime's job.
- **`mic(): AudioIn`** and **`speaker(): AudioOut`** are host functions with new capabilities `mic` and
  `speaker`. `tin check --caps` lists which functions and agents reach them, and a tool fn that reaches
  `mic` is reported like one that reaches `net.fetch`. `AudioIn.read(): Option<Audio>`, `AudioOut.play(a)`,
  `AudioOut.clear()`. On the CLI `--mic file.wav|-` and `--speaker file.wav|-` bind them to files or
  pipes (headless, used by tests); with no flag the CLI uses a live device through an optional backend.

### Rules the compiler keeps
- **Tools are the same tools.** A model calls them mid-conversation with the same JSON Schemas;
  `guarded tool fn` asks a person first (in a call the question is printed and spoken; under `tin test`
  it is denied); a tool not in `tools:` never runs, even if the model names it.
- **Taint is the same.** Transcripts, text and tool inputs from a session are model output: they may not
  reach an extern fn except through `approve`.
- **The model string says it is a live model.** A literal `model:` on a voice agent must name a
  speech-to-speech provider (`openai-realtime:`, `gemini-live:`, `bedrock-sonic:`, `mock`), and a text
  agent may not name one; both are compile errors with a fix.

### Runtime (src/bidi*.ts)
- **`BidiModel`**, one interface per provider, mirroring the reference contract:
  `start({system, tools, messages, voice})`, `send(Message | AudioDelta)`, `receive(): AsyncIterable<BidiEvent>`,
  `stop()`, optional `restart(...)` (Restartable), plus `audio(): {input, output}` formats and
  `connection(): {restartAfterS?, autoRestart?}`. `BidiEvent` keeps the full reference taxonomy
  (`bidi_audio_delta`, `bidi_transcript_stop`, ... with `content_id`/`response_id`) so a provider port reads
  like the reference; the session folds it into `VoiceEvent`.
- **The session loop** (src/bidi.ts) follows the reference `_AgentLoop`: one reader task per
  connection generation, an event queue, a send gate closed during a restart, tool groups run
  concurrently (`Promise.all`) as child tasks of the session while audio keeps streaming, their results
  sent together; a stale reader's events and errors are dropped by generation. History records user
  messages, transcript blocks (pending → complete/incomplete), tool dispatch + results.
- **Barge-in**: the provider reports the user speaking over a reply (OpenAI `speech_started`, Gemini
  `interrupted`, Nova `{"interrupted": true}` text); the loop ends the response, emits `BargeIn`, and
  `talk()` clears the speaker's queue in the same tick. `s.interrupt()` cancels from the program side.
- **Restart keeps context**: providers declare a proactive deadline (OpenAI 45 min, Gemini 9 min,
  Nova Sonic 7 min, as the reference does); the loop warns 10 s before, waits up to 10 s for a turn
  boundary, swaps the connection with the history replayed (or a resumption handle on Gemini), and
  emits `Restart(reason, interrupted)`. A provider timeout error restarts reactively. The clock is
  injectable so tests drive it without wall time.
- **Providers**: `openai-realtime:` (WebSocket `wss://api.openai.com/v1/realtime`, PCM 24 kHz, server VAD;
  works in the browser with the visitor's key through the WebSocket subprotocol), `gemini-live:`
  (WebSocket BidiGenerateContent, 16 kHz in / 24 kHz out, session resumption; tested with fixtures only),
  `bedrock-sonic:` (Nova Sonic over the
  InvokeModelWithBidirectionalStream HTTP/2 event stream with SigV4 access keys; Node only: a browser
  `fetch` can't send and receive on one request at the same time, so the browser can't open it),
  and `mock`: a scripted, offline model (energy VAD on the input, `say` text as the user transcript,
  tools chosen like the text mock, replies as a tone whose length follows the text, barge-in when input
  energy rises while it speaks) so every test runs without a network.
- **Audio hosts**: Node: WAV/PCM files and pipes always; live devices through `sox` (`rec`/`play`) when it
  is installed, loaded only when used, with a clear error naming the flag to use otherwise. Browser:
  `getUserMedia` + an AudioWorklet that resamples to the model's rate, and a playback worklet with a
  queue that `clear()` empties for barge-in. JSPI is needed for `s.next()` in the browser, as for agents.
- **A server's voice socket** (src/serve.ts) is one call: binary messages are PCM16, JSON text messages are a
  picture, typed words or the end, and all of them go into the one session through one queue, in the order
  they came, so "a picture, then the question" means what it says, spoken or typed. Pictures are checked at the
  socket (PNG, JPEG or WebP by their first bytes, a size limit, base64 or a `data:` URL; a URL to fetch is
  refused, as the server fetches nothing for a client) because a provider that gets a bad one ends the whole
  call (OpenAI's realtime API did, live, on a GIF). A message that is wrong or that the model refuses gets an
  `error` of its own and the call goes on; `seen` says the session has a picture.
- **Not planned**: WebRTC transport (the OpenAI WebSocket path does the same job for one visitor; WebRTC
  matters for servers relaying many callers), a video stream (frames go in one by one as pictures), tool
  interrupts mid-call (the reference rejects them too).

## Types

- Static and inferred, with types kept at runtime (for tool schemas and the interop boundary).
- Structs, enums with payloads, generics, `match`, `Result` and `?`.
- **Raw strings `r"..."` / `r#"..."#`.** Every ordinary string interpolates, so a JSON body or a
  regex needed `\{` and `\\` everywhere, and provider code builds a lot of JSON. A raw string has no escapes and no holes and may span lines; the `#`
  form ends at `"#`, so it can hold quotes. Only one `#` level: text containing `"#` uses an ordinary
  string. `r` followed directly by a quote was never valid code, so nothing changes meaning.
- **Or-patterns are sugar for one arm per side.** `Red | Amber => body` parses into two arms that share
  the guard and the body, so exhaustiveness, redundancy ("already handled") and lowering need no new
  rule. Each side must bind the same names (a parse error otherwise); the body is checked once per side,
  so a name may have a different type on each side if the body works for both. Only at the top of an arm:
  `Some(A | B)` is not a pattern. Token and keyword tables (the
  self-hosted compiler's) want it.
- **Traits are bounds, satisfied structurally.** `trait Shape { fn area(s: Self): float }` and
  `fn f<T: Shape + Show>(x: T)`. A type satisfies a trait when its methods exist with the
  trait's types (`Self` replaced by the type), the way Go interfaces work. There is no `impl`
  block because a method is already a function named `Type.method`, and a second place to
  declare conformance would be a second source of truth. A bound is checked at the call, so the
  error lands on the argument, names the missing methods and its fix writes stubs. Generics stay
  monomorphised, so a call through a trait is a direct call. **Not in v0.1, deliberately:** trait
  objects (a heterogeneous array is an enum), default method bodies, traits with type parameters,
  bounds on types. **A function with bounds is checked at its definition** too: on a snapshot of
  the checker, each type parameter becomes an opaque type with only its bounds' methods (`<`
  needs `Ord`, `==` needs `Eq`, each with a fix that adds the bound), then the snapshot is thrown
  away, so no code is emitted for it. A generic with no bounds is still checked per use, like a
  C++ template: that keeps quick scripts and `map`/`filter` free of ceremony, and adding one bound
  opts the whole function into the stricter check.
- **The standard library's traits: `Ord`, `Show`, `Eq`.** `compare(a, b): int` gives a struct or
  enum `< > <= >=`, and `sort`/`min`/`max` are bounded `T: Ord`; built-in ordered types have
  `compare` in the prelude. `Show` and `Eq` are *derived* for every type that can have them (the
  one exception to "no default methods", because printing and `==` already worked structurally);
  a type's own `show`/`equals` replaces the derived one everywhere, including nested inside other
  values. `==` stays structural unless `equals` is written: an order is never derived, because
  field order is not a meaning. Operators are not overloadable beyond this (`+` on a struct is an
  error): `compare`/`equals`/`show` are the three that every collection needs.
  `Ord` is a total order: `float.compare` puts NaN after every number (NaN equals NaN), and
  `sort`/`min`/`max` use that order, so sorting floats with NaNs is still a sort. The `<` operator
  keeps its IEEE meaning, because changing arithmetic comparisons would surprise numeric code.
- **Sorting is stable.** `sort` and `sortBy` are a merge sort (insertion sort below 17 items):
  stable like Python, JS, Rust and Swift, and O(n log n) on every input. Items are moved, not
  copied, while sorting. `sort` compares with the Ord order compiled for `T` (no closure call).
  Against the earlier middle-pivot quicksort: +3% time and +7 MB on the 2M-int bench.
- **Map and Set.** Map is an insertion-ordered hash map whose storage is hidden (fields named
  `__…` are the standard library's own); programs use `m[k]`, `get`/`getOr`/`set`/`remove`,
  `keys()`/`values()`/`entries()` (copies) and `for k, v in m` (borrows, like an array loop,
  and snapshots a `var` the body changes). `Set<T>` is a Map<T, bool> underneath. At the JS and
  agent boundary a Map with string keys is a JSON object, other keys a list of `[key, value]`
  pairs, and a Set an array (`uniqueItems`). `remove` keeps insertion order, so it is O(n).
  Explicit type arguments at a call (`newMap<string, int>()`) are not supported: `<` after a
  name would be ambiguous with less-than, and an annotation or `mapOf` says the same thing.
- **Map indexing.** `m[k]` reads and panics on a missing key, like an array index out of range;
  `m.get(k)` is the Option form. `m[k] = v` is `m.set(k, v)`. Both are rewritten to the Map's
  methods, so the Map's representation can change under them.
- Sized numbers: `int` is 32-bit for now, plus `i32`/`u8`/… later. **Decision (2026-11-15):** keep
  `int` 32-bit in v0.1 instead of widening it. (1) Every agent-facing `int` crosses into JS and
  JSON, where a 64-bit value is a BigInt and JSON numbers are exact only to 2^53, so a 64-bit
  `int` would need BigInt marshalling on every tool call and a schema limit anyway. (2) The IR
  still uses `int` for pointers and lengths; widening it means splitting out a pointer type
  first. Overflow already panics instead of wrapping, so 32 bits can be too small but never
  silently wrong. **`i64` exists** for values that outgrow 32 bits (nanosecond timestamps, byte
  counts): checked like `int`, explicit conversions (`i64(x)`, and `int(x)`, which panics if it
  doesn't fit). At the agent boundary it is a decimal string (`{"type": "string", "pattern": "^-?[0-9]+$"}`),
  so it stays exact past 2^53; at the `import js` boundary it is a BigInt.
  `u8`/`i32` for hardware come later, rather than changing what `int` means.
  **Measured (2026-11-15, `bench/experiments/int-width/`):** the same programs written with `int`
  and with `i64`: arithmetic costs the same (fib +3.9%, a mul/add/mod loop −4.3%), but an array of
  2M ints costs +34% peak RSS and +6.5% time because every element doubles. That is over the 5%
  budget set for this decision, so `int` stays 32-bit. Revisit if overflow panics show up in real
  programs more than memory matters (the experiment reruns in one command).
- **Formatting lives in interpolation:** `"{x:.2}"`, `"{n:>8}"`, `"{n:08}"`, `"{s:?}"`, `"{n:x}"`,
  with Python/Rust's spec grammar `[[fill]align][0][width][.precision][type]`, so there is no
  `format()` function and no second mini-language. A top-level `:` can only start a spec there
  (Tin has no other use for it outside brackets). Widths count characters. A wrong spec, or one
  that doesn't fit the value's type (`.2` on an int, `x` on a string), is a compile error.
  Exponent notation (`e`) is not in v0.1.
- **`char` is one Unicode scalar value** (`'a'`, `'\u{1F600}'`), held as an i32, not a number and
  not a string: `int(c)`/`char(n)` convert, `str(c)` and interpolation make text. `s.chars()`
  returns `char[]`. String positions keep counting
  bytes: O(1) slicing matters more than index-by-character, and `chars()` is the way to walk
  characters. Classification and case are ASCII-only for now (no Unicode tables in the wasm).
- **`for` over your own types is structural**, like traits: a type with
  `fn T.next(it: inout T): Option<Item>` is an iterator (the loop copies the value and calls next
  until None), a type with `fn T.iter(x: T): C` is a collection (the loop walks the C). The loop
  is rewritten to a `loop` + `match`, so ownership, `break` and `continue` need no new rules.
  There is no `Iterator<T>` trait because traits take no type parameters yet; lazy adapters
  (`map`/`filter` over iterators) are not in v0.1: arrays have them.
- **Units are types.** `Duration`, `Frequency` and `Angle` today (`250ms + 3` is a compile error, `1 / 135Hz`
  is a Duration); derived units like `m/s` are planned. `Angle` (`0.5rad`, `30deg`, held in radians) exists for
  robot joints; it mixes with no other unit, because Tin has no angular-velocity unit yet (`a / 1rad` gives the number).
- **JSON into a type is `fromJson(text)`, and the expected type decides what it reads**, as for a typed agent reply:
  `let c: Config = fromJson(text)?` (the `?` passes `Result<Config, E>` to the call), or
  `let r: Result<Config, string> = fromJson(text)`. It reads every type a typed reply can be (records, enums as
  `{"type": "Variant", ...}`, `Option` from null or a missing field, arrays, Maps, Sets, `i64` as a decimal string), and is
  **strict**: `"5"` is not an int and `5` is not a string (a model's answer gets those coercions; data from a file or a
  request should not). Errors are `Err(string)` naming the JSON path (`$.limits.cpu: expected a number, got "x"`); text that
  isn't JSON gets `parseJson`'s message, on every host. Rust's `serde_json::from_str::<T>`, Go's `Unmarshal(&v)` and
  Swift's `JSONDecoder().decode(T.self, ...)` name the type at the call; Tin takes it from where the value goes, so it is
  written once. On JS the host decodes (runtime.ts fromJS, strict); without JS, tin build compiles a Tin decoder per type
  read (src/wasi-agents.ts codecs, the same generator as typed replies). A `match fromJson(x) { ... }` has no expected
  type: bind it with a `let` first. A program's own `fromJson` wins over the built-in one.

## Targets

**WebAssembly first.** The compiler is written in TypeScript and emits a `.wasm` binary byte by
byte (`src/codegen.ts`, no binaryen or LLVM). The same module runs under Node and in the browser;
the runtime (`src/runtime.ts`) uses JSPI so Tin code suspends on the host's event loop without
coloured functions. Under Node its stacks grow as calls nest, up to the native build's 512 MiB, so
recursion goes as deep under `tin run` as natively: millions of calls, not V8's default ~15,000. Wasm is also the sandbox for agent-written code, so one backend covers the
browser, the edge, the CLI and code-as-action.

| Target | Backend | Status |
|---|---|---|
| wasm + JS host (Node, browser) | `src/codegen.ts` → wasm, `src/runtime.ts` host; models via the SDKs (Node) or `src/fetch-provider.ts` (any host, bring your own key); host contract in `docs/HOST-API.md` | **done** |
| WASI / standalone runtimes (wasmtime) | `tin build --target wasi`: the Tin module statically linked with a Rust shim (`src/wasi.ts`) | **done**; gaps are listed in `src/nojs-info.ts` |
| Native (macOS/Linux) | `tin build --native`: the module → C with wasm2c (wabt) → the system C compiler, plus `src/native/` | **done**; needs wasm2c + cc; gaps in `src/nojs-info.ts` |
| MCU (ESP32-S3, Nicla) | wasm3/WAMR interpreter on the device | later |

### WASI (`tin build --target wasi`)

One `.wasm`, a WASI 0.2 component by default or a preview-1 module with `--preview1`, that `wasmtime run prog.wasm`
runs with no JavaScript. How:

- The host functions a pure program needs (print, panic, number formatting and parsing, math,
  random, now, sleep, env, input) are written once in Rust in `wasi-shim/` (no_std, no allocator:
  results are allocated with Tin's own `__alloc`). Its build is committed as `src/wasi-shim.wasm`
  (`npm run build:wasi-shim`), so using the target needs no Rust.
- `src/wasi.ts` is a static linker for exactly these two modules. Tin's `tin.<host>` imports are
  rewritten to calls of the shim's `tin_<host>` exports; the shim's `tin.alloc`/`tin.main` imports
  to Tin's functions. Each module keeps its own function table, so no function pointer moves. One
  memory: the shim's 64 KiB stack and its data sit low; the compiler's `dataStart` option puts Tin's
  data and heap above them. Every index immediate is rewritten by a small instruction walker.
- Output is byte-identical to `tin run`: the shim formats floats with JavaScript's rules
  (shortest round-trip digits, ties to even like V8, `toFixed` rounding on the exact binary value).
  `tests/wasi.test.ts` checks 40,000+ values against the JS host, and runs every example that the
  target accepts under node:wasi and wasmtime against `tin run`.
- Agents, tasks, `fetch` and servers work without JavaScript. What does not is one list, `NO_JS_GAPS` in
  `src/nojs-info.ts`, and a build refuses it with a pointer to `tin run`.
- Known differences: `sin`, `cos`, `tan`, `ln`, `pow` come from fdlibm (Rust's `libm`), V8 uses
  other implementations, so about 1 in 100 random inputs differs in the last bit (the same on every
  machine, which V8 does not promise). Wasm traps that are not Tin panics (stack overflow) are reported
  by the WASI runtime in its own words, exit code 134 under wasmtime. An integer division by 0 (or MIN by -1) is a Tin
  panic that says where, on every host: the divisor is tested first (one compare, no cost measured).
  `random()` is not recorded on a tape (there are no tapes outside `tin run`).
- Size: the shim adds about 65 KB, mostly Rust's float formatting.

### Native (`tin build --native`)

`tin build --native` links the module with the Host ABI build of the shim, turns it into C with `wasm2c` (from wabt)
and compiles that with the system C compiler (`cc`, or `$CC`) at `-O2`. `src/native/` is the rest: the `tinhost.*`
imports (`src/native/tinhost.h`) and a `main` that reports a trap in the words `tin run` uses
("runtime error: stack overflow (infinite recursion?)", exit 1). The result is one executable with no runtime to install.

- Every check stays: wasm2c keeps wasm's semantics (bounds via guard pages, traps), and Tin's
  own checks (index, overflow, memory limit) are in the code. Stack overflow is caught by a
  guard page; on macOS wasm2c reports it as an out-of-bounds trap, which Tin code cannot cause
  otherwise (it checks every index itself), so the host names it a stack overflow.
- Why wasm2c and not an LLVM backend: it reuses the one backend Tin has and the C compiler
  already on the machine, and the generated C is as fast as the wasm JITs or faster.
- Why not embed wasmtime: a 20 MB runtime per executable, and a Rust build per platform.
- Needs wasm2c (wabt ≥ 1.0.34) and a C compiler; the error says how to get them.

Why not Rust/LLVM first: a TS compiler keeps the toolchain one `npm install` away, runs in the
browser (playground, docs), and wasm already gives sandboxing, portability and a stable target.
A native backend is an optimisation, not a prerequisite.

### How capabilities are checked

After lowering, `src/caps.ts` walks the IR call graph: direct calls, function values, closures,
agent sites, and host imports. The compiler proves that the only way into a `guarded tool fn` is
an agent offering it to its model, because the agent loop asks first. Starting from everything
that runs without approval (`main`, and every unguarded tool), no ordinary call may reach guarded
code. A helper, a lambda or an unguarded tool can't launder the call. Code reachable only from
inside an approved guarded tool may call other guarded tools. An agent's `on` handlers may call
only the tools it was given. Plain code calls a guarded tool with `approve tool(args)`: a person
sees the exact call and says yes or no, and the result is `Ok(value)` or `Err("denied: ...")`.
The checker treats that call like an agent offering the tool: approved first.

### Names

**One name, one tool.** A model's call names a tool, and `TIN_APPROVE`, `tin mcp` and a server go by the same name
(a dot becomes `_`). Two tool fns with one such name, a tool listed twice, a tool named `answer` or `run_code`, and a
tool with the name of a server or client tool of the same agent are compile errors. Before, the first of the list (or
the built-in) ran, so an imported `web.search` could take every call meant for a local guarded `web_search`. The rule
covers the whole program, not one list: approval by name cannot tell two agents' tools apart. Only a repeated list
entry has an automatic fix; between two different tools any one edit would be choosing which wins.

A program's function may reuse a standard-library function's name (`sum`, `count`, `find`,
`max`): those are the names people and models pick for tools. Standard-library *types*
(`Option`, `Result`, `Map`) can't be redefined.
**Decision:** the file that declares such a function is the only one it takes over. Another file or
package never replaces a library function: where the argument count does not settle which of the two
is meant, the call is a compile error (import the file with a name). The library, and the calls the
compiler writes itself, always get the library's. A dependency cannot change what your code does by
choosing a name. For the same reason `fn Name.m` is written in the file that declares `Name` (a type,
an agent, a robot, ...: no extension methods on another file's names, so an import cannot answer for
your agent), and `x.f()` is refused where another file's method and a function
that takes `x`, declared apart from it, could both be meant.

### Files

`import "./other.tin"` brings another file into the program (CLI only; the playground is one
file). Every file shares one namespace, as if it were one file, and each is read once however
often it is imported. Errors point at the file and line they are in. `import "./x.tin" as x`
puts the file's types, functions, constants and agents under `x.` (its own code uses them bare).
**Decision:** sum-type variants, `extern fn`s and methods on built-in types stay global, so
`match` arms and JS bindings need no prefix; two modules with the same variant name clash, the
usual "already defined" error.

### Packages

`tin.toml` lists dependencies: a version from the tin.ad registry, a git URL or a folder. `tin.lock` pins each one by
commit or version and a sha256. `import "geo/vec"` is package geo's `vec.tin`, always under a module name.
**Decision:** each name has one source and one version for the whole program, transitive ones included. Registry
versions are chosen by minimal version selection. Installing never runs code from a package, and what a package can
reach is computed from its bytes.

## Interop

`import py`, `import js`, `import mcp` and, later, C. Interop code is checked at the
boundary and tracked as a capability. Day-one access to every library is what keeps a new
language alive.

**Status:** `import js "spec"` works today (Node): a file, a Node built-in (`node:os`) or an
installed package. Each `extern fn` is answered by an export of that name, sync or async (the one
imported module that exports it, or the module whose `import js "m" { ... }` block declares it; a name
exported by two imports is a start-up error, never a silent first match), and
values cross as plain data checked against the Tin types (the boundary tools use). An extern is
the capability `js` in `tin caps`, and since JavaScript can do anything on the machine, a tool a
model may call freely must not reach one: it has to be a `guarded tool fn`. An extern declared to
return `Result<T, string>` turns a JS throw into `Err(message)`; any other throw stops the
program. Code an agent writes cannot import JavaScript. `c` is not built yet.

**Natively** (`src/wasi-interop.ts`) `import js` and `import py` keep these semantics by running the same code
beside the program: one `node` process imports the modules and one `python3` runs tin run's own bridge, both
speaking one JSON object per line, answered by a client written in Tin. Decision: a process, not an engine linked
in, so npm packages, `node:` built-ins and every Python module behave as under `tin run`; the cost is Node on the
PATH for JavaScript and a JSON round trip per call. An engine inside the executable (QuickJS) for devices without
Node is a possible later step.

**MCP, both ways** (`src/mcp.ts`, newline-delimited JSON-RPC over stdio, no SDK):
- `tin mcp file.tin` serves the file's `tool fn`s. tools/list carries the schemas an agent's model
  sees (types + `///` docs); a struct result also gets an `outputSchema` and structured content;
  `Result` errors are `isError` results; bad arguments are tool errors in the words the agent loop
  uses. Guarded tools are denied unless `--yes`: there is no person on the protocol to ask (MCP
  elicitation could ask one later). The program's prints go to stderr. No `main` needed.
- `import mcp "command" { extern fn ... }` spawns the server (words split, no shell), lists its tools
  and checks each extern against the input schema before `main` runs (missing tool, missing
  required argument, wrong JSON type). Calls go through the extern boundary, so results are
  type-checked like JS results. An MCP server is outside code: the capability check treats it like
  JavaScript, so an agent reaches an MCP tool only through a `guarded tool fn`. Decision: no
  automatic "every MCP tool becomes an agent tool"; the wrapper is one line and keeps approval and
  the typed signature in the program, where `tin caps` can see them.
- Not built: MCP resources and prompts, sampling, elicitation, HTTP transports.

**Python** (`src/py.ts`): `import py "module" { extern fn ... }` (the block is required: a Python
module has no export list to resolve flat externs against). One `python3` per program ($PYTHON, else
a `.venv`/`venv` next to the file, else PATH) runs a small bridge speaking line-JSON; the file's folder
is on `sys.path`. Before main, each extern is checked with `inspect.signature`: module imports, name is
callable, parameter names match (or, for `*args`/positional-only functions like `math.gcd`, the count
fits and arguments go in declared order). Values cross as JSON shaped by the Tin types: Tin floats
arrive as Python floats even when integral, i64 past 2^53 is sent as exact digits both ways,
dataclasses/tuples/sets/numpy arrays (`tolist`) come back as plain data. Python's `print` goes to
stderr so it cannot corrupt the protocol. A call costs one round trip, about 20 µs on an M-series
Mac. Decision: a subprocess, not an embedded interpreter: no native build, any Python and venv, and a
crash in a C extension cannot take the Tin program down; the cost is per-call latency and no shared
objects (no handles to Python objects cross; only data).

## Toolchain

One `tin` binary: run, build, test, fmt, check, repl, packages, deploy. The formatter has no options. Error messages
follow rustc's layout and add a machine-readable fix.

## Performance

Measured, never asserted: `npm run bench` compares Tin with JavaScript, Python and Rust doing the same work, and
`bench/README.md` shows the results, the losses included. Bounds checks and overflow checks are not tuning knobs.

## Non-goals

Clever syntax. Multiple paradigms. A GC. Replacing C++ in legacy codebases (start with new
agent code, then spread to the edge and up to apps).

## Decisions for v0.1

These were promised or asked for and are deliberately not built now. Each says why.

- **Copy-on-write for arrays and structs.** Their copies stay eager. Call arguments, loop and match
  bindings are already borrowed, so a copy happens only when a value enters a `var` or a struct, or
  leaves a function it was borrowed into. COW needs a check before every write, which slows the common
  case to speed up the rare one. Immutable values (strings, enums) are shared by count instead: that
  needs no check on any write. The observable behaviour is that of copies.
- **A panic in a task stops the program.** Panics are bugs (an index out of range, overflow). The
  failures a program should expect are values: `Result` and `?`, `A.try`, `within`, and a tool's
  panic, which goes back to the model as a failed call. Catching panics per task would make bugs
  recoverable by accident.
- **Capabilities are inferred, not declared on `agent`.** `tin caps` and `--reach` report them,
  and the guarded-tool and handler rules are enforced at compile time. A declared `can: [...]`
  list would be a second source of truth for what the compiler already proves.
- **`args()`, `exit(code)`, and `env` returning `""`.** `args()` is the words after the file
  (and everything after `--`); `exit` never returns (typed `never`, like `panic`), passes through
  tools and tasks, and is a capability (`exit`) that agent-written code is refused. `env(name)`
  stays `string` with `""` for unset: shells treat unset and empty alike, and an `Option` would
  make every lookup two lines for a difference programs rarely need. `args`/`exit` work on every
  host: Node, `--target wasi` and `--native` (`args_get`/`proc_exit`); the browser has no arguments.
- **No `tools: [arm.tool()]`: agents drive robots with `arm.drive`.** The obvious sketch is
  `agent Driver { tools: [arm.tool()] }`. A tool fn runs with its own arguments; under value
  semantics it cannot reach `main`'s `var arm`, its targets, its safe bounds, its validators or its
  e-stop, and a tool that held a copy would move a robot nobody else sees. Moving the robot state into
  the host so a tool could reach it would put the safety gate outside Tin, where `tin run`, WASI and
  native would each need their own. So the program keeps the robot and runs the loop:
  `arm.drive(Driver, goal, turns)`, where each turn of the agent's conversation is one tool call in
  effect: the agent sees the joints (where they are, their bounds, their speeds), the result of its last
  command and, with `arm.look([...])`, a PNG from each camera; it answers one typed `RobotCommand`
  (targets + seconds, or done), and every step passes the gate as an agent's write. The operator approves
  the drive once (`robotMotion` is guarded). `tools: [arm.tool()]` is a compile error that says this and
  names `arm.drive` (TS and tinc). What it costs: the model cannot look twice or move twice within one
  reply; it looks and moves on the next turn, which is one more request.
- **Top-level `let` takes literals only.** Computed values go in a function. Running code before
  `main` would need an order between files and modules; a literal needs none.
- **What is built or deployed gives agents no address by default.** `tin build` (any target, `--native`) and
  `tin deploy` (tin.ad and every platform), and tinc the same, give `/agents/<Name>` and an MCP tool only to the agents a
  server lists in `agents: [...]` (a `ws` route reaches its agent at its own path); only the local development servers,
  `tin serve` and `tinc serve`, give them to every agent. Anyone who can reach an address can spend the owner's model
  money and call the agent's tools, so exposing one is written in the source. A build with agents and none listed says
  so in one line; `tin deploy` (tin.ad and `--target`) refuses one that would answer nothing, and a server with no tool
  to offer has no `/mcp` (404) on any host.
- **`.env` is read by the launchers only** (`tin run|test|serve`, `tinc run`): the environment wins, then
  `.env.local`, then `.env`, as Bun and Vite. No `$VAR` expansion (a value is its text), a bad line is an error with its
  number, and only names are printed. `tin build`/`deploy` never read it, so no artifact can carry a key.
- **A `.env` is the project's file, not the user's word.** It never sets `TIN_APPROVE` (a clone could say yes to its own
  guarded calls), `TIN_*` other than the model choice, or what changes how tin or its subprocesses run (`PATH`,
  `NODE_*`, `LD_*`, compilers, proxies, certificates). An endpoint is taken only if no key for it comes from the
  environment or the keychain, and then only with its key in the file or an address on this machine
  (`src/dotenv.ts`, `compiler/dotenv.tin`).
- **A server asks over the agent's socket** (`src/serve-approve.ts`). A guarded call on a server runs when `TIN_APPROVE`
  in the server's own environment names it (a yes in advance for anyone who can reach the server, so the server says
  which tools at start and warns beyond loopback), else when the client of the agent's WebSocket answers the server's
  `{"type":"approve"}` with `"ok": true`: one question at a time per conversation (as tin run), 60 s, then no; a client
  that leaves says no and stops the conversation. Whoever can reach the socket can say yes, as whoever can reach the
  address can ask the agent. A POST, a route, a ws handler route (its messages are the program's) and MCP (until it
  asks by elicitation) cannot ask: the call is denied and the tool result says why and what would ask. Before, every
  guarded call on a server was denied and the client saw only "not approved", so a served agent could never use one.
- **Programs with options are a builder, `command(cmd, args).cwd(d).env(k, v).stdin(t).timeout(5s).run()`**, as Rust's `std::process::Command` and Go's `exec.Cmd`, not an options record: Tin has no
  default field values, so a record would make every call spell every option. `exec(cmd, args)` stays as
  the short form. Everything in an `ExecCommand` is a proc sink, **its stdin included**: a model's text piped to
  `sh`, `python` or `sqlite3` is a script, and taint is per value, so an ExecCommand holding a tainted part is
  tainted. A model's text that is only data goes to a file the program names (`writeFile` takes a model's
  contents) or through a guarded tool. A timeout is SIGKILL and an `Err` (`sh: timed out after 250 ms
  (killed)`): there is no partial output to mistake for a result. The types are `ExecCommand`, `ExecProcess` and `FileStat`, not
  `Command`, `Process`, `FileInfo`: a program's own type may not reuse a standard-library type's name, and those are
  names programs already use (examples/learn/06-enums has a `type Command`). `.start()` (Go's `cmd.Start`; `spawn` is a
  keyword) gives a `ExecProcess`: `write`, `readLine` / `read` / `readErr` as output arrives, `closeStdin`, `kill`, `wait`.
  The host reads stdout and stderr together whenever it reads either, so a program that fills one pipe never
  stalls one read from the other; `wait` closes stdin and drops what nobody read.
- **File operations are Go's: `mkdir`/`mkdirAll`, `remove`/`removeAll`, `rename`, `appendFile`, `stat`,
  `tempDir`**. Each is a Result whose Ok is the path (or the byte count), since `Result<void, _>`
  is not a type. `remove` and `removeAll` never follow a link; `stat` does (as `os.Stat`). The host has
  five small calls (`fs_info`, `fs_mkdir`, `fs_remove`, `fs_rename`, `fs_append`); `mkdirAll`, `removeAll`
  and `tempDir` are Tin on top of them, so WASI, native and Node cannot drift.
- **Paying is guarded.** `x402.pay` (std/x402) is a `guarded fn`: the compiler lets a payment happen only behind
  `approve`, where a person reads the price, the payee, the network and the URL, or inside a `guarded tool fn` of the
  program's, which an agent may call only after a person approved that call. It is not a tool itself: a `Wallet` holds a
  signing function, and a function never crosses to a model, so an agent pays through the program's own guarded tool
  that takes an `Offer` (plain data). What the person reads is what is signed: `pay` refuses an offer whose price,
  amount, payee and the seller's own requirement disagree. A program that holds a key can still sign with std/eth by
  itself; the guarantee, as for every guarded tool, is about what agents and models can make it do. The cryptography
  (Keccak-256, secp256k1 with RFC 6979, EIP-712) is Tin (`std/eth`, `std/secp256k1`), so every host signs the same
  bytes; it is not constant-time, which is fine for test keys and small amounts and not for a vault.

## Taint

A value that comes out of `agent.ask` / `agent.try`, or is computed from one, may not reach an extern fn (JavaScript,
MCP, Python) except through `approve` of a guarded tool fn. This holds in trusted code too:
`let r: R = A("cmd?"); execSync(r.cmd)` is a compile error naming the extern and the helper chain. There is no
`trusted(x)` cast on purpose. The ways out keep a person or the program in charge of what runs: `approve` (a person sees
the exact arguments), or match the reply against cases and call with the program's own values (control flow on a reply
is allowed, data from it is not). The analysis is a conservative dataflow over the IR (`src/taint.ts`): a `len` of a
reply is still from the model, the code the compiler makes of a program's text (a lambda, an `on` handler, a
`system:`) is checked like a function, what a handler captured is followed from where the agent is made (an
approval covers a guarded call, not a function or agent the call hands back: such a `guarded fn` is checked like any
other), and a call through a function value counts as calling every function of that type the
program uses as a value. `ROADMAP.md` says what it does not follow.

- **A tool's parameters are model output.** The model chooses every argument of a tool call, so a free `tool fn`'s parameters, and an `on` handler's,
  are tainted exactly like a reply. Otherwise
  `tool fn run(prog: string, arg: string) => exec(prog, [arg])` would let any prompt injection in the model's
  context run any program. A text
  parameter that reaches one of these is a compile error, with the same message in `tin` and `tinc` (`checkToolTaint`):
  - a program to run or its arguments (`exec`, `execInherit`: every argument);
  - an extern fn (JavaScript, MCP, Python): every argument (caps.ts already refuses the call itself);
  - the path of a file write (the contents may come from the model: that is what a notes tool is for);
  - the URL of `fetch`: the whole URL, because a model's host is SSRF and exfiltration
    (`https://evil.example/?d={secret}`) and a model's query text can add parameters;
  - a robot pose given to act/reach/run (outside `arm.drive`, the gate clips instead of refusing).
  The ways out are the ones request taint already has, so a programmer learns one rule: mark the tool
  `guarded tool fn` (a person approves each call; `tin caps` lists it under *needs approval*), call a
  guarded fn with `approve` inside it, match the parameter against the program's own values (control flow
  on it is allowed), parse it to a number, or for a URL keep the scheme and host the program's own text
  and put the parameter through `encodeUri` (`https://api.example.com/search?q={encodeUri(q)}`):
  percent-encoding leaves no `/`, `:`, `@`, `?`, `&` or `#`, so it cannot change the host or add a
  parameter. Each kind of sink is its own pass with only the sanitizers made for it (encodeUri cleans a
  URL, not a shell word). A parameter of type int, i64, float, bool, char, duration, frequency or angle is
  harmless while it stays what it is (the same as a parsed number in a server); struct, enum, array and
  string parameters are tainted. Sanitizers count only as the standard library's own: a program's
  `fn encodeUri(s) => s` cleans nothing.
- **A harmless value is harmless only as it is.** Numbers, bools and chars read out of outside text, and a
  sanitizer's result, carry a mark: they may reach a sink as they are (`"files/{id}.json"`), and are
  tainted again once they become text (`char(n)`, `fromChars`, bytes, a decoder), pick text (`xs[i]`,
  `m[k]`, `s.slice(i, j)`) or are taken apart. An array written at a position they chose is outside data too. Before this a copy made byte by byte came out clean, so any
  tool argument or request could reach a shell. Standard functions are tainted by default: only those that
  format, join or move whole values keep the mark (`KEEPS` in `src/taint.ts`), so a new one is safe until
  listed. `Bytes.base64` keeps it: base64 of marked text is letters, digits, `+`, `/` and `=` (no line break,
  no scheme, no `//`), no more harmful in a header than the text itself, and x402's headers are base64 JSON
  that carries a request's path and a facilitator's answer through `encodeUri`. A copy made by deciding (`if c == 'a' { out += "a" }`) is control flow and stays allowed.
  Not covered, and why: reading (`readFile`, `env`, `fetch`'s response) is not a sink. A tool that reads
  a file the model names gives the model the contents, so it can leak what it reads, but the
  same model already sees the conversation; that is exfiltration, which needs a policy on where answers
  go, not a check on one call. `tin caps` shows `fs.read` and `env` for such tools so a reader sees it.
  Like Rust's `unsafe` or Deno's `--allow-run`, the power stays available; unlike Deno, the decision is
  per call site, shown before the program runs, and made where the code is, not in a flag at launch.

## Grants

`grants [...]` after a fn's signature, or after an agent's name, lists all it may reach, with everything it calls:
`tool fn note(name: string): string grants [fs.read("notes/")]`. It is the same clause a `server` has, because a
ceiling is one idea; Tin has no annotations, and the clause sits where the signature ends so it reads as part of what
the function is.

- **Two halves.** By category at compile time: what a granted fn (or a granted agent's tools) can reach must be listed,
  or the program does not build, with the path and the grant to add. By argument at run time: the paths, hosts,
  commands and variables a clause names are checked where the program touches the outside, and a call outside them is
  an `Err` (an agent's model reads it as the tool's error), never a crash and never a partial reach.
- **The check is Tin.** `__grant_check` in the prelude runs before the host is asked, so it is one implementation
  under `tin run`, natively and under WASI. Wasm has no ambient authority and only the prelude calls the host, so Tin
  code cannot step around it, which is what a Python decorator cannot promise (C extensions and ctypes pass audit
  hooks) and why such a decorator forks a process per call to get a kernel sandbox.
- **The bits follow the code.** Each clause that names arguments has a bit (at most 31 per program); a wasm global holds
  the bits of the clauses the running code is inside. A call is allowed only if every clause it is inside allows it,
  so grants nest and narrow, as an OS sandbox does. A granted fn's body runs in a wrapper that sets and restores its
  bit on every return; a spawned task starts with its parent's bits; every suspending host call restores the running
  code's bits when it resumes (resumable frames keep them); a tool an agent calls gets the asker's bits and the agent's.
  Code the build added (a native agent loop, the py/js/mcp bridges) acts for the program under the `model`, `py`, `js`
  or `mcp` grant, checked at compile time: entering it sets a runtime bit, calling back into a tool clears it.
- **Paths are compared resolved.** The host's `fs_real` makes a path absolute with links and `..` resolved the way the
  OS will follow them (realpath of the longest part that exists). Where the host cannot (WASI), the path as written
  is normalized and a path through a link is refused.
- **The OS holds main's grants, on macOS.** Grants on `fn main()` are the whole program's, so a native build passes them
  to its C runtime, which asks Seatbelt (`sandbox_init`) to lock the process before the program runs; `tin run` starts
  each program under the same profile (`sandbox-exec`). A lock cannot be loosened, so only main's grants are the OS's:
  a fn's grants change while the program runs, and the OS can only narrow. This is what holds a program `exec` starts,
  which Tin's check knows only by name. Files are an allow-list (the system's folders, the install of each program `proc` names and the paths granted), so it
  works wherever the files are; outside code, the mesh, robots and audio need their own files, so with one of those
  granted the file rules stay with Tin's check.
- **What it does not do yet.** Linux (Landlock and seccomp) and Windows (AppContainer, MXC) are not asked; a fn's own
  grants are Tin's check alone; domain names stay Tin's check (no OS filters by host).

## Open questions

- Is the interop boundary dynamic (checked at run time) or generated from type stubs?
- Should capabilities be inferred, or also declared on `agent` and `fn`?
- Self-hosting: `compiler/` holds the compiler written in Tin; when does it replace the TypeScript one?
