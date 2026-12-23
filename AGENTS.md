# AGENTS.md: working on Tin

For AI coding agents and for people. Read this first, then `DESIGN.md` for the why. Every path and
command here exists and runs; `tests/agents-md.test.ts` checks the paths on every `npm test`.

## What Tin is

- A small, typed language where `agent`, `tool fn` and `guarded tool fn` are syntax. It compiles to
  WebAssembly with its own backend (no LLVM, no binaryen, no wabt).
- Tool schemas come from types and `///` docs. Model replies come back as typed values. The compiler
  proves what each agent can reach, and that every guarded call is approved, before anything runs.
- The same program runs under `tin run` (Node), in a browser worker (the playground), as a WASI module
  and as a native executable. The compiler is TypeScript run directly by Node ≥ 24; there is no build step.

## Architecture

```
source ─ lexer.ts ─ parser.ts ─ ast.ts ─ checker.ts ──────────── ir.ts (typed, monomorphised)
                                           ├ patterns.ts   exhaustiveness / redundancy of match
                                           ├ caps.ts       reachability + the approval proof
                                           └ taint.ts      model output → extern fn needs approve
ir ─ codegen.ts (+ opt.ts) ─ .wasm ─┬ runtime.ts + host.ts   tin run, the browser, Node hosts
                                    ├ wasi.ts + wasi-shim.wasm   tin build --target wasi
                                    └ native.ts + native/abi.c    tin build --native (wasm2c + cc)
```

- **Front end.** `lexer.ts` has no newline tokens (each token knows if a newline came before it, so no
  semicolons), splits `"{expr}"` interpolation into parts, keeps `///` docs and lexes `250ms` / `135Hz`
  as unit literals. `parser.ts` is recursive descent. `compiler.ts` `check()` parses `PRELUDE`
  (`prelude.ts`, the standard library written in Tin) once, prepends it, and runs the `Checker`.
- **Checker** (`checker.ts`, the biggest file). Types, generics by monomorphisation (only reachable code is
  instantiated, which also tree-shakes the stdlib), closures converted, matches lowered to branches,
  value semantics (ownership, copies, `inout`) and deterministic frees (`dropScope`, `dropVal`). At the end
  of `run()` it calls `new Capabilities(program).check()` and `checkTaint(program)`.
- **Backend.** `codegen.ts` writes wasm bytes directly, with a size-class free-list allocator and the
  `OOM_FLAG`. `opt.ts` holds performance-only IR passes (`outlineEntryLoops`); they may not change
  output, panics or allocation. `compile()` = `check()` → `markSyncTools()` → `generate()`.
- **Host and runtime.** `host.ts` `HOST` lists every import a module may use, with `suspends` for ones
  that pause a task (WebAssembly JSPI: direct-style async, no coloured functions). `runtime.ts`
  `instantiate(wasm, RuntimeOptions)` implements them for Node and the browser, and contains the agent
  loop (model → tools → model until an answer), tasks (`spawn`/`await`/`within`, `stopTree`), approval,
  typed replies and record/replay (`tape.ts`). `action.ts` is "code as action": an agent with
  `code: true` answers with a Tin program that is compiled, capability-checked and run with fuel.
- **Models.** `models.ts` defines the one interface, `Chat = (ChatRequest) => ChatResponse`, plus
  `mockChat` (`model: "mock"`, offline, deterministic). `ModelResolver` maps a model string to a `Chat`.
  The CLI passes `nodeModels()` (`providers.ts`: the Anthropic SDK, loaded on first use, plus
  `envProviders`); browser hosts pass `envModels(env)` (`env-models.ts`). `routing.ts` wraps either.
- **Model strings** (`model-names.ts` `splitModel`): `provider:model`, split at the first colon when the
  prefix is in `PROVIDERS`; the rest is the provider's own id, colons included (`ollama:llama3:8b`).
  No known prefix = a Claude name or `mock`. `a | b | c` is a fallback chain; `route(by: m; label: m; …)`
  is a classifier route. Defaults: `TIN_MODEL`, else `DEFAULT_MODEL` in `fetch-provider.ts`.
- **Voice (bidi).** `voice agent Name { … }` is a talking agent. `bidi.ts` is the `BidiModel` contract
  (start/send/receive/stop/restart) and `BidiSession` (one reader per connection, tools run while audio
  streams, barge-in, restarts). Voice model strings: `mock`, `openai-realtime:`, `gemini-live:`,
  `bedrock-sonic:` (`voice-models.ts`). Audio: `audio-node.ts` (WAV, PCM pipes, sox), `audio-browser.ts`
  (page) and `voice-worker.ts` (worker side), wired by `voice-host.ts`. Natively the same runtime is Tin code
  (`wasi-voice.ts`: mock and `openai-realtime:`, `TIN_MIC` / `TIN_SPEAKER` or sox, a server's voice socket).
- **Interop.** `interop.ts`: `import js "spec" { extern fn … }`; values cross as JSON-shaped
  data checked against Tin types. Natively (`wasi-interop.ts`) a client written in Tin answers import js and py through
  a `node` and a `python3` process, the same checks and messages. `mcp.ts`: `tin mcp` serves `tool fn`s over stdio, and `import mcp
  "cmd" { … }` calls an MCP server's tools (both protocol eras; `mcp-server.ts` is the server side's protocol). `py.ts`: `import py "module" { … }`, one python3 process,
  one JSON object per line.
- **Servers.** `server Api grants [net.listen, model] { get "/x/:id" (req) => ... }` (`server-check.ts`).
  Each route is a function `route:N` taking a `Request`; its parameter is request taint in `taint.ts`
  (no extern fn, no fetch URL without parse/encodeUri/approve). `serve.ts` runs a fresh instance per
  request and gives every agent `POST /agents/<Name>` (JSON or SSE) and a tool on `POST /mcp` under `tin serve`; a
  build or deployment only the agents in `agents: [...]` (`listedOnly` in `server-check.ts`).
- **Tooling.** `analysis.ts` is the editor core (diagnostics, hover, definition, references, rename,
  completion, outline); `lsp.ts` (`tin lsp`) and the playground both use it. `fmt.ts` is token-based
  and throws rather than change a program's tokens. `repl.ts` recompiles the whole session per entry and
  replays earlier entries from a tape. `pkg.ts` + `modules.ts`: `tin.toml`, `tin.lock`, `import "./x.tin"`
  and `import "pkg/file"`, joined into one source with `segments` for error positions. `doc.ts`: `tin doc`.

## Model providers written in Tin

`std/models/*.tin` holds providers written in Tin itself (`std/models/anthropic.tin`, shared pieces in
`std/models/common.tin`: `modelPost` with retries, `SseReader`). They use the standard library's
`http()`, `Bytes`, `Json`, `sha256`/`hmacSha256`. On `tin run` and in the browser, `src/tin-models.ts`
compiles them with `std/models/bridge.tin` once (cached in `dist/std-models-*.wasm` on Node) and calls
its `chat` tool per model call. After editing a `.tin` file there, run `node scripts/std.mjs`.

## File map: src/

