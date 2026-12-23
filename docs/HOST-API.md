# Tin host API

A Tin program compiles to one `.wasm` module. The **host** is the JavaScript that runs it: the
`tin` CLI under Node, or a web page / Web Worker in a browser. Every host uses the same runtime,
`src/runtime.ts`. That means the agent loop, `spawn`/`await`, `within`, `stop`, tapes, typed
replies, guarded-tool approval and code-as-action behave the same in a browser as in the CLI.
A host only decides **where things come from**: output, input, approval and models.

```ts
import { compile, CompileError } from './src/compiler.ts'
import { instantiate, describeError, TinPanic, hasJSPI } from './src/runtime.ts'
import { fetchModels } from './src/fetch-provider.ts'

const { wasm } = compile(source, 'main.tin')          // throws CompileError (.message, .diagnostic)
const program = await instantiate(wasm, options)      // options: RuntimeOptions, below
await program.run()                                    // throws TinPanic, or a trap; describeError(e) gives text
program.stop()                                         // give the run up from outside (see below)
```

`stop()` ends every task: no further model call or tool runs, model requests in flight are aborted,
connections and processes the program opened are closed, and calls in progress reject. The instance
is not used again.

`hasJSPI` tells you whether the engine supports WebAssembly JS Promise Integration (Chrome 137+,
Node 24+). Without it, a program that never pauses still runs; one that pauses (`sleep`, `await`, an
agent call) stops there with a message saying the engine needs JSPI.

## RuntimeOptions

Every field is optional. Leaving one out gives the safe default.

