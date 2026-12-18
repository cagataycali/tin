// The host interface: every function a Tin module may import from its runtime.
// Shared by the compiler (signatures) and the runtime (implementations).
//
// `suspends` marks imports that may pause the calling task and resume it later
// (WebAssembly JS Promise Integration). That is how Tin gets an event loop
// without coloured functions: any call can suspend, the stack is switched.

export type HostType = 'int' | 'float' | 'bool' | 'string' | 'void' | 'agent' | 'duration'

export interface HostFn {
  params: HostType[]
  ret: HostType
  suspends?: boolean
  /** answered inside the module itself (a wasm global), never imported */
  inline?: boolean
}

export const HOST: Record<string, HostFn> = {
  // output
  print: { params: ['string'], ret: 'void' },
  write: { params: ['string'], ret: 'void' },
  // a line on stderr (std eprint)
  eprint: { params: ['string'], ret: 'void' },
  panic: { params: ['string'], ret: 'void' },
  // the bits of the grants the running code is inside (src/grants.ts): global 2 of the module, exported as __grants
  grants_get: { params: [], ret: 'int', inline: true },
  grants_set: { params: ['int'], ret: 'void', inline: true },
  // a path made absolute with its links resolved, for the grants check ("" where the host cannot say: it then
  // compares the path as written, normalized)
  fs_real: { params: ['string'], ret: 'string' },
  // conversions that are painful to do in wasm
  float_to_str: { params: ['float'], ret: 'string' },
  float_fixed: { params: ['float', 'int'], ret: 'string' },
  parse_float: { params: ['string'], ret: 'float' },
  parse_ok: { params: [], ret: 'bool' },
  // byte encodings for the prelude (Bytes.base64, base64Bytes, Bytes.hex, hexBytes): kind 0 base64, 1 hex, of the n
  // bytes or characters at the address src into the address dst. The host does a leading part as fast as it can and
  // returns how much of the input it did (natively NEON or SSSE3; V8's own under tin run; WASI none): the prelude does the
  // rest and finds every error. Encode: base64 whole groups of 3 bytes. Decode: base64 groups of 4 characters of either
  // alphabet, hex pairs of either case, stopping before the first group that has a character that is not one.
  bytes_encode: { params: ['int', 'int', 'int', 'int'], ret: 'int' },
  bytes_decode: { params: ['int', 'int', 'int', 'int'], ret: 'int' },
  // math
  sin: { params: ['float'], ret: 'float' },
  cos: { params: ['float'], ret: 'float' },
  tan: { params: ['float'], ret: 'float' },
  exp: { params: ['float'], ret: 'float' },
  ln: { params: ['float'], ret: 'float' },
  pow: { params: ['float', 'float'], ret: 'float' },
  random: { params: [], ret: 'float' },
  // n bytes from the operating system's secure random source (crypto.getRandomValues, WASI random_get /
  // wasi:random, getentropy natively), as raw bytes (Bytes on the Tin side); taped like random
  random_bytes: { params: ['int'], ret: 'string' },
  // the digest of data (kinds: src/prelude.ts hashing; the key is read for the HMACs only) written at the address out →
  // true, or false where the host has nothing faster than the module's own Tin code, which then does the work (a browser,
  // WASI). Natively the CPU's SHA instructions (src/native/digest.c), under tin run node:crypto.
  digest: { params: ['int', 'string', 'string', 'int'], ret: 'bool' },
  // SQLite (std/sqlite; src/sqlite-host.ts is the contract): open a file (or ":memory:") → a handle > 0, or 0 with the
  // reason in sqlite_answer; run one statement (values as raw bytes) or a script → "+" JSON or "-" why; close
  sqlite_open: { params: ['string'], ret: 'int' },
  sqlite_answer: { params: [], ret: 'string' },
  sqlite_run: { params: ['int', 'string', 'string', 'int'], ret: 'string' },
  sqlite_close: { params: ['int'], ret: 'void' },
  // time and the event loop
  now: { params: [], ret: 'duration' },
  // the wall clock: Unix time in milliseconds (JS Date.now(); tinhost clock_wall_ms)
  wall_ms: { params: [], ret: 'float' },
  sleep: { params: ['duration'], ret: 'void', suspends: true },
  duration_to_str: { params: ['duration'], ret: 'string' },
  spawn: { params: ['int', 'int'], ret: 'void' },
  await_task: { params: ['int'], ret: 'void', suspends: true },
  task_done: { params: ['int'], ret: 'void' },
  task_stop: { params: ['int'], ret: 'void' },
  // code written by an agent: calls back to the agent's tools, and a step budget
  extern_call: { params: ['int', 'int'], ret: 'int', suspends: true },
  // the same call for `import js` externs: a separate name so capabilities can tell them apart
  js_call: { params: ['int', 'int'], ret: 'int', suspends: true },
  fuel: { params: [], ret: 'void' },
  // The first, uninterrupted part of a finished task still counts against within's limit.
  task_in_time: { params: ['int', 'duration'], ret: 'bool' },
  task_wait: { params: ['int', 'duration'], ret: 'bool', suspends: true },
  // io
  fetch: { params: ['string'], ret: 'string', suspends: true },
  // telemetry (std span): start a span under the calling task's current one → handle (0 = no telemetry);
  // end it (ok = the body finished); an attribute on the innermost open span of the calling task
  span_start: { params: ['string'], ret: 'int' },
  span_end: { params: ['int'], ret: 'void' },
  span_attr: { params: ['string', 'string'], ret: 'void' },
  fetch_ok: { params: [], ret: 'bool' },
  // streamed HTTP, the base of the model providers written in Tin (std http()). Strings here are
  // raw bytes (Bytes on the Tin side). start never blocks: a handle > 0, or < 0 with http_error().
  http_start: { params: ['string', 'string', 'string', 'string'], ret: 'int' },
  // waits for the status line: 100..599, or < 0 (then http_error() says why)
  http_head: { params: ['int'], ret: 'int', suspends: true },
  // the response headers, "name: value\n" each, names lower-case
  http_headers: { params: ['int'], ret: 'string' },
  // the next chunk of the body; "" at the end; on a failure "" and http_error() is not empty
  http_read: { params: ['int'], ret: 'string', suspends: true },
  http_error: { params: ['int'], ret: 'string' },
  http_close: { params: ['int'], ret: 'void' },
  // a WebSocket client (std wsConnect): open(url, "name: value\n" headers, ms) waits at most ms for the handshake →
  // handle > 0, or < 0 with wsc_error(); send(h, 1 text | 2 binary, data) → "" or why; recv → 1 text, 2 binary
  // (wsc_data has it), 0 closed, -1 failed (wsc_error says why)
  wsc_open: { params: ['string', 'string', 'int'], ret: 'int', suspends: true },
  wsc_send: { params: ['int', 'int', 'string'], ret: 'string', suspends: true },
  wsc_recv: { params: ['int'], ret: 'int', suspends: true },
  wsc_data: { params: ['int'], ret: 'string' },
  wsc_error: { params: ['int'], ret: 'string' },
  wsc_close: { params: ['int'], ret: 'void' },
  // the next message if one is there now, without waiting: as wsc_recv, or -3 (a voice agent's model socket without
  // JavaScript, src/wasi-voice.ts, read between the other things a call waits for)
  wsc_poll: { params: ['int'], ret: 'int' },
  // a WebSocket server route with handlers (ws "/p" { open/message/close }, src/ws-handlers.ts): each connection is a
  // task running __ws<i>(h). head → JSON {id, path, params, query, headers}; next waits for a message → 1 text, 2 binary
  // (wsp_data has it), 0 closed (wsp_code / wsp_reason say how); send(h, 1|2, data) → "" or why (queue full, closed);
  // sub(h, topic, 1|0) → topics h is in now, -1 when refused (topic over 256 bytes, or a 257th);
  // pub(topic, 1|2, data, except h or 0) → how many peers it was queued for; done(h) ends the connection's task
  // TCP (std tcpConnect / tcpListen): connect(host, port, timeout ms) → handle > 0, or < 0 with
  // tcp_error(-h); listen(address, port) → handle or < 0; accept waits; write → "" or why; read(h, max) / line(h) →
  // 1 data (tcp_data), 0 the other side closed, -1 failed (tcp_error); timeout(h, ms) for every later read and write
  tcp_connect: { params: ['string', 'int', 'int'], ret: 'int', suspends: true },
  tcp_listen: { params: ['string', 'int'], ret: 'int', suspends: true },
  tcp_accept: { params: ['int'], ret: 'int', suspends: true },
  tcp_port: { params: ['int'], ret: 'int' },
  tcp_remote: { params: ['int'], ret: 'string' },
  tcp_write: { params: ['int', 'string'], ret: 'string', suspends: true },
  tcp_read: { params: ['int', 'int'], ret: 'int', suspends: true },
  tcp_line: { params: ['int'], ret: 'int', suspends: true },
  tcp_data: { params: ['int'], ret: 'string' },
  tcp_error: { params: ['int'], ret: 'string' },
  tcp_timeout: { params: ['int', 'int'], ret: 'void' },
  tcp_close: { params: ['int'], ret: 'void' },
  // UDP (std udpBind) and DNS (std resolve): bind(address, port) → handle or < 0 (udp_error(-h)); send(h, host, port,
  // data) → "" or why; recv(h) waits → 1 (udp_data, udp_from = "ip", udp_from_port), -1 failed or timed out;
  // resolve(host) → "+" and the addresses (one per line), or "-" and why
  udp_bind: { params: ['string', 'int'], ret: 'int', suspends: true },
  udp_port: { params: ['int'], ret: 'int' },
  udp_send: { params: ['int', 'string', 'int', 'string'], ret: 'string', suspends: true },
  udp_recv: { params: ['int'], ret: 'int', suspends: true },
  udp_data: { params: ['int'], ret: 'string' },
  udp_from: { params: ['int'], ret: 'string' },
  udp_from_port: { params: ['int'], ret: 'int' },
  udp_error: { params: ['int'], ret: 'string' },
  udp_timeout: { params: ['int', 'int'], ret: 'void' },
  udp_close: { params: ['int'], ret: 'void' },
  dns_resolve: { params: ['string'], ret: 'string', suspends: true },
  // the hub process of a native server: the next connection handed to it (waits), and its route index
  wsp_accept: { params: [], ret: 'int', suspends: true },
  wsp_route: { params: ['int'], ret: 'int' },
  wsp_head: { params: ['int'], ret: 'string' },
  wsp_next: { params: ['int'], ret: 'int', suspends: true },
  wsp_data: { params: ['int'], ret: 'string' },
  wsp_code: { params: ['int'], ret: 'int' },
  wsp_reason: { params: ['int'], ret: 'string' },
  wsp_send: { params: ['int', 'int', 'string'], ret: 'string' },
  wsp_close: { params: ['int', 'int', 'string'], ret: 'void' },
  wsp_sub: { params: ['int', 'string', 'int'], ret: 'int' },
  wsp_pub: { params: ['string', 'int', 'string', 'int'], ret: 'int' },
  wsp_buffered: { params: ['int'], ret: 'int' },
  wsp_done: { params: ['int'], ret: 'void' },
  // a handler of a native hub panicked (it counts them: past a budget the hub retires, src/native/hub.c)
  wsp_panic: { params: ['int'], ret: 'void' },
  // robot worlds behind the backend contract (src/robot-world.ts, src/robot-host.ts): the MuJoCo world and later the
  // Python bridge. open(kind, world) → handle > 0, or 0 with the reason in robot_error. Targets are set per joint in the
  // description's order, then one step advances the world; q/qd/base read it back (radians, rad/s, metres, quaternion).
  robot_open: { params: ['string', 'string'], ret: 'int', suspends: true },
  robot_error: { params: [], ret: 'string' },
  // robot_set(h, -1, seconds): the world's own watchdog timeout (a hardware world holds the arm on its own thread)
  robot_set: { params: ['int', 'int', 'float'], ret: 'void' },
  // suspends: a world behind a process (world: py) answers asynchronously; MuJoCo answers at once (no suspension)
  robot_step: { params: ['int', 'float'], ret: 'void', suspends: true },
  robot_q: { params: ['int', 'int'], ret: 'float' },
  robot_qd: { params: ['int', 'int'], ret: 'float' },
  robot_time: { params: ['int'], ret: 'float' },
  // floating-base pose: i = 0..2 position, 3..6 quaternion w x y z; NaN when the robot is fixed to the world
  robot_base: { params: ['int', 'int'], ret: 'float' },
  // one camera frame (name, w, h): w*h*3 RGB bytes, rows from the top; "" with the reason in robot_error
  robot_camera: { params: ['int', 'string', 'int', 'int'], ret: 'string', suspends: true },
  // a named body of the robot's scene (a game piece): "x y z" in metres, world frame, then a tab and the scene cell it
  // rests on ("" off the board); "" for no such body or a world that reports none
  robot_body: { params: ['int', 'string'], ret: 'string' },
  robot_close: { params: ['int'], ret: 'void' },
  // a body's own verbs and state: "status" → its refusal of the last step ("" = none, "estop: …": a robot this program
  // serves, latched by an e-stop over the mesh, src/robot-host.ts latch); "estop [by]", "resume <operator>", "hold" → ""
  // when done, else the reason. Local worlds answer "" (the prelude's own latch does the work).
  robot_cmd: { params: ['int', 'string'], ret: 'string', suspends: true },
  // learned policies (src/robot-policy.ts): open("onnx:holosoma" | "hub:org/name" | "remote:https://…", model, world)
  // → handle > 0, or 0 with the reason in policy_error ("kind?:" = a spec built at run time, checked by the allowlist).
  // Each tick: set q (i < n) and q̇ (n ≤ i < 2n), act(h, world, period, t) → n targets ready, 0 = hold, −1 = failed.
  policy_open: { params: ['string', 'string', 'int'], ret: 'int', suspends: true },
  policy_error: { params: [], ret: 'string' },
  policy_set: { params: ['int', 'int', 'float'], ret: 'void' },
  policy_act: { params: ['int', 'int', 'float', 'float'], ret: 'int', suspends: true },
  policy_out: { params: ['int', 'int'], ret: 'float' },
  policy_name: { params: ['int'], ret: 'string' },
  policy_close: { params: ['int'], ret: 'void' },
  // files (capabilities fs.read / fs.write). Contents are raw bytes (Bytes on the Tin side).
  // read/list answer "+" + data or "-" + the reason; write answers "" or the reason; stat 0 none, 1 file, 2 directory
  fs_read: { params: ['string'], ret: 'string' },
  fs_write: { params: ['string', 'string'], ret: 'string' },
  // run a program (std exec): cmd, each argument followed by a NUL, inherit stdio → "+status\nN\n" + N bytes of stdout + stderr, or "-" + why
  proc_run: { params: ['string', 'string', 'bool'], ret: 'string' },
  // with options (std command): opts = cwd, timeout ms, clear-env 0/1, then K=V..., each followed by a NUL; stdin bytes
  proc_run2: { params: ['string', 'string', 'string', 'string', 'bool'], ret: 'string' },
  // a running program (std Command.start): spawn → handle > 0, or 0 with proc_error() saying why; read(h, 1 stdout chunk |
  // 2 stderr chunk | 3 stdout line) → "+" + bytes, "." at the end; write → "" or why; close = its stdin; wait → status (frees h)
  proc_spawn: { params: ['string', 'string', 'string'], ret: 'int', suspends: true },
  proc_error: { params: [], ret: 'string' },
  // assertEq is about to fail: (call, expected, actual) as text, for tin test --json (pure: nothing leaves the program)
  test_fail: { params: ['string', 'string', 'string'], ret: 'void' },
  // fakeClock(start unix ms) / advanceClock(d): a clock only the program sees (capability clock)
  clock_fake: { params: ['float'], ret: 'void' },
  clock_advance: { params: ['duration'], ret: 'void' },
  // assertSnapshot under tin test: the value as text → "" (it matches, or it was saved) or why it fails
  snapshot: { params: ['string'], ret: 'string' },
  proc_read: { params: ['int', 'int'], ret: 'string', suspends: true },
  proc_write: { params: ['int', 'string'], ret: 'string', suspends: true },
  proc_close: { params: ['int'], ret: 'void' },
  proc_wait: { params: ['int'], ret: 'int', suspends: true },
  proc_kill: { params: ['int'], ret: 'void' },
  fs_list: { params: ['string'], ret: 'string' },
  fs_stat: { params: ['string'], ret: 'int' },
  // stat (links followed) → "+" kind byte (f/d/o), size and mtime ms as little-endian u64, 1 if path is a link; or "-" + why
  fs_info: { params: ['string'], ret: 'string' },
  // mkdir / remove (a file, a link itself or an empty directory) / rename / append (path, data) → "" or why
  fs_mkdir: { params: ['string'], ret: 'string' },
  fs_remove: { params: ['string'], ret: 'string' },
  fs_rename: { params: ['string', 'string'], ret: 'string' },
  fs_append: { params: ['string', 'string'], ret: 'string' },
  // a WAV file that grows (a speaker's, src/wasi-voice.ts): its RIFF and data sizes set from its length → "" or why
  fs_wav_sizes: { params: ['string'], ret: 'string' },
  input: { params: ['string'], ret: 'string', suspends: true },
  // whether the last input() found the end of input (it then gave "")
  input_ended: { params: [], ret: 'bool' },
  approve_call: { params: ['string', 'string'], ret: 'bool', suspends: true },
  env: { params: ['string'], ret: 'string' },
  // the program's command-line arguments, joined with \0
  args: { params: [], ret: 'string' },
  // stop the whole program with this exit status
  exit: { params: ['int'], ret: 'void' },
  // agents
  agent_new: { params: ['int', 'string', 'string', 'int', 'int', 'int', 'int', 'int', 'int'], ret: 'agent' },
  agent_ask: { params: ['agent', 'string', 'int'], ret: 'int', suspends: true },
  agent_try: { params: ['agent', 'string', 'int', 'int'], ret: 'int', suspends: true },
  // fromJson: text → Result<T, string> (T = types[arg 2], the Result = types[arg 3])
  json_decode: { params: ['string', 'int', 'int'], ret: 'int' },
  agent_reset: { params: ['agent'], ret: 'void' },
  agent_fresh: { params: ['agent'], ret: 'agent' },
  // agents are shared values, counted like closures: a copy is one more reference, the last drop frees the agent
  // (a declaration's own agent is never freed)
  agent_retain: { params: ['agent'], ret: 'agent' },
  agent_drop: { params: ['agent'], ret: 'void' },
  // request options (thinking, headers, ...) as JSON, from src/agent-opts.ts; returns the same agent
  agent_opts: { params: ['agent', 'string'], ret: 'agent' },
  // what the agent's last model call reported, as JSON (prelude Agent.lastReply)
  agent_reply: { params: ['agent'], ret: 'string' },
  // A.with { ... }: request options for the agent's next question only (JSON from src/agent-opts.ts); returns the agent
  agent_with: { params: ['agent', 'string'], ret: 'agent' },
  agent_turns: { params: ['agent'], ret: 'int' },
  agent_tokens: { params: ['agent'], ret: 'int' },
  agent_save: { params: ['agent'], ret: 'string' },
  agent_restore: { params: ['agent', 'string', 'int'], ret: 'int' },
  // the agent runtime written in Tin for hosts without JS (src/wasi-agents.ts) calls back: 0 = the mock's next id,
  // 1 = text streamed (a), 2 = a tool call (name a, input b), 3 = its result (name a, output b, ok); + 16 × the agent's handle
  // (it suspends: an `on` handler may wait, and then the call is made again to let it go on)
  agent_event: { params: ['int', 'string', 'string', 'int'], ret: 'int', suspends: true },
  // hosts without JS (wasi-shim/src/agents.rs), for the loop written in Tin: take an agent for one question (handle,
  // token budget → 0 granted, waiting first if it is busy; 1 re-entrant, 2 too deep, 3 would never end)
  agent_begin: { params: ['int', 'int'], ret: 'int', suspends: true },
  // and its small questions (op, handle, a, b): see the ops in wasi-shim/src/agents.rs tin_agent_ctl
  agent_ctl: { params: ['int', 'int', 'int', 'int'], ret: 'int' },
  // an agent's state (JSON text) as the runtime written in Tin keeps it between questions
  agent_state: { params: ['agent'], ret: 'string' },
  agent_set_state: { params: ['agent', 'string'], ret: 'void' },
  // hosts without JS: the conversation, a Tin Json[] the host keeps by pointer (0 = none yet)
  agent_conv: { params: ['agent'], ret: 'int' },
  // a server that spawns, without JS: its request runs as the scheduler's first task (src/wasi-serve.ts __tin_serve_main)
  serve_arg: { params: ['int'], ret: 'string' },
  serve_done: { params: ['string'], ret: 'void' },
  // a WebSocket route of a native server (wasi-shim/src/ws.rs): "T" + text, "B" (binary) or "" (closed)
  ws_recv: { params: [], ret: 'string' },
  ws_send: { params: ['string'], ret: 'void' },
  // the same within ms (an approval question waiting for its answer, src/wasi-endpoints.ts ASK_FNS): "W" when none came
  ws_recv_within: { params: ['int'], ret: 'string' },
  // a binary message on it (a voice agent's speech, src/wasi-voice.ts); ws_recv gives a binary one as "B" + its bytes
  ws_send_bin: { params: ['string'], ret: 'void' },
  // the largest message the socket takes from now on (a voice agent's takes pictures: src/serve.ts messageLimit)
  ws_max: { params: ['int'], ret: 'void' },
  // close it with this code and reason (a voice agent's call has ended)
  ws_close: { params: ['int', 'string'], ret: 'void' },
  // an agent endpoint's event stream, without JS (wasi-shim/src/sse.rs): start it with its head ("status\nname: value\n…"),
  // after which every agent event goes out as an SSE event; send one more event (name, JSON); serve_done ends it
  sse_start: { params: ['string'], ret: 'void' },
  sse_send: { params: ['string', 'string'], ret: 'void' },
  agent_set_conv: { params: ['agent', 'int'], ret: 'void' },
  // talking agents (speech to speech): a live session per open(), audio held by the host
  voice_new: { params: ['int', 'string', 'string', 'string', 'duration', 'int', 'int', 'int', 'int', 'int', 'int', 'int', 'int'], ret: 'agent' },
  voice_open: { params: ['agent'], ret: 'int', suspends: true },
  voice_talk: { params: ['agent', 'int', 'int'], ret: 'string', suspends: true },
  voice_say: { params: ['int', 'string'], ret: 'void', suspends: true },
  voice_send: { params: ['int', 'int'], ret: 'void', suspends: true },
  // a picture shown to the session: the MessagePart's block as JSON
  voice_see: { params: ['int', 'string'], ret: 'void', suspends: true },
  voice_next: { params: ['int', 'int'], ret: 'int', suspends: true },
  voice_interrupt: { params: ['int'], ret: 'void', suspends: true },
  voice_stop: { params: ['int'], ret: 'void', suspends: true },
  voice_save: { params: ['int'], ret: 'string' },
  audio_mic: { params: [], ret: 'int' },
  audio_read: { params: ['int'], ret: 'int', suspends: true },
  audio_speaker: { params: [], ret: 'int' },
  audio_play: { params: ['int', 'int'], ret: 'void', suspends: true },
  audio_clear: { params: ['int'], ret: 'void' },
  audio_seconds: { params: ['int'], ret: 'float' },
  audio_rate: { params: ['int'], ret: 'int' },
  audio_tone: { params: ['float', 'duration'], ret: 'int' },
  audio_silence: { params: ['duration'], ret: 'int' },
  audio_level: { params: ['int'], ret: 'float' },
  // the mesh (std/mesh, src/mesh-host.ts): every reply is '+' + JSON on success or '-' + the error text
  // Bluetooth Messaging uses the same mesh waits and subscriptions
  mesh_bt_open: { params: ['string'], ret: 'string', suspends: true },
  mesh_bt_peers: { params: [], ret: 'string', suspends: true },
  mesh_bt_send: { params: ['string', 'string', 'duration'], ret: 'string', suspends: true },
  mesh_bt_receive: { params: ['duration'], ret: 'string', suspends: true },
  mesh_bt_serve: { params: [], ret: 'string', suspends: true },
  mesh_peers: { params: [], ret: 'string', suspends: true },
  mesh_ask: { params: ['string', 'string', 'duration'], ret: 'string', suspends: true },
  mesh_put: { params: ['string', 'string'], ret: 'string', suspends: true },
  mesh_sub: { params: ['string'], ret: 'int', suspends: true },
  // a device's state and events as a subscription (0 = refused: mesh_next(0) says why); read with mesh_next
  mesh_events: { params: ['string', 'string'], ret: 'int', suspends: true },
  mesh_next: { params: ['int', 'duration'], ret: 'string', suspends: true },
  mesh_estop: { params: ['string', 'string'], ret: 'string', suspends: true },
  // serving: announce this program as an agent and take the asks peers send it (docs/design/mesh.md §4–5)
  mesh_serve: { params: ['string', 'int'], ret: 'string', suspends: true },
  mesh_take: { params: ['int', 'duration'], ret: 'string', suspends: true },
  mesh_answer: { params: ['int', 'string', 'string', 'int'], ret: 'string', suspends: true },
  // strands-robots devices (std/mesh devices/observe/describe/act): tenant, device, rpc, args JSON, timeout
  mesh_devices: { params: ['string', 'duration'], ret: 'string', suspends: true },
  mesh_rpc: { params: ['string', 'string', 'string', 'string', 'duration'], ret: 'string', suspends: true },
  mesh_act: { params: ['string', 'string', 'string', 'duration'], ret: 'string', suspends: true },
  // a robot of this program served as a strands-robots device (src/mesh-device.ts): tenant, device, record, its world
  // handle (latched by an e-stop) and whether it is real; then its state and events out. take/answer serve its rpcs.
  // the robot verbs an agent's tools act on: two values the host keeps for the program, by slot (-1 reads one, anything
  // else replaces it and answers the one before; src/robot-prelude.ts __verbs_now, __runs_now)
  robot_lend: { params: ['int', 'int'], ret: 'int' },
  mesh_mount: { params: ['string', 'string', 'string', 'int', 'int'], ret: 'string', suspends: true },
  mesh_emit: { params: ['int', 'string', 'string'], ret: 'string', suspends: true },
}

export const hostWasmType = (t: HostType): 'i32' | 'f64' | null => (t === 'void' ? null : t === 'float' || t === 'duration' ? 'f64' : 'i32')

/** Where the allocator writes OOM_MAGIC before it traps, so the runtime can say "out of memory". */
export const OOM_FLAG = 12
export const OOM_MAGIC = 0x214d4f4f // "OOM!"