| file | purpose |
|---|---|
| `src/lexer.ts` | source → tokens; `KEYWORDS`, operators, unit suffixes |
| `src/parser.ts` | tokens → AST (recursive descent); format specs |
| `src/ast.ts` | AST types |
| `src/checker.ts` | type check + lowering to IR, generics, value semantics, frees |
| `src/agent-opts.ts` | agent request options (`thinking:`, `effort:`, `stop:`, `toolChoice:`, `cache:`, `headers:`, `betas:`, `body:` …): checks, then one JSON string for the `agent_opts` host import; `docs/parity/anthropic.json` (`npm run parity:anthropic`) says which Anthropic API items are supported |
| `src/patterns.ts` | match exhaustiveness and redundancy (Maranget usefulness) |
| `src/caps.ts` | capability reachability, the approval proof, `tin caps` report |
| `src/certify.ts` | an independent check over the IR of the frees the checker placed: no local freed twice or read after its free or drop, no borrow read after what it was read out of is dropped ; `balance`: a local given a new holder gives it up, stores or returns it on every path (`tests/certify.test.ts` lists the leaks it knows; follows locals only: not aliases through calls, inout, closures or tasks) |
| `src/taint.ts` | model output may reach an `extern fn` only through `approve` |
| `src/grants.ts` | `grants [...]` on fns and agents: what a clause names, the compile-time check by category, the bits that follow the code at run time (`followBits`); the check itself is `__grant_check` in `src/prelude.ts` |
| `src/ir.ts` | typed IR, `Meta` (agents, tools, type descriptions) |
| `src/opt.ts` | performance-only IR passes |
| `src/codegen.ts` | IR → wasm binary, allocator |
| `src/compiler.ts` | the pipeline: `check`, `compile`, `CompileError` |
| `src/errors.ts` | `TinError`, spans, `Fix`, pretty printing, diagnostics |
| `src/prelude.ts` | the standard library, in Tin; `__host_*` intrinsics |
| `src/std-notes.ts` | one-line stdlib descriptions (ref page + hovers) |
| `src/host.ts` | host import signatures (`HOST`), shared by compiler and runtime |
| `src/runtime.ts` | host imports, agent loop, tasks, approval, typed replies |
| `src/tape.ts` | record/replay tapes, `TapeMismatch` |
| `src/action.ts` | code as action (`code: true`, `run_code`) |
| `src/models.ts` | `Chat`/`ModelResolver` interface, `mockChat` |
| `src/stand-in.ts` | the mock answering for `tin` models: docs build, snippet checks and the docs pages' mock choice (offline, labelled) |
| `src/model-names.ts` | `provider:model` parsing, `PROVIDERS` |
| `src/providers.ts` | `nodeModels()`: Anthropic SDK + env providers, for the CLI |
| `src/fetch-provider.ts` | `fetchChat`/`fetchModels` (Anthropic, now calling the Tin provider), `sse`, defaults |
| `src/tin-models.ts` | the bridge: `tinChat(provider, options)` runs a provider written in Tin (std/models) as a `Chat` |
| `src/model-error.ts` | `ModelError`, shared by every provider and the bridge |
| `src/std-sources.ts` | generated by `scripts/std.mjs` from `std/**/*.tin`; `npm test` fails when stale |
| `src/env-models.ts` | `PROVIDER_ENV`, `envProviders`, `envModels` (browser-safe) |
| `src/provider-info.ts` | the provider table behind the README and `/ref/providers` |
| `src/routing.ts` | fallback chains and classifier routes |
| `src/openai-provider.ts` | Chat Completions, any OpenAI-compatible base URL |
| `src/openai-responses.ts` | OpenAI Responses API, stateless |
| `src/gemini-provider.ts` | Gemini generateContent (SSE) |
| `src/mistral-provider.ts` | Mistral (OpenAI provider, mistral dialect) |
| `src/ollama-provider.ts` | Ollama native `/api/chat` NDJSON |
| `src/llamacpp-provider.ts` | llama.cpp `llama-server` |
| `src/llamaapi-provider.ts` | Llama API native event stream |
| `src/litellm-provider.ts` | LiteLLM proxy |
| `src/writer-provider.ts` | Writer (Palmyra) |
| `src/vercel-provider.ts` | Vercel AI Gateway; any AI SDK language model as a `Chat` |
| `src/bedrock-provider.ts` | Bedrock ConverseStream over fetch, cache points |
| `src/event-stream.ts` | binary event-stream framing with CRC checks |
| `src/aws-sign.ts` | SigV4 over WebCrypto |
| `src/aws-event-sign.ts` | per-event SigV4 for bidirectional streams |
| `src/bidi.ts` | speech-to-speech contract, `BidiSession`, PCM helpers |
| `src/bidi-mock.ts` | `model: "mock"` for voice agents |
| `src/openai-realtime.ts` | `openai-realtime:` over WebSocket |
| `src/gemini-live.ts` | `gemini-live:` (fixture-tested only) |
| `src/nova-sonic.ts` | `bedrock-sonic:` (Node only, SigV4 access keys) |
| `src/voice-models.ts` | voice provider by model string |
| `src/voice-host.ts` | voice agents, sessions, audio handles for the runtime |
| `src/audio-node.ts` | WAV/PCM/sox audio on Node |
| `src/audio-browser.ts` | mic/speaker AudioWorklets on a page |
| `src/voice-worker.ts` | mic()/speaker() inside a Web Worker |
| `src/interop.ts` | `import js` + `extern fn` |
| `src/mcp.ts` | MCP server (`tin mcp`, stdio) and client (`import mcp`, stdio and Streamable HTTP, both eras) |
| `src/mcp-server.ts` | the MCP protocol of the server side, browser-safe: modern (2026-07-28, server/discover, input_required) and legacy (initialize) eras, approval by elicitation (`askByElicitation`), progress, cancellation, listen, paging, resources/prompts/completion behind a provider; `mcpHttp` is `tin serve`'s POST /mcp |
| `src/py.ts` | `import py` bridge |
| `src/output-guard.ts` | what `build -o`, `--record`, `--speaker`, `doc -o` and a platform build's folder may write over |
| `src/bundle.ts`, `src/modules.ts` | multi-file programs, `segments`: the joining (browser-safe, also the playground's) and the CLI's disk side |
| `src/pkg.ts` | `tin.toml`, `tin.lock`, `tin add`, `tin install` |
| `src/analysis.ts` | editor core used by LSP and playground |
| `src/lsp.ts` | `tin lsp` |
| `src/fmt.ts` | `tin fmt` |
| `src/repl.ts` | `tin repl` |
| `src/doc.ts` | `tin doc` |
| `src/scaffold.ts` | `tin new` templates |
| `src/prelude-cache.ts` | the parsed standard library cached in `dist/js/`, so `tin run` starts faster |
| `src/deploy.ts` | deploy targets: the target matrix (`TARGETS`), the build manifest type, `checkTarget` (deploy target as a capability), secret names from model strings |
| `src/deploy-adapters.ts` | per-platform wrappers around the SERVE build (wrangler.toml, Vercel function, Dockerfile + Cloud Run, Azure Functions + Bicep, Lambda streaming + SAM); names secrets, never values |
| `src/deploy-build.ts` | `tin build --target <platform>`: a self-contained `dist/` with the runtime copied in as JS |
| `src/deploy-run.ts` | `tin deploy`: secrets from env or a hidden prompt → platform store on stdin; uploads with wrangler / vercel |
| `src/deploy-cli.ts` | the CLI glue for `tin build --target <platform>` and `tin deploy` |
| `src/server-check.ts` | `server` declarations: routes, `grants [...]` against what handlers reach |
| `src/serve-prelude.ts` | `Request`, `Response` and the server helpers (only in programs with a server; `encodeUri` / `escapeHtml` are in `src/prelude.ts`) |
| `src/serve.ts` | `createHandler`: a program as `fetch(Request) → Response`, agent endpoints, MCP over HTTP |
| `src/serve-node.ts` | node:http adapter; `tin serve` |
| `src/wasi.ts` | static linker: Tin module + a shim; `componentize` wraps a p2 link into a WASI 0.2 component |
| `src/wasm-read.ts` | reading a wasm module (browser-safe): the byte reader, the instruction walker, `parseModule`; used by the linker and by `src/serve-pool.ts` |
| `src/wasi-shim.wasm`, `src/wasi-shim-p2.wasm`, `src/tinhost-shim.wasm`, `src/tinhost-serve-shim.wasm`, `src/wasi-p2-template.wasm` | built from `wasi-shim/` (Rust: `wasi-shim/src/lib.rs` = Tin runtime, `wasi-shim/src/host_p1.rs` / `wasi-shim/src/host_p2.rs` / `wasi-shim/src/host_abi.rs` = OS backends, `wasi-shim/wit/` = WASI 0.2.6 WIT); committed |
| `src/native.ts` | `tin build --native` driver |
| `src/native/abi.c` | binds the module's `tinhost.*` imports to tinhost.c (bounds-checked), main(), trap messages, server main; `tin_ceiling`: main's grants (TIN_CEILING, from meta.ceiling) held by macOS as the program starts |
| `src/native/tinhost.c` | Host ABI v1 (`tinhost.*`, `src/native/tinhost.h`) natively: stdio, clocks, base64 and hex (NEON, SSSE3) for the prelude, a non-blocking HTTP/1.1 client (TLS by Mbed TLS, only in programs that fetch; connections kept alive between requests to the same place; a task waiting on a request pauses, `http_try`, so tasks wait together), `park` on poll(2), a server (a pool of worker processes, each keeping many connections in a kqueue or epoll and giving its idle ones back before a request waits; an acceptor process takes each connection as it arrives and hands it on, SCM_RIGHTS; ws upgrades go to one hub process, whose path the supervisor shares with the workers) |
| `src/net-errors.ts` | the fetch() error texts every host prints (tinhost.c writes the same) |
| `src/otel.ts` | OpenTelemetry with no dependencies, browser-safe: spans, samplers, W3C traceparent, batching, OTLP/HTTP and console exporters, `telemetryFromEnv` (`OTEL_*`; unset = off, no cost) |
| `src/wasi-otel.ts` | telemetry without JS: the tracer and exporter written in Tin, compiled in by `compileNoJs` when a program has agents or uses span() |
| `src/otel-wire.ts` | OTLP wire helpers with no imports (protobuf writer `Pb`, JSON attribute mapping, `k=v` lists) shared by otel.ts and otel-metrics.ts |
| `src/otel-metrics.ts` | GenAI metrics (`GENAI` instruments and buckets), exported over OTLP/HTTP |
| `src/otel-genai.ts` | GenAI semantic-convention helpers for the agent loop: provider names, usage attributes, opt-in content |
| `src/cli.ts` | the `tin` command line (`USAGE` is the help text) |
| `src/cloud-names.ts` | tin.ad names: random `<adj>-<noun>-<4>`, custom-name rules, reserved + phishing lists |
| `src/cloud-cli.ts` | tin.ad commands: `tin deploy` (no --target), `ls`, `logs`, `undeploy` (asks first; `rm` is its older name), `secrets`, `login`/`logout`/`whoami`; keys in ~/.tin/cloud.json, session in ~/.tin/session.json (the platform itself is `cloud/`: platform.ts, auth.ts = GitHub sign-in, worker.ts) |
| `src/eip8004.ts` | EIP-8004 agent registration + `/.well-known/agent-registration.json` files, and their validator |
| `src/robot-world.ts`, `src/robot-host.ts` | robot backends: the `World` contract and the `robot_*` host imports (`RuntimeOptions.robots`) |
| `src/robot-mujoco.ts`, `src/robot-mujoco-node.ts`, `src/robot-browser.ts` | the MuJoCo world (`@mujoco/mujoco` wasm, optional, deterministic); Node and browser loaders |
| `src/native/robot.c` | the MuJoCo world in C for `--native` (`sh scripts/install-native.sh mujoco`) |
| `src/robot-py.ts` | `world: py`: strands_robots through one python3 JSON-lines process (`tests/robot-compare.test.ts`) |
| `src/mesh-device.ts` | a robot of the program served as a strands-robots device (`mesh: "tenant/id"`): the record, the e-stop latch, the program's queue of rpcs, selectors; used by `memMesh` and the Zenoh host (`tests/robot-serve.test.ts`, the second test of `tests/robot-mesh-strands.test.ts`) |
| `src/robot-render.ts` | software renderer for camera frames (no GL, deterministic) |
| `src/robot-assets.ts`, `src/robot-assets-load.ts` | GENERATED (`scripts/robot-assets.mjs`) Menagerie file list with a SHA-256 each; fetched on first use, refused on mismatch |

Elsewhere: `bin/tin` → `bin/load.mjs` (strips types once into `dist/js/`; `TIN_JS_CACHE=0` imports the `.ts` directly).
`editors/vscode/` (extension, `syntaxes/tin.tmLanguage.json`). `docs/` (Astro site; `docs/HOST-API.md` documents
`RuntimeOptions` and hosts). `examples/`, `bench/`, `scripts/`, `wasi-shim/`.

`cloud/` is the tin.ad platform, a Cloudflare Worker. `cloud/platform.ts` holds the logic behind injected storage and
loader (`tests/cloud-platform.test.ts`); `cloud/worker.ts` wires it to D1, KV and one isolate per deployment. Tenants
upload only wasm and a manifest. `cloud/build.mjs` writes the tenant runtime and runs before every deploy. Deploying
(`cloud/deploy.sh`, `cloud/publish-cli.mjs`, served installer `cloud/install.sh`) is for maintainers. Never put routes
in `cloud/wrangler.toml`: a deploy would drop the attached custom domains.

`compiler/` is the self-hosted compiler, Tin written in Tin. Each stage is a port that must match the TypeScript one:

| Tin | ports | checked by |
|---|---|---|
| `compiler/lexer.tin`, `compiler/parser.tin`, `compiler/ast.tin`, `compiler/astjson.tin` | `src/lexer.ts`, `src/parser.ts`, `src/ast.ts` | same tokens, AST and errors: `tests/selfhost-lexer.test.ts`, `tests/selfhost-parser.test.ts` |
| `compiler/ir.tin`, `compiler/check.tin` | `src/checker.ts`, `src/patterns.ts` | same IR: `tests/selfhost-checker.test.ts` |
| `compiler/codegen.tin`, `compiler/build-main.tin` | `src/codegen.ts`, `src/opt.ts` | same bytes, and it compiles itself: `tests/selfhost-codegen.test.ts` |

Also `compiler/regex.tin` (JavaScript regex semantics, for error fixes), `compiler/text.tin`, `compiler/unicode.tin`
(`scripts/selfhost-unicode.mjs`), the stdin drivers `compiler/*-main.tin`, and `compiler/host.tin` (GENERATED from
`src/host.ts` by `node scripts/gen-host-table.ts`). A change to the lexer, parser, checker or codegen needs the same
change in `compiler/`; the tests print the first line that differs. After adding tests, `node scripts/selfhost-collect.mjs`
refreshes the embedded corpus. Debugging: `node scripts/selfhost-diff.ts f.tin`, `node scripts/selfhost-wasm.ts f.tin`,
`node scripts/selfhost-own.ts compiler/x-main.tin`.

## File map: the rest

Every tracked file under `src/`, `compiler/`, `std/`, `cloud/` and `site/` is named in this guide or matched by a
pattern here (`tests/agents-md.test.ts` checks it).

| file | purpose |
|---|---|
| `src/resumable.ts` | resumable lowering: tasks (spawn/await/sleep) without JavaScript or stack switching (WASI, native) |
| `src/regex-check.ts` | a literal pattern given to std/regex `compile` is checked at compile time |
| `src/wasi-agents.ts` | `compileNoJs`: the agent loop as Tin source for WASI/native; `agentsSource`, `codecs`, `mockModelCount` |
| `src/wasi-serve.ts` | `compileWasiServer`: a `server` without JavaScript (router, response encoding) |
| `src/wasi-endpoints.ts` | a server's agent endpoints and `/mcp` (its agents and its own tool fns) as Tin source for WASI/native, and how its guarded calls are decided there (`APPROVE_FNS`: TIN_APPROVE, then the agent's WebSocket natively, else no with tin serve's reason) |
| `src/wasi-mcp.ts` | `import mcp` in native builds: the MCP client written in Tin (`MCP_CLIENT_*`, by transport) and the `__tin_extern_<name>` functions the checker calls in place of the extern (`compiler/nojs.tin` njMcpExterns writes the same text) |
| `src/wasi-interop.ts` | `import py` and `import js` in native builds: the client written in Tin (`INTEROP_CLIENT`), the Python bridge tin run shares (`PY_BRIDGE`) and node's (`JS_BRIDGE`), and the `__tin_extern_<name>` functions and the check before main (`compiler/nojs.tin` njInteropExterns writes the same text; `src/native/tinhost.c` keeps a server worker's bridges) |
| `src/wasi-voice.ts` | voice agents in native builds: the talking-agent runtime written in Tin (sessions, the mock voice model, `openai-realtime:` over wss, audio values, `talk()` with WAV files / stdin PCM / sox, a native server's voice socket); one `__tin_host_<name>` per voice_* / audio_* import, which the linker answers with the module's own function (`OWN_HOST` in `src/wasi.ts`); `compiler/nojs.tin` voiceSource writes the same text |
| `src/nojs-info.ts` | the one list of what needs a JavaScript host (`NO_JS_GAPS`), read by the docs |
| `src/anthropic-models.ts` | GENERATED model list (`npm run models:anthropic`) |
| `src/server-tools.ts` | Anthropic server tools, the MCP connector and the code container as AGENT options (not `server` blocks) |
| `src/approve-policy.ts` | `TIN_APPROVE` and the no-terminal message (tin run, test, repl, mcp); `inTurn`: one question at a time (the runtime's approvals, the CLI's terminal) |
| `src/serve-approve.ts` | guarded calls on a server: `TIN_APPROVE` from the server's environment, then the agent's WebSocket (`socketQuestions`: `approve` asked, answered on the same socket), else no with the reason; the `mcp` channel seam; the start note |
| `src/dotenv.ts` | `.env` files for run / test / serve, and which keys a project's file may set (never approval) |
| `src/local-secrets.ts` | `tin secrets --local` (keychain); `withLocalSecrets` behind `providerEnv()` |
| `src/snapshots.ts` | `assertSnapshot` files (`__snapshots__/<file>.snap`) |
| `src/fs-host.ts`, `src/fs-node.ts` | std file functions: the contract, and Node's real file system; `ceilingProfile`: on macOS a program a granted main starts runs under sandbox-exec |
| `src/sqlite-host.ts`, `src/sqlite-node.ts` | std/sqlite: the contract, and `node:sqlite` |
| `src/jpeg.ts` | baseline JPEG encoder for robot camera frames |
| `src/local-model.ts`, `src/local-model-node.ts` | `model: "tin"` / `tin:<size>` on this machine; `tin model` |
| `src/pkg-hygiene.ts` | `tin remove`, `why`, `outdated`, `update` with a capability diff |
| `src/mesh-*.ts` | std/mesh: transports (mesh-host, mesh-zenoh), identities and the CA (mesh-identity, mesh-pki), `tin mesh` (mesh-cli) |
| `src/robot-prelude.ts` | the robot standard library, added only to programs that declare a `robot` |
| `src/robots.ts`, `src/robot-scenes.ts` | GENERATED robot registry (MuJoCo Menagerie) and agi.diy scenes |
| `src/robot-policy.ts`, `src/robot-agidiy.ts` | learned policies: onnx / hub / remote, and agi.diy |
| `src/robot-feetech*.ts` | a real SO-101 servo bus: protocol, driver, tty, worker thread, emulator |
| `src/native/tinhost.h`, `src/native/sqlite.c`, `src/native/tinsql.c` | Host ABI v1 header and SQLite for `--native` |
| `src/native/wasm-rt-mem.c` | wasm2c's memories for `--native` (wraps its wasm-rt-mem-impl.c): a server worker zeroes a request's memory up to Tin's heap top and hands it to the next request's instance, instead of mapping a new one |
| `src/wasi-shim*.wasm`, `src/wasi-p2-*-template.wasm` | committed cargo builds of `wasi-shim/` and the p2 component templates (`npm run build:wasi-shim`) |
| `src/webllm-local.ts` | `model: "tin:0.8b"` in a browser tab (WebGPU, WebLLM) |
| `src/ws-handlers.ts`, `src/ws-hub.ts` | `ws "/p" { open / message / close }` routes: the Tin they compile to, and the connection/topic hub |
| `src/native/hub.c`, `src/native/tcp.c`, `src/native/wsc.c`, `src/native/digest.c` | native WebSocket hub, std TCP sockets, the wsConnect client (ws://, and wss:// over Mbed TLS) and the `digest` import (SHA-1, SHA-2 and their HMACs on the CPU's SHA instructions where it has them, Keccak-256) for `--native`; tinhost.c includes them |
| `src/native/mesh_bluetooth.c`, `src/native/mesh_radio.h`, `src/native/mesh_radio.swift`, `src/native/mesh_radio_bluez.c` | Bluetooth Messaging in std/mesh, over its pinned C core and CoreBluetooth (macOS) or BlueZ (Linux, needs libsystemd-dev) (`sh scripts/install-native.sh bluetooth`, `docs/design/mesh-bluetooth.md`) |
| `src/native/mesh.c`, `src/native/mesh_strands.c`, `src/native/mesh_json.c`, `src/native/mesh_json.h`, `src/native/mesh_gate.c`, `src/native/mesh_gate.h`, `src/native/mesh_identity.c`, `src/native/mesh_identity.h`, `src/native/mesh_nd.c`, `src/native/mesh_nd.h`, `src/native/mesh_ipc.c` | std/mesh for `--native` over zenoh-c and Mbed TLS (`sh scripts/install-native.sh zenoh` and `tls`; `wasi-shim/src/mesh.rs` calls it): the wire of `src/mesh-zenoh.ts`, the admission of `ServeGate`, the identities of `src/mesh-identity.ts` and `decodeNd` (change both sides; tests hold them to each other); in a server, one mesh process its requests reach over a unix socket (`mesh_ipc.c`, `tests/mesh-native-server.test.ts`) |
| `src/cosmos-provider.ts`, `src/robot-cosmos.ts` | NVIDIA Cosmos 3: `cosmos:<model>` (Reasoner) and `cosmos("edge-policy…")` robot policies |
| `src/robot-chains.ts` | GENERATED kinematic chains of the Menagerie robots (`scripts/robot-chains.ts`) |
| `src/serve-pool.ts` | pooled wasm memories for servers that make a fresh instance per request |
| `src/wasi-imports.ts` | which host imports each WASI/native shim answers (`ANSWERED_BY`, `NOT_ON_WASI`), as pure data |
| `src/toml.ts` | the TOML subset `tin.toml` / `tin.lock` use |
| `src/pkg-*.ts` | the tin.ad package registry, CLI and shared sides: manifest, archive, semver + API diff, analyze (caps, targets), registry client, publish/yank/search/info |
| `std/*.tin` | the std modules written in Tin (`import "std/<name>"`): anthropic, csv, eth (Keccak-256, addresses, EIP-712), mesh, nn (ONNX), password, regex, secp256k1, sqlite, time, toml, url, x402 (payments) |
| `std/x402/*.tin` | `import "std/x402/facilitator"`: an x402 facilitator for tests (a ledger of test USDC); `examples/x402/facilitator.tin` serves it |

`compiler/pkg.tin` is the native package commands (add, install, remove, why, outdated, update, search, info,
publish, yank; a port of `src/pkg*.ts` and `src/toml.ts`), with `compiler/pkganalyze.tin` (capabilities, public API,
targets), `compiler/semver.tin` and `compiler/ed25519.tin` (registry signatures). Change them together:
`tests/tinc-pkg.test.ts` runs both tins side by side against a registry on 127.0.0.1.

`compiler/` beyond the front and back halves above: `compiler/tinc.tin` is the `tinc` command (tested by
`tests/tinc.test.ts`, compared with tin by `scripts/tinc-parity.mjs` / `npm run parity:tinc`); hand-written ports
`compiler/agentopts.tin`, `compiler/resumable.tin`, `compiler/wasi.tin`, `compiler/nojs.tin`, `compiler/serve.tin`,
`compiler/native.tin`, `compiler/fmt.tin`, `compiler/caps.tin`, `compiler/dotenv.tin`, `compiler/fix.tin` (`tinc fix`), `compiler/doc.tin` (`tinc doc`), `compiler/sig.tin` (declaration signatures), `compiler/mcp.tin` (`tinc mcp`: a native MCP server over stdio), `compiler/meshcli.tin` (`tinc mesh ca | cert | whoami`, with openssl), `compiler/repl.tin` (`tinc repl`: only entries that stay inside the program; the rest are refused), `compiler/lsp.tin` (`tinc lsp`), `compiler/analysis.tin` (port of `src/analysis.ts`: `tinc lsp` and `tinc analyze request.json`; change both together), `compiler/stdnotes.tin` (GENERATED by `scripts/gen-std-notes.ts`), `compiler/taperun.tin` (`tinc run --record/--replay/--trace/--yes`:
the tape of `src/tape.ts` in the executable; `tests/tinc-run.test.ts` compares both hosts on a PATH without node),
`compiler/testrun.tin` (`tinc test`, as `tin test`; `tests/tinc-test.test.ts`),
`compiler/serverun.tin` (`tinc serve`, as `tin serve`; `tests/tinc-serve.test.ts`),
`compiler/watch.tin` (`--watch` for run, test and check; `tests/tinc-watch.test.ts`),
`compiler/outguard.tin` (what build, --record and doc may write over, as `src/output-guard.ts`; `tests/build-output.test.ts`),
`compiler/model.tin` (`tinc model` and the Tin model under run and test: start it, or the offline mock; `tests/tinc-model.test.ts`),
`compiler/cloud.tin` (tin.ad: deploy, ls, logs, undeploy, rm, secrets, login, logout, whoami as `src/cloud-cli.ts`;
`tests/tinc-cloud.test.ts` runs both against `cloud/platform.ts` on 127.0.0.1, so a change to `src/cloud-cli.ts`, the cloud
rules of `src/deploy.ts` or the provider table is made there too); GENERATED by
`scripts/gen-std-source.ts` (never edit; `tests/tinc.test.ts` fails when stale): `compiler/std.tin`, `compiler/shims.tin`,
`compiler/nojs-data.tin`, `compiler/native-src.tin`, `compiler/models.tin`, `compiler/robot-assets.tin`,
`compiler/stdregex.tin`, `compiler/scaffold.tin`. `compiler/build-main.tin` is the stdin test driver (tinc's own fixpoint test is in
`tests/tinc.test.ts`); `compiler/check.tin` also ports taint, server-check, the approve part of caps, agents, tasks and
learned policies.

`cloud/` (tin.ad): `cloud/worker.ts` (the Worker; logic in `cloud/platform.ts`), `cloud/auth.ts` (GitHub sign-in),
`cloud/console.ts` (api.tin.ad/console + its JSON), `cloud/obs.ts`, `cloud/spans.ts`, `cloud/robots.ts`, `cloud/ops.ts`
(observability, spans, robot runs, operator view), `cloud/d1util.ts`, `cloud/prices.ts` (cost estimates),
`cloud/landing.ts` (the apex page), `cloud/design.ts` (GENERATED by `cloud/design.mjs` from `docs/public/m.css`: the look of /pkg, the sign-in pages and the apex page), `cloud/runtime-modules.ts` + `cloud/build.mjs` (the tenant runtime bundle),
`cloud/schema.sql` + `cloud/migrations/*.sql`, `cloud/release-manifest.mjs` (CLI manifest rule), the package registry `cloud/pkg.ts`, `cloud/pkg-d1.ts`, `cloud/pkg-pages.ts`, `cloud/pkg-e2e.sh`, `cloud/pkg-fixture.ts` (a small registry for the console check and tests), operator and live checks
`cloud/pool.mjs`, `cloud/smoke.mjs`, `cloud/login-smoke.sh`, `cloud/three-minute.sh`, `cloud/console-check.mjs`,
`cloud/.gitignore`.

`web/` is the compiler for JavaScript hosts, plain JavaScript: `web/tinc.js` runs `build/tinc.wasm` (the compiler
written in Tin) over an in-memory file system in a browser or Node, in one warm instance (`compiler/web.tin`: the
standard library parsed once); `web/node.js` loads it for build scripts.

The look of every tin.ad surface is one design language, `docs/DESIGN-LANGUAGE.md` ("Wind-up"): tokens, faces and chrome
live in `docs/public/m.css`; read it before changing a colour, a face or a component.

`site/` (tin.ad itself, `npm run site:build`): `site/build.mjs`, `site/site.css`, `site/brand.mjs` (the mark, the lock-up
and the icons, shared with the docs, /pkg and the README art; the logo files in `assets/logo/` are drawn from it),
`site/canny.mjs` (Canny, the mascot: inline SVG pictures in ten poses; both held by `tests/brand.test.ts`),
`site/copy.js` (copy commands, prompts and examples), `site/chrome.mjs` (the one header +
footer of tin.ad, /docs, /pkg and /console, the theme switch last in the footer; its CSS is the "chrome" block of `docs/public/m.css`),
`site/theme.mjs` (dark by default, light by choice: the one theme script every surface serves from its own origin, and
`themed()`, how the browser checks choose a theme), `site/og.mjs` (share
images `site/public/og/*.png`), `site/check.mjs` (axe + overflow + redirects + Lighthouse), `site/snippets/*.tin` (every
program the landing page shows) with `site/snippets/*.out` (what it prints, shown under it and checked by the test), `site/public/favicon.svg` (and its copy `docs/public/favicon.svg`), `site/public/favicon.ico` and `site/public/apple-touch-icon.png` (written by og.mjs), `site/public/console-*.png` (the home page's console picture, written by `site/console-shot.mjs`), `site/.gitignore`. The live demo the landing frames is
`docs/src/pages/live.astro` (/docs/live/: an editable agent, `site/snippets/live.tin` to start with, compiled in the
tab and answered by tin:0.8b or tin:2b on WebGPU, or by the mock, labelled; a guarded tool always asks);
The home page's mesh section is
`site/mesh.mjs` (a four-step story in plain words with the Tin under it, drawn at build), `site/mesh.js` (the scene's script: which step
shows), `site/mesh-run.mjs` (runs `site/snippets/mesh-*.tin` on the real mesh code and writes `site/data/mesh-scene.json`,
what the scene says) and `site/mesh-check.mjs` (the scene in a browser). Its "hear, watch, talk and draw" section is
`site/media.mjs` (the four programs `site/snippets/hear.tin`, `watch.tin`, `talk.tin` and `draw.tin`, each beside a replay
of its live native run, drawn at build), `site/media.js` (the replay's script) and `site/media-run.mjs` (`OPENAI_API_KEY=…
node site/media-run.mjs`: builds them with --native, runs them live with every model request timed through a stand-in for
OpenAI's API, and writes `site/data/media-scene.json`, the recorded answers `site/data/media/*.json` that `tests/site.test.ts`
replays offline, and `site/public/media/*`, the sound, clip, frames and picture the page plays and shows); its inputs are
`site/media/arm-clip.tin` (the simulated arm filmed by its world's camera), `site/media/mp4.swift` (those frames as an MP4,
macOS) and `site/media/open-saturday.wav` (the spoken question). `site/demo-check.mjs` drives the demo in a browser with a scripted engine and downloads nothing; `site/live-check.mjs` runs three
messages on the real model in Chrome and writes `site/data/live-demo.json`, whose download size the page states.

## Commands

```sh
sh bootstrap.sh             # build/tin from a C compiler alone (no Node): bootstrap/w2c.c translates bootstrap/seed.wasm.gz, then a fixpoint check
sh tests/golden.sh          # tests/golden/cases.tsv against build/tin (full suite needs node, python3, Mbed TLS and zenoh-c)
sh bootstrap.sh seed        # rewrite the seed from these sources: when compiler/ starts using what the old seed cannot compile, and at releases
npm ci                      # optional dependencies only; nothing to build
./bin/tin --help            # every command; tin run|repl|test|new|add|install|check|fix|fmt|tools|caps|mcp|lsp|doc|build|version
npm test                    # node --test "tests/**/*.test.ts"; offline, a few minutes, must stay green
TIN_UPDATE=1 npm test       # rewrite tests/expected/*.out from the examples (check the diff!)
TIN_POISON=1 npm test       # poison freed memory in the whole suite
npm run fuzz                # node scripts/fuzz.ts [count] [seed]; --run also executes what compiles
npm run site:build          # the tin.ad pages
npm run docs:build          # installs docs deps, then: check-syntax → astro build → check-links → check-ui → check-learn-play
npm run docs                # dev server
node scripts/readme.mjs     # regenerate the <!-- gen:* --> blocks of README.md (--check: exit 1 if stale)
npm run bench               # all bench programs × Tin/Python/JS/Rust, 7 runs; writes bench/results/latest.json
node bench/run.mjs --n=3 --only=fib,sieve
npm run bench:report        # rebuild bench/README.md tables from a results file
npm run bench:browser       # the landing page's in-browser race
npm run build:wasi-shim     # needs cargo (rust 1.100, target wasm32-unknown-unknown) + wasm-tools 1.263.0; rebuilds the shims and the p2 templates
sh scripts/install-native.sh  # wabt 1.0.42 + Mbed TLS 3.6.7 into ~/.tin, checksum-pinned (for --native)
```

Opt-in, need keys, never part of `npm test`, cost tokens. They have no `--help`: with a key in the
environment they start calling models at once.

```sh
npm run test:live                   # tests/live/*.tin against every provider with a key set; skips cleanly
npm run test:live -- --target openai 01 02
TIN_LIVE_SAVE_TAPES=<dir> npm run test:live -- 02   # also save tapes (how tests/tapes/live-02-tools.json was made)
npm run test:live:examples -- --model <provider:model>   # every agent example + learn agent chapters, live
npm run smoke:providers [-- openai gemini]           # one tiny agent per configured provider
npm run smoke:bedrock                                # ≤ 20 calls, cheap models
npm --prefix docs run check:live-browser             # playground vs a real model; TIN_LIVE_BROWSER_KEY=…
npm --prefix docs run check:lighthouse               # needs network; fails under 90
```

Docs build knobs: `SKIP_UI=1` skips the Playwright checks, `SKIP_RUST=1` skips Rust in check-syntax
(only when rustc is missing). The browser checks need `cd docs && npx playwright install chromium`.
`tests/wasi.test.ts` and `tests/wasi-p2.test.ts` use `wasmtime` and `tests/native.test.ts` uses `wasm2c` (wabt ≥ 1.0.34) + `cc`;
`tests/native-http.test.ts` also needs Mbed TLS (`sh scripts/install-native.sh tls`) and `openssl` for a test cert.
`tests/mesh-native*.test.ts` need zenoh-c and Mbed TLS (`sh scripts/install-native.sh zenoh`, `tls`), `openssl`, and for
tin run on the other side `@diskette/dialtone` in `~/.tin/mesh`; keep their sessions on 127.0.0.1 with scouting off
(real peers and robots may be on this machine). CI
installs them (`.github/workflows/ci.yml`).

The docs live at https://tin.ad/docs/ and the tin.ad page comes from `site/` (plain HTML in `site/pages/*.html`,
one design system with `docs/public/m.css`, `tests/site.test.ts`; three small scripts, the theme, the media replays and the mesh scene; its programs, errors and output
are compiled and run from `site/snippets/` while building; `OPEN_SOURCE` (site/chrome.mjs) stays false until the repository is public).
Maintainers publish them with `npm run docs:deploy`, then `npm run site:deploy` (docs first: the page frames
/docs/live/); both refuse anything but a clean origin/main. GitHub Pages (`pages.yml`) only redirects the old docs address.

## How to add things

### A language feature
1. `src/lexer.ts`: new keyword in `KEYWORDS` or operator in `OPS` (only if needed; `voice` is a
   contextual word in `parser.ts`, not a keyword).
2. `src/ast.ts` node → `src/parser.ts`. A parse error is a `TinError` with a span, notes and, where a
   one-edit repair exists, a `fix` (models apply fixes; every new error should have one).
3. `src/checker.ts`: typing and lowering to IR. Respect ownership: anything stored is copied/owned,
   owned locals are dropped. New IR node in `src/ir.ts`, emitted in `src/codegen.ts`, walked by
   `children()` in `src/caps.ts`, by `src/taint.ts` and by `forChildren` in `src/resumable.ts` (by hand).
4. Editors: names the cursor can land on go through the scope walk in `src/analysis.ts`. Highlighting has one source,
   `editors/grammar/tin.grammar.mjs` (keywords, units, contextual words); new syntax also goes in
   `editors/tree-sitter-tin/grammar.js` (+ its corpus): run `npx tree-sitter generate` there FIRST, then `npm run grammar`
   (it reads `node-types.json` and regenerates the TextMate grammar; never hand-edit `tin.tmLanguage.json`). Check
   `tin fmt` keeps it (`tests/fmt.test.ts`).
5. Tests: a focused `tests/<feature>.test.ts` using `lines()`/`runTin()`/`main()` from `tests/helpers.ts`,
   including the rejected forms and their messages. For ownership-heavy features add a program to
   `tests/poison/`.
6. A runnable `examples/NN-name.tin`, then `TIN_UPDATE=1 npm test` to write `tests/expected/NN-name.out`.
7. Docs: a section in `docs/src/pages/ref/language.astro` with `<Tin>` snippets (compiled at build). Docs show what
   Tin does, in code: no lists of what it lacks, no status pages. The docs are short: add a line, not a page. A Learn
   chapter only if a newcomer meets it in the first hour; a line in `DESIGN.md` if it is a decision.

### A stdlib function
- Pure: write it in Tin in `src/prelude.ts` (methods on a type are `fn string.trim(s: string): string`), add a line to `src/std-notes.ts`. `/ref/stdlib` is generated from the prelude by
  `docs/src/lib/stdlib.ts`, so signatures cannot drift.
- Feature claims are internal test data, not pages: `docs/src/data/truth.json` (`tests/truth.test.ts` checks each cites
  files that exist) and `docs/src/data/providers.json` (which providers answered live; the landing counts come from it).
  A removed docs page keeps its URL through `docs/src/lib/moved.ts` (a meta-refresh page per old path).
- Needs the host: add `name` to `HOST` in `src/host.ts`, call it as `__host_name(…)` from the prelude
  (only the prelude may), implement it in the imports object in `src/runtime.ts`, and if it has an effect
  map it in `CAPABILITY` in `src/caps.ts` (unlisted imports are pure). For WASI add `tin_name` to
  `wasi-shim/src/lib.rs` and `npm run build:wasi-shim`; otherwise `unsupportedOnWasi` in `src/wasi.ts`
  reports it at build time. If WASI p1 cannot do it (network, listening), it goes through the Host ABI
  (`tinhost.*`, `src/native/tinhost.h`), answered natively in `src/native/tinhost.c`; list the host fn in `ANSWERED_BY.abi` in `src/wasi.ts`.
- Test it in a `tests/*.test.ts`, including edge cases that panic.

### A model provider
1. `src/<name>-provider.ts` exporting `<name>Chat(options): Chat`. Use `fetch` only, no SDK and no Node
   built-ins, so it runs in the browser too. OpenAI-shaped APIs wrap `openaiChat` (see
   `src/writer-provider.ts`, 20 lines). Map failures to `ModelError` with a message for the person
   running the program. File names: lowercase letters and dashes only (`bin/load.mjs` bundles by
   `[a-z-]+`; a digit silently breaks the bundle).
2. Add the prefix to `PROVIDERS` in `src/model-names.ts` and an entry to `PROVIDER_ENV` in
   `src/env-models.ts` (key variable, base-URL variable, `make`).
3. A row in `providerInfo` in `src/provider-info.ts` (tests check it against `PROVIDER_ENV`). Then
   `node scripts/readme.mjs`; `/ref/providers` regenerates at docs build.
4. `tests/<name>-provider.test.ts` with a scripted `fetch` (see `tests/openai-provider.test.ts`
   `sseBody`): requests, streaming split into awkward chunks, tool calls, errors, retries.
5. `smoke:providers` and `test:live` pick it up from `providerInfo` when its key is set.
- A voice provider instead implements `BidiModel` from `src/bidi.ts` and registers in
  `VOICE_PROVIDER_PREFIXES`/the switch in `src/voice-models.ts`; tests drive a fake WebSocket or event
  stream (`tests/openai-realtime.test.ts`).

### A CLI command
1. `src/cli.ts`: a branch `if (cmd === '…')` in `main(argv)`, a line in `USAGE`, and the name in the
   "did you mean" list (`const near = [...]`). Flags that take a value go in `valueFlags`.
2. Logic in its own `src/<name>.ts`, browser-safe if the docs or playground could use it.
3. `tests/cli.test.ts` (or a new test file) runs `bin/tin` as a subprocess.
4. `docs/src/pages/ref/cli.astro`.

### A learn chapter or snippet
- Files live in `examples/learn/NN-chapter/`. Conventions (header of `docs/src/lib/learn-run.ts`):
  `x.tin` + `x.out`; `x.fails.tin` + `x.err` (exact compiler message); `x.panics.tin`; `x.test.tin`;
  `task-N.tin` with `task-N.solution.tin`; `x.caps.tin`; `x.tools.tin`; `x.in` for stdin; a first line
  `// run: --replay tests/tapes/x.json` / `--trace` / `--yes` / `--reach fn`.
- Write expected files on purpose: `LEARN_UPDATE=1 node --test tests/learn.test.ts`, then read them.
- The page: `docs/src/pages/learn/<slug>.astro` with `<Learn file="NN-chapter/x" />`, and the chapter in
  `learnChapters` in `docs/src/lib/learn.ts` (order = reading order). Then `node scripts/readme.mjs`
  (the chapter list) and `npm run docs:build` (check-learn-play runs every snippet in the playground).

### A bench program
- `bench/programs/<name>/main.{tin,py,js,rs}` doing the same work and printing the same text (the
  harness refuses differing outputs). Add a row to the programs table in `bench/README.md`.
- `npm run bench` on a quiet machine, commit `bench/results/latest.json` (+ the dated file), then
  `node scripts/readme.mjs`. The site reads `latest.json` through `docs/src/lib/bench.ts`.

## Invariants the code enforces

- **Capabilities are compile-time.** `src/caps.ts` proves no path from `main` or an unguarded tool
  reaches a `guarded tool fn` except through an agent offering it or `approve f(…)`. A free tool or `on`
  handler may not reach an `extern fn`. Agent-written code (`action.ts`) may use only its tools plus
  output, clock and random. Never weaken these to make a test pass.
- **Grants.** What a granted fn or a granted agent's tools reach is within its grants by category (compile time,
  `src/grants.ts`); the paths, hosts, commands and names it lists are checked before every host call (`__grant_check`).
  Code under grants cannot call the host directly: only the prelude may. Never let a gated std function skip `__grant`.
- **Taint.** A value from `agent.ask`/`agent.try` (or computed from one) may reach an `extern fn` only
  through `approve` of a guarded tool. Values built from literals are clean (`src/taint.ts` header).
- **Approval at runtime.** Without an `approve` callback guarded tools are denied (`RuntimeOptions`);
  `--yes` approves all. The playground shows an in-page dialog. A server takes `TIN_APPROVE` from its own environment,
  asks the client of an agent's WebSocket, and denies the rest with the reason (`src/serve-approve.ts`; a native server the same way, `src/wasi-endpoints.ts`).
- **Value semantics, deterministic memory.** Assignment and passing copy (logically); no shared mutable
  aliasing; frees happen at known points; no GC. `tests/poison.test.ts` reruns every example with freed
  memory poisoned. Integer overflow and bounds are checked; perf work may not remove a check.
- `int` is 32-bit (measured decision, see `DESIGN.md`); `i64` exists. A typed agent reply cannot be a bare float, i64, Duration, Frequency
  or Angle: wrap it in a record.
- **Goldens are written on purpose.** A missing `tests/expected/*.out` or learn `.out` fails; only
  `TIN_UPDATE=1` / `LEARN_UPDATE=1` write them.
- **Docs cannot drift.** `<Tin>` snippets in ref pages compile (and `fails` ones must fail) at build;
  learn snippets are checked by `npm test` and again in the playground; landing syntax tabs run in all
  four languages (`docs/scripts/check-syntax.mjs` against `docs/syntax/<topic>/out.txt`); links are
  checked under the `/tin/` base.
- **README is generated.** Everything between `<!-- gen:NAME -->` markers comes from
  `scripts/readme.mjs`; `tests/agents-md.test.ts` runs `--check`. Edit the generator or its sources,
  never the block.
- **Tests are offline.** No live model or network in `npm test`: use `mock`, a scripted `Chat`, a
  scripted `fetch`, or a tape. Live suites are opt-in and skip without keys.
- **No test reaches a real mesh.** `npm test` and the example runners import `scripts/offline-mesh.mjs`,
  `tests/golden.sh` sets the same, and a Node `tin` started by a test does not scout (`src/mesh-zenoh.ts`). A native
  executable follows only `TIN_MESH_SCOUTING`: a new runner of mesh programs must set it.
- **No keys anywhere** in tapes, fixtures, logs or commits. `scripts/live.mjs` scrubs output; check a new
  tape with `grep` before committing it.
- **Browser limits.** Pausing (`sleep`, `spawn`/`await`, `fetch`, agent calls) needs JSPI: Chrome/Edge
  ≥ 137 or Node ≥ 24. Without it, non-pausing programs still run. `import js`, `import py`, `import mcp`,
  multi-file imports and `bedrock-sonic:` are Node only.
- `fmt` must keep the token stream identical and be idempotent; it throws otherwise.

## Testing

Philosophy: every behaviour has a test that would fail without it; examples, learn snippets and doc
snippets are tests too; a bug found live gets a minimal offline repro first. Test files are flat in
`tests/`, one topic each, `node:test` + `node:assert/strict`, names that read as a sentence.

Agent tests, cheapest first:
1. `model: "mock"` (`mockChat`): calls tools named in the prompt, fills arguments from numbers and
   quoted strings, answers `mock: …`. Enough for most language-level tests.
2. A scripted `Chat` passed as `models` (see `scripted()` in `tests/agents.test.ts`): exact turns,
   tool_use blocks, and the requests the loop sent, for asserting on the loop itself.
3. A scripted `fetch` into a provider (`tests/*-provider.test.ts`) to test wire formats.
4. A tape: `tin run file.tin --record tests/tapes/<name>.json` once against a real model, then replay
   with `tin run … --replay` or `runTin(src, { replay: tape })`. Examples that need a model go in the
   `LIVE` set in `tests/examples.test.ts` and are named `tests/tapes/<dir>-<file>.json`. A changed
   request no longer matches the tape (`TapeMismatch`): re-record, don't edit the JSON by hand.

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines } from './helpers.ts'

test('a tool result comes back to the caller', async () => {
  const out = await lines(`
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Calc {
  model: "mock"
  tools: [add]
}
fn main() { print(Calc("add 2 and 3")) }`)
  assert.deepEqual(out, ['mock: 5'])
})
```

Live cases live in `tests/live/NN-name.tin` with an optional `NN-name.check.mjs` (rows of
`[pass|'skip', name, why]`, plus `approve`/`externs`). Each prints `ok name` / `not ok name: why`.

## House style

- **Code.** TypeScript run by Node's type stripping: ESM, `.ts` extensions in imports, `import type`
  for types, no enums/namespaces/parameter properties (stripping can't erase them). No semicolons,
  single quotes, two spaces, long lines are fine. Every file starts with a comment block saying what it
  is and the decisions behind it; keep that header true when you change the file. Browser-safe files
  import nothing from Node and say so. Few dependencies: hand-write protocols over `fetch`.
- **Errors** are written for the person (or model) running the program: what happened, why, and the
  fix. Compile errors carry a span, notes and a `Fix` where possible.
- **Commits.** One focused change per commit. Subject: `area: what changed`, lowercase area (`providers`, `bedrock`,
  `voice`, `perf/sort`, `bench`, `std`, `docs`), with numbers when they matter.
- **Docs voice.** Plain, concrete, short sentences, no hype words. Runnable code and measured numbers
  do the convincing. Say what does not work.
- **Benchmark honesty.** Numbers on the site and in the README come only from `bench/results/*.json`
  (machine, versions, date, runs, median and spread). Keep losses visible, never drop a program because
  Tin loses, disclose anything that is not like-for-like (`sort()` on `int[]` is a radix sort; `sortBy`
  is the comparison row), and never weaken a check to win.

## Working alongside others

- Several people and agents may work at once. Use your own branch or worktree, and read `git log -5` first.
- Commit only files you changed, by explicit path. Never `git add -A` or `git add .`.
- Rebase on `main`, then run `npm test` (and `npm run docs:build` if you touched `docs/`, examples or anything a page
  shows). Never force-push or rewrite `main`.
- If someone else's change breaks a test, say so instead of rewriting their file.
- Do not deploy, publish packages, create tags or releases, or change repository settings.
- Prose most likely to go stale after a language change: `docs/src/pages/ref/language.astro` and
  `docs/src/pages/llms.txt.ts`.
- Open items anyone may take: `.github/GOOD-FIRST-ISSUES.md`; a per-agent fuel/memory budget for `run_code`;
  sub-agents callable from agent-written code; `tin run file.wasm`.