| Field | Type | Default | What it is for |
|---|---|---|---|
| `write` | `(text) => void` | discarded (the CLI passes stdout) | Program output. No newline is added; `print` sends its own. |
| `input` | `(prompt) => Promise<string \| null>` | panics: `input() is not available here` | `input("…")` and `readLine()` in Tin. A page can show a text field. Answer `null` once input has ended: `input` then gives `""` and `readLine()` gives `None`. |
| `env` | `(name) => string \| undefined` | nothing set | `env("…")` in Tin, and `TIN_MODEL`. |
| `approve` | `(tool, input, { signal, via }) => Promise<boolean \| { ok, why?, via? }>` | **deny** | Asked before every `guarded tool fn` runs, and for `approve tool(args)`. For a guarded tool an agent calls, `input` is the decoded arguments the tool will run with, one key per parameter (an absent `Option` is `null`; fields the model added are not there); for `approve tool(args)` it is `{ call: "tool(args)" }`, the exact call as text. Only `true` (or `{ ok: true }`) allows; `{ ok: false, why }` denies and puts `why` in the tool result the model sees (`via` names who decided, on the `tin.approve` span event). One question is open at a time: parallel calls, tasks and instances that share the function wait until the promise before settles. A question whose task is stopped (`within`, `stop()`, a request given up) is never asked if it was still waiting; if it was open, `signal` is aborted, so close the dialog: the answer is not looked at and the next question may come. A server (`createHandler`) queues per request; without an `approve` of the host's it takes `TIN_APPROVE` from its environment, asks the client of an agent's WebSocket, and denies the rest with the reason (`src/serve-approve.ts`, /ref/server#approve). A page renders this as a dialog. The context's `via` is set when the call came from outside through `instance.callTool(name, input, { signal, via, progress })` or `askAgent(name, prompt, { … })`: under `tin mcp` and on `POST /mcp` it is the MCP call (`McpCall`, `src/mcp-server.ts`), and `askByElicitation(via, tool, input)` asks the person behind that client. |
| `models` | `ModelResolver` | only `"mock"` | Maps an agent's `model:` name to a provider. See below. |
| `mesh` | `MeshHost` | no mesh | Provides `std/mesh`. The optional `mesh.bluetooth` implements Bluetooth Messaging in an embedding. |
| `modelTimeoutMs` | `number` | `TIN_MODEL_TIMEOUT` seconds, else 10 minutes | How long one model request may take before it is aborted and the question fails. `0`: no limit. |
| `record` | `Tape` | off | Write every model response, `fetch`, `input` and `random` to this tape (`emptyTape()` from `src/tape.ts`). |
| `replay` | `Tape` | off | Take those from the tape instead. No model and no network are needed. |
| `compile` | the `compile` function | off | Needed only for agents with `code: true` (code as action). |
| `trace` | `(line) => void` | off | One line per agent-loop step, like `tin run --trace`. |
| `fuel`, `externs` | | | Used by the runtime itself for agent-written code. Hosts leave them out. |

`model: "mock"` always works and never touches the network, whatever `models` is.

## Mesh transports

See [MeshHost and BluetoothHost](../src/mesh-host.ts) for the contracts. A host with Bluetooth
adds the radio's peers to `peers()` after joining, with `fabric: "bluetooth"` and the full `btm:`
address. The runtime directs those addresses and `btm://` topics only to `mesh.bluetooth`.
The adapter receives the bare topic and gives out handles in the host's shared space for
`next`, `take` and `answer`. It must check the allow list before serving an agent request.
For a Bluetooth `tell`, validate the wire ID and check for duplicates before returning an
empty `turn` from `take`. This tells Tin that no answer is expected. Keep the caller's full
`btm:` address in `from`. A Bluetooth `ask` keeps its 16-digit turn ID.
An embedding can implement `MeshHost.replyPart(handle, turn, text)` on the same handle.
It appends a text fragment and returns whether a preview was queued. Mode 2 of
`mesh_answer` leaves the turn open. Mode 1 sends the full answer and mode 0 refuses it.
A missing hook returns false. Route by the served handle, never by the peer's name.
Zenoh sends numbered text chunks followed by `turn_end`. A Bluetooth host can implement
the [private progress protocol](https://github.com/cagataycali/bluetooth-messaging/blob/main/agents/PROTOCOL.md#optional-streaming-answers).
The Node CLI has no radio driver. For the [native macOS and Linux transport](design/mesh-bluetooth.md),
build with `TIN_MESH_BLUETOOTH=1`. Recorded mesh results can include private messages.

## Models

A provider is one function, `Chat = (ChatRequest, ChatContext?) => Promise<ChatResponse>` (`src/models.ts`).
`context.signal` is aborted when nobody waits for the reply any more (the asking task was stopped, the
instance was stopped, Ctrl-C, the model timeout): pass it to `fetch`. The agent loop goes on at once either way, except
while recording a tape, which keeps every reply.
A `ModelResolver` takes a model name and returns `{ chat, model }`, or `undefined` if it does not
know the name. In that case the agent call panics with `no model provider for '…'`.

| Provider | Where | How |
|---|---|---|
| `nodeModels(env)` (`src/providers.ts`) | Node / CLI | The official Anthropic SDK, with `ANTHROPIC_API_KEY`. |
| `fetchModels(options)` (`src/fetch-provider.ts`) | **any JS host**: browser, worker, Node, Deno | `fetch` only, streaming the Messages API. The CLI uses it when `TIN_PROVIDER=fetch`. |
| `responsesChat(options)` (`src/openai-responses.ts`) | **any JS host** | `fetch` only, streaming the OpenAI Responses API. `nodeModels` uses it for `openai-responses:<model>`. |
| `geminiChat(options)` (`src/gemini-provider.ts`) | **any JS host** | `fetch` only, streaming Gemini's `streamGenerateContent`. `nodeModels` uses it for `gemini:<model>`. |
| `mistralChat(options)` (`src/mistral-provider.ts`) | **any JS host** | The OpenAI provider with Mistral's endpoint and differences. `nodeModels` uses it for `mistral:<model>`. |
| `ollamaChat(options)` (`src/ollama-provider.ts`) | **any JS host** | `fetch` only, Ollama's native `/api/chat` (one JSON object per line). `nodeModels` uses it for `ollama:<model>`. |
| `llamacppChat(options)` (`src/llamacpp-provider.ts`) | **any JS host** | The OpenAI provider pointed at llama.cpp's `llama-server`, with hints for local failures. `nodeModels` uses it for `llamacpp:<model>`. |
| `llamaApiChat(options)` (`src/llamaapi-provider.ts`) | **any JS host** | `fetch` only, the Llama API's native event stream. `nodeModels` uses it for `llamaapi:<model>`. |
| `litellmChat(options)` (`src/litellm-provider.ts`) | **any JS host** | The OpenAI provider pointed at a LiteLLM proxy. `nodeModels` uses it for `litellm:<model>`. |
| `writerChat(options)` (`src/writer-provider.ts`) | **any JS host** | The OpenAI provider with Writer's endpoint. `nodeModels` uses it for `writer:<model>`. |
| `gatewayChat(options)` (`src/vercel-provider.ts`) | **any JS host** | The Vercel AI Gateway's OpenAI-compatible endpoint. `nodeModels` uses it for `vercel:<creator>/<model>`. |
| `languageModelChat(model)`, `languageModels(table)` (`src/vercel-provider.ts`) | **any JS host** | Wraps any AI SDK language model (an object with `doStream`, spec v2 or v3) as a provider, so every AI SDK provider package works. Tin does not depend on the AI SDK. |
| `mockChat` (`src/models.ts`) | everywhere | The offline stand-in behind `model: "mock"`. |

`fetchModels` options:

| Option | Default | |
|---|---|---|
| `apiKey` | required | The user's key. Sent only as `x-api-key` to `baseUrl`. |
| `baseUrl` | `https://api.anthropic.com` | A proxy, if you run one. |
| `defaultModel` | `claude-opus-5-5` | For agents with no `model:`. |
| `browser` | `true` | Sends `anthropic-dangerous-direct-browser-access: true`, which the API needs before it accepts a call from a web page. |
| `retries`, `retryDelay` | `2`, `500` ms | Retries 429, 5xx and network failures, doubling the delay. |
| `fetch` | `globalThis.fetch` | Tests pass a scripted one. |
| `cache` | `true` | Prompt caching: cache points on the system prompt, the last tool and the latest user turn, so each turn reads the conversation so far from the cache. Cached input tokens still count toward `tokens()` and `tokenBudget`. |
| `thinking` | off | `'adaptive'`, or a token budget (at least 1024) for extended thinking. Thinking blocks go back unchanged and never reach `on text`. A `max_tokens` at or under the budget (a small `tokenBudget`) is raised to leave room for the answer. |

Reply text streams into the agent's `on text(chunk)` handler as it arrives. Thinking blocks are
kept and sent back unchanged. Provider-prefixed names (`x.anthropic.claude-opus-5-5`) are mapped
to plain names. With no key, a call stops with `no model key: …` before anything is sent. A failed call (bad key, unknown model, offline, rate limited) is a panic that
names the agent, e.g. `Calc: model call failed: not authorised for claude-opus-5-5 (401) — check
your API key`.

### Output limits

Tin sets no output limit of its own: without a `tokenBudget` the model's default applies, and no
limit is sent. A `tokenBudget` sends what is left of it; a provider that answers that this is more
than the model writes is asked once more without it. An agent's `body:` sets a limit of its own.

- The Anthropic Messages API requires `max_tokens`. It carries the model's own maximum: from
  Tin's model table, else from `GET /v1/models/<id>`. For a model neither knows, the request goes
  without the field, and if the API refuses it the error says to set
  `body: { max_tokens: N }`. `bedrock-anthropic:` uses the table only.
- The Tin model server that `tin` starts gets `--max-tokens` with the build's context window
  (`mlx_lm.server` stops at 512 tokens otherwise). A server left running by an older `tin` keeps
  512: `tin` says so, and `tin model stop` ends it. A server at `TIN_LOCAL_URL` is sent no limit.

### Model names

A model name is `provider:model`. The provider is the text before the first colon when it is a
provider Tin knows; the rest is that provider's own id, colons included. A name with no known
prefix is a Claude name (`claude-opus-5-5`) or `mock`, as before.

| Name | Provider | CLI environment |
|---|---|---|
| `claude-…`, `anthropic:claude-…` | Anthropic Messages | `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` |
| `openai:<model>` | OpenAI Chat Completions, or any OpenAI-compatible server | `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_HEADERS` (a JSON object) |
| `openai-responses:<model>` | the OpenAI Responses API (`/responses`) | the same three |
| `mistral:<model>` | Mistral's chat completions | `MISTRAL_API_KEY`, `MISTRAL_BASE_URL` |
| `ollama:<model>` | a local Ollama (`ollama:llama3.2:3b`) | `OLLAMA_HOST` (default `localhost:11434`), `OLLAMA_API_KEY` for a hosted one |
| `llamacpp:<model>` | llama.cpp's `llama-server` (serves one model; the name may be anything) | `LLAMACPP_BASE_URL` (default `http://localhost:8080`), `LLAMACPP_API_KEY` if started with `--api-key` |
| `llamaapi:<model>` | Meta's Llama API (`api.llama.com`) | `LLAMA_API_KEY`, `LLAMA_API_BASE_URL` |
| `litellm:<model>` | a LiteLLM proxy; the name is the proxy's own (`litellm:anthropic/claude-opus-5-5`) | `LITELLM_BASE_URL` (default `http://localhost:4000`), `LITELLM_API_KEY` (its master or virtual key) |
| `writer:<model>` | Writer (`writer:palmyra-x5`) | `WRITER_API_KEY`, `WRITER_BASE_URL` |
| `vercel:<creator>/<model>` | the Vercel AI Gateway (`vercel:anthropic/claude-opus-5-5`) | `AI_GATEWAY_API_KEY`, or `VERCEL_OIDC_TOKEN` on Vercel; `AI_GATEWAY_BASE_URL` |
| `bedrock:<model id or inference profile>` | Amazon Bedrock ConverseStream (`bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0`); `bedrockChat({ apiKey, credentials, region, baseUrl, cache, thinking })` in `src/bedrock-provider.ts` | `AWS_BEARER_TOKEN_BEDROCK`, or `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (+ `AWS_SESSION_TOKEN`); `AWS_REGION`/`AWS_DEFAULT_REGION`; `BEDROCK_BASE_URL` |
| `gemini:<model>` | the Gemini API | `GEMINI_API_KEY` (or `GOOGLE_API_KEY`), `GEMINI_BASE_URL` |

`OPENAI_BASE_URL` is everything up to and including the version segment, e.g.
`http://localhost:8000/v1` for vLLM, `http://localhost:1234/v1` for LM Studio,
`https://api.groq.com/openai/v1`, `https://openrouter.ai/api/v1`, `https://api.together.xyz/v1`
or `https://api.deepseek.com/v1`. A URL that already ends in `/chat/completions` is used as given.
When the base URL is not OpenAI's, the key is optional (local servers need none) and an output
limit is sent as `max_tokens`; OpenAI itself gets `max_completion_tokens`. For an endpoint that
wants its key in another header, put it in `OPENAI_HEADERS='{"api-key":"…"}'`.

`openaiChat` options: `apiKey`, `baseUrl`, `headers`, `fetch`, `retries`, `retryDelay` (as above),
`maxTokensField` (`max_tokens` or `max_completion_tokens`), `streamUsage` (default `true`; turn it
off for a server that rejects `stream_options`), `params` (extra body fields such as
`temperature` or `reasoning_effort`) and `label` (the name used in error messages).

`responsesChat` takes the same options except `maxTokensField` and `streamUsage` (it always sends
`max_output_tokens`). It is stateless: each call sends the whole conversation with `store: false`,
so saving, restoring and tapes work as with every other provider. Reasoning items come back with
`encrypted_content` and are sent back unchanged on the next turn. `params.tools` can add built-in
tools (such as `web_search`) next to the agent's own.

`geminiChat` options: `apiKey` (sent as `x-goog-api-key`), `baseUrl` (default
`https://generativelanguage.googleapis.com/v1beta`), `headers`, `fetch`, `retries`, `retryDelay`, and
`generationConfig` (merged in: `temperature`, `thinkingConfig`, ...). Tool schemas go as
`parametersJsonSchema`, so Tin's JSON Schema is sent as it is. The model's parts, thoughts and
thought signatures included, are sent back unchanged on the next turn; thought text is never
streamed to `on text`. Thinking tokens count as output tokens. `MAX_TOKENS` is a cut-off reply;
`SAFETY`, `RECITATION`, `PROHIBITED_CONTENT` and a blocked prompt are refusals.

`mistralChat` takes `apiKey`, `baseUrl` (default `https://api.mistral.ai/v1`), `headers`, `fetch`,
`retries`, `retryDelay` and `params`. Mistral wants tool-call ids of 9 letters or digits, so ids
from another provider (after a fallback, say) are mapped to that shape, the same id always to the
same one; tool results carry the tool's name. A reasoning model's thinking chunks are left out of
the reply. `model_length` is a cut-off reply like `length`.

`ollamaChat` options: `host` (a URL, or Ollama's own `host:port` form; `0.0.0.0` means
localhost), `apiKey`, `headers`, `fetch`, `retries`, `retryDelay`, `options` (merged into Ollama's
`options`: `temperature`, `num_ctx`, ...), `think` and `keepAlive`. An output limit goes as
`num_predict`; without one Ollama writes until the model stops. A model that is not pulled says `pull it with \`ollama pull <model>\``; a server
that is not running says `is Ollama running? Start it with \`ollama serve\``. A browser page can call
a local Ollama only if Ollama allows the page's origin (`OLLAMA_ORIGINS`).

`llamacppChat` takes the OpenAI options. The base URL may leave out `/v1`. Tool calls need the server
started with `--jinja`; without it the error says so. A conversation longer than the server's
context says to start it with a larger `-c`, and a server that is not running says how to start it.
`params` reaches llama-server too, so `grammar`, `json_schema`, `top_k` or `slot_id` can be set.

`llamaApiChat` takes `apiKey`, `baseUrl` (default `https://api.llama.com/v1`), `headers`, `fetch`,
`retries`, `retryDelay` and `params`. Token counts come from the stream's `metrics` event.
`litellmChat` takes the OpenAI options; a proxy that is not running says how to start one.

With the AI SDK, a host names its own models:

```ts
import { openai } from '@ai-sdk/openai'
import { languageModels } from './src/vercel-provider.ts'
const program = await instantiate(wasm, { models: languageModels({ fast: openai('gpt-5.1-mini') }) })   // model: "fast"
```

`languageModelChat(model, settings)` merges `settings` (temperature, `providerOptions`, ...) into
every call. Its `finish` reasons map as the others do: `length` is a cut-off reply, `content-filter`
a refusal, `error` a failed call.

Tool calls, streamed text, token usage and stop reasons map onto the same `ChatResponse` as
Claude's: `finish_reason: "length"` is a cut-off reply, a `refusal` or `content_filter` is a refusal.
Errors name the provider and the case: no key, `did not accept the key` (401/403),
`has no model` (404), `rate limited` (429, after retries), `could not reach … at <url>`.

### Routing: fallback chains and classifier routes

```tin
agent Helper { model: "openai:gpt-5.1 | anthropic:claude-opus-5-5 | ollama:llama3.2" }
agent Triage { model: "route(by: openai:gpt-5.1-mini; quick: ollama:llama3.2; deep: anthropic:claude-opus-5-5)" }
```

- **`a | b | c`** is a fallback chain. Each call goes to the healthiest model not yet tried in that
  call: the fewest recent failures, ties going to the earlier one. Any failure (no key, a rejected
  key, a missing model, rate limiting after retries, an unreachable server) moves on to the next;
  a success clears that model's count. When all fail, the error lists each: `every model failed:
  a: …; b: …`. Refusals and cut-off replies are answers, not failures, so they do not switch.
- **`route(by: <classifier>; <label>: <model>; …)`** asks the `by` model, before each new question,
  which candidate should answer. It sees the question, the agent's system prompt and the labels
  (as JSON, each clipped to 4,000 characters), never the tools or earlier turns. The pick holds for
  every turn of that question. A classifier that fails or answers no known key leaves the first
  candidate to answer, so put the safe default first. A candidate may be a chain.
- `mock` works inside both, e.g. `"openai:gpt-5.1 | mock"` runs offline when there is no key.

`nodeModels` routes already. A host wraps its own resolver with `routing(resolver)` from
`src/routing.ts`.

### Every provider from one call

`envModels(env)` (`src/env-models.ts`) is every fetch provider above, configured from the same
variable names the CLI reads, with routing. A browser host passes only what the user typed in:

```ts
import { envModels } from './src/env-models.ts'
const vars = { OPENAI_API_KEY: key, OPENAI_BASE_URL: 'http://localhost:8000/v1', TIN_MODEL: 'openai:my-model' }
const program = await instantiate(wasm, { models: envModels((name) => vars[name]) })
```

This is what the playground does. `PROVIDER_ENV` lists each provider's key and base-URL variable.

### Bring your own key, safely

- Keep the key in the browser: in memory, or `localStorage` if the user asks you to remember it.
  Never put it in the page source, a URL, a tape or a commit.
- The key goes only to `baseUrl`. Tin programs cannot read it: it is not visible to `env()`
  unless your `env` option hands it over, so don't.
- Tapes recorded with a live model contain the model's replies, never the key or the headers.

## A Web Worker host (what the playground does)

Run Tin in a worker so the page stays responsive and "Stop" can `worker.terminate()`. Things only
the page can do (show an approval dialog, ask for input) go over `postMessage`:

```ts
// worker.ts
import { compile } from '../src/compiler.ts'
import { instantiate, describeError } from '../src/runtime.ts'
import { fetchModels } from '../src/fetch-provider.ts'

const pending = new Map<number, (v: any) => void>()
let next = 0
const ask = <T>(kind: 'approve' | 'input', payload: unknown) =>
  new Promise<T>((resolve) => { const id = ++next; pending.set(id, resolve); postMessage({ type: 'ask', id, kind, payload }) })

onmessage = async ({ data }) => {
  if (data.type === 'reply') return pending.get(data.id)?.(data.value)
  const { wasm } = compile(data.src, 'main.tin')
  const program = await instantiate(wasm, {
    write: (text) => postMessage({ type: 'out', text }),
    input: (prompt) => ask<string>('input', prompt),
    approve: (tool, input) => ask<boolean>('approve', { tool, input }),   // page shows a dialog
    models: data.apiKey ? fetchModels({ apiKey: data.apiKey }) : undefined, // BYO key, optional
    replay: data.tape,                                                     // offline tape replay
    compile,                                                               // code: true agents
  })
  try { await program.run(); postMessage({ type: 'done' }) }
  catch (e) { postMessage({ type: 'error', message: describeError(e) }) }
}
```

```ts
// page.ts
worker.onmessage = ({ data }) => {
  if (data.type === 'ask' && data.kind === 'approve') {
    const ok = confirm(`Allow ${data.payload.tool}(${JSON.stringify(data.payload.input)})?`)
    worker.postMessage({ type: 'reply', id: data.id, value: ok })
  }
}
```

The approval answer is per call: a program that calls a guarded tool three times asks three
times. Denied calls go back to the model as `denied`, and `approve tool(args)` returns
`Err("denied: …")`.

## What stays the same on every host

The compiler checks capabilities before anything runs (`tin caps` shows the same report the
playground can render from `compile(...).capabilities`). Hosts cannot widen what a program may
do: an unguarded tool cannot reach a guarded one whatever `approve` returns, and agent-written
code still runs in its own wasm instance with a step budget.
