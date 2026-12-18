# 7. Agents, tools and approval

Agents are part of the language: the compiler knows every agent, the tools it may call, the
schema of every tool, and every path by which code can reach a dangerous function. This chapter
gives the language rules. The provider wire formats are in `docs/src/pages/ref/agents.astro`
and `src/providers.ts`; they are not part of the language.

## 7.1 Tool functions

`tool fn` declares an ordinary function that a model may also call. It can still be called from
code. The compiler derives, from the declaration alone, what a model needs: the name, the
description (the `///` comment above the function), and a JSON Schema for the parameters (from
their types and their `///` comments). `tin tools file.tin` prints them.

Rules:

- parameters and the result are *data*: numbers, `bool`, `string`, units, arrays, records, sum
  types, `Option` and `Result` of data. A function, task or agent type is an error;
- a tool cannot be generic;
- an `Option` parameter is optional for the model; every other parameter is required;
- a model, `TIN_APPROVE`, `tin mcp` and a server know a tool by its name, with a dot written `_`
  (`web.search` is `web_search`), so no two tool fns of a program may have the same one. An agent
  lists each tool once, none of them is named `answer` or `run_code` (the runtime's own tools), and
  none takes the name of a server tool or client tool the agent also asks for.

```tin-error
// error: a tool cannot be named 'answer'
tool fn answer(question: string): string => "42"
agent A { model: "mock", tools: [answer] }
fn main() {}
```

The mapping from types to JSON Schema, used for tool parameters, tool results and typed replies:

| Tin type | JSON |
|---|---|
| `int` | integer |
| `i64` | a string of decimal digits (exact beyond 2^53) |
| `float` | number |
| `bool` | boolean |
| `string` | string |
| `Duration` | a number of milliseconds |
| `T[]` | array of `T` |
| record | object; every field required except `Option` fields; no extra properties |
| `Option<T>` | `T`, which may be absent or `null` for `None` |
| sum type, no variant has fields | a string enum of the variant names |
| other sum type | one object shape per variant, with a `type` field naming it; positional fields are `value`, `value2`, ... |
| `Json` | any JSON value, as it is (no shape asked for) |

`toJson(x)` writes a value in this shape, as a tool's result is written, and `fromJson` reads it back.

What the model receives back: a returned `string` as text; any other value as JSON; nothing as
`ok`; `Ok(x)` as `x`; `Err(e)` as `e`, marked failed; a panic as its message, marked failed;
arguments of the wrong shape as a description of the mismatch, marked failed, without running
the tool. A failed tool call never stops the program.

```tin
type Unit = Celsius | Fahrenheit
/// Look up the weather for a city.
tool fn weather(
  /// City name, for example "Istanbul"
  city: string,
  unit: Unit,
  /// How many days ahead; today if missing
  days: Option<int>,
): string => "sunny in {city}"
fn main() { print(weather("Oslo", Celsius, None)) }
```

```tin-error
// error: cannot cross the agent boundary
tool fn apply(f: (int) => int): int => f(1)
fn main() {}
```

## 7.2 Agents

An agent binds a model, a system prompt and tools. `agent Name { ... }` at the top level
declares one agent that exists once for the whole program. `agent { ... }` as an expression
creates a new agent value each time it is evaluated, and its fields may use local values. Agents
have type `Agent`: they can be stored, passed and returned, but not compared or sent to a model.

| Field | Type | Meaning | Default |
|---|---|---|---|
| `model` | `string` | the model name | `$TIN_MODEL`, then the local Tin model (where it cannot answer, the mock does, with a note) |
| `system` | `string` | the system prompt | none |
| `tools` | list of names | tool fns, top-level agents (as sub-agents), and `mod.tool` of an imported module | none |
| `maxTurns` | `int` | most model calls for one question | 20 |
| `tokenBudget` | `int` | most tokens (input plus output) for one question | no limit |
| `code` | `bool` | the model may answer by writing a Tin program over the agent's tools ([7.7](#77-code-as-action)) | `false` |
| `on event(...)` | handler | see [7.5](#75-event-handlers) | none |

An unknown field is an error that lists the fields.

```tin
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Calculator {
  model: "mock"
  system: "You are a calculator."
  tools: [add]
  maxTurns: 8
}
fn main() {
  print(Calculator("please add 2 and 3"))
  let style = "pirate"
  let local = agent {
    model: "mock"
    system: "Answer like a {style}."
  }
  print(local.ask("ahoy"))
}
```

```tin-error
// error: unknown agent field 'temprature'
agent A { model: "mock", temprature: 0.5 }
fn main() {}
```

## 7.3 Asking an agent

| Call | Result |
|---|---|
| `A(q)`, `A.ask(q)` | runs the agent loop; the answer, or a panic on failure |
| `A.try(q)` | the same, as `Result<T, AgentError>` |
| `A.reset()` | forgets the conversation |
| `A.fresh()` | a copy with an empty conversation |
| `A.turns()`, `A.tokens()` | model calls and tokens used so far |
| `A.lastReply()` | the last model reply's metadata (`ModelReply`) |
| `A.save()`, `A.restore(s)` | the conversation as JSON text, and back |
| `A.with { options }` | the agent, with these request options for its next question only |
| `A.serve(name)`, `A.serveOpen(name)` | answers asks from the mesh as peer `name`, a question each, until the program stops it (signed asks only; `serveOpen` takes unsigned ones on a network the person running it vouches for) |

`q` is a `string`, or an array of content parts (`text(...)`, `image(...)`, `document(...)`, ...;
[chapter 13](13-std.md)).

**The agent loop.** The question is added to the conversation; the model is called with the
system prompt, the conversation and the tool schemas; if the reply has no tool calls, its text is
the answer; otherwise every requested tool call runs, concurrently, each as its own task, and the
results go back in one message in the order requested; repeat. The loop fails after `maxTurns`
model calls, when `tokenBudget` is used up, when the model refuses, or when a reply is cut off. A
failed question leaves the conversation as it was before it.

**Typed replies.** The type expected at the call decides the reply's shape. With no expected type,
or `string`, the answer is the model's text. With any other data type `T` (except a bare `float`,
`i64` or unit type, which must be wrapped in a record), the runtime gives the model an `answer` tool whose parameters are `T`'s schema, sends a
mismatch back to it as a failed call, and asks again (up to three times) if it answers in prose.
The result is a real value of type `T`. The expected type comes from wherever the checker knows
one: an annotation, a parameter, a return type, an `if` condition (`bool`), a `match` subject
with variant patterns.

```tin
type Size = Small | Medium | Large
type Order = {
  /// What the customer wants to drink
  drink: string
  size: Size
  /// How many cups
  quantity: int
}
agent Clerk { model: "mock" }
fn main() {
  let order: Order = Clerk("Two large oat lattes, please")
  print(match order.size { Large => "big cups", _ => "regular cups" })
  if Clerk("Is that order for more than one cup?") { print("several") }
}
```

```tin-error
// error: a typed agent reply cannot be a bare float
agent A { model: "mock" }
fn main() { let r: float = A("pi?") }
```

`A.try` gives `Err` of the prelude type `AgentError`: `TurnLimit(n)`, `OverBudget(n)`,
`Refused(why)`, `Cut`, `NoAnswer`, `Failed(why)`.

## 7.4 Options

Every other agent field is a request option. Options are checked at compile time: an unknown
value, a thinking budget under 1024, a tool choice naming a tool the agent lacks, a header name
with a space, an option the literal model does not take (for Claude models, from
`src/anthropic-models.ts`), or a forced tool together with thinking is an error. A value is an
expression or a nested `{ key: value }` object whose keys are names or plain strings; bare names
such as `high`, `auto` or `off` are option words, not variables. An option that a provider cannot
express fails the call with its name; it is never dropped. Voice agents take none of these.

| Option | Value |
|---|---|
| `thinking` | `adaptive`, `budget(n)`, `betweenTools`, `off` |
| `thinkingDisplay` | `summarized`, `omitted` |
| `interleaved` | `bool`: think between tool calls |
| `effort` | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (each provider and model takes a subset) |
| `temperature`, `topP`, `topK` | numbers (an error on Claude models, whose API removed them) |
| `stop` | `string[]` of stop sequences |
| `toolChoice` | `auto`, `any`, `none`, or one of the agent's tools |
| `parallelTools` | `bool` |
| `cache` | `off`, `auto`, `server`, or `{ ttl: 5min \| 1h, server: bool }` |
| `headers` | `{ "name": value }`, sent with every request |
| `betas` | `string[]` of beta names |
| `body` | an object merged into the request last |
| `metadata` | an object, e.g. `{ userId: "u-7" }` |
| `serviceTier` | `auto`, `standardOnly` |
| `speed` | `standard`, `fast` |
| `verbosity` | the provider's verbosity level |
| `reasoningSummary` | the provider's reasoning-summary setting |
| `inferenceGeo` | a region string |
| `output` | `tool` (default) or `json`: how typed replies are requested |
| `strictTools` | `bool`: strict schemas on every tool |
| `toolFields` | `{ tool: { field: value } }`: extra API fields per tool |
| `serverTools` | tools the provider runs (`webSearch`, `webFetch`, `codeExecution`, ...) |
| `mcpServers` | MCP servers the provider connects to |
| `container` | an existing code-execution container id |
| `clientTools` | provider-defined tools the program answers, each bound to a tool fn |
| `telemetry` | OpenTelemetry settings for this agent |
| `compaction`, `contextManagement`, `fallbacks`, `fallbackCreditToken`, `thread`, `diagnostics`, `taskBudget` | provider request objects, passed as the API spells them |

```tin
/// Look something up.
tool fn lookup(q: string): string => "nothing on {q}"
agent Researcher {
  model: "claude-sonnet-4-6"
  thinking: budget(8000)
  effort: high
  stop: ["END"]
  toolChoice: auto
  cache: { ttl: 1h }
  headers: { "x-trace": "on" }
  tools: [lookup]
}
fn main() { print(Researcher.with { effort: low }.ask("hi")) }
```

## 7.5 Event handlers

`on name(params) => expr` (or a block) runs while the loop runs. A handler may take fewer
parameters than its event provides; parameters are untyped and get the event's types.

| Event | Parameters |
|---|---|
| `text` | `chunk: string`, as reply text arrives |
| `toolCall` | `name: string`, `input: string` (the arguments as JSON), before a tool runs |
| `toolResult` | `name: string`, `output: string`, `ok: bool`, after it |

A voice agent also has `heard`, `said` and `bargeIn`.

```tin
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Calculator {
  model: "mock"
  tools: [add]
  on text(chunk) => write(chunk)
  on toolCall(name, input) => print("calling {name} with {input}")
  on toolResult(name, output, ok) => print("{name}: {output} ({ok})")
}
fn main() { Calculator("add 2 and 3") }
```

## 7.6 Guarded functions and approval

`guarded tool fn` is a tool that needs a person's approval each time a model calls it; on a no,
the tool does not run and the model is told it was denied. `guarded fn` marks a plain function
the same way, to protect a primitive several tools share.

**The approval rule.** The compiler proves that guarded code is reached only through approval.
There are exactly two approved entries:

1. an agent offering a `guarded tool fn` in its `tools`, so the runtime asks before each call;
2. `approve f(args)` in code, where `f` names a guarded tool fn (or a `guarded fn`); one of a module imported as `m` is
   named in full, `approve m.f(args)`, and that full name is what `TIN_APPROVE` takes (`TIN_APPROVE=x402.pay`).

From `main`, from every unguarded function, and from every unguarded tool, no call, function value
or lambda may reach a guarded function by any other path. The error shows the path, and `tin fix`
applies the suggested change. The check is exact because tool parameters are plain data and Tin has
no global mutable state: the only code a function can run is code its body names.

`approve f(args)` evaluates the arguments first, then shows the exact call to a person, then runs
`f` only on a yes. Its type is `Result<T, string>` for a tool returning `T` (`Err("denied: ...")` on
a no, or when nobody can be asked), and `bool` for a tool that returns nothing.

Who is asked is a property of the host, not the program: a terminal prompt under `tin run`,
everything approved under `tin run --yes`, everything denied without a terminal, the approve
function an embedding host supplies.

```tin
/// Permanently delete a file.
guarded tool fn deleteFile(path: string): string => "deleted {path}"
agent Janitor { model: "mock", tools: [deleteFile] }
fn main() {
  match approve deleteFile("draft.md") {
    Ok(msg) => print(msg)
    Err(why) => print("not done: {why}")
  }
  print(Janitor("clean up old-backup.zip"))
}
```

```tin-error
// error: can run 'wire', which is guarded, without anyone approving it
/// Move money. Cannot be undone.
guarded fn wire(to: string, cents: int): string => "sent {cents} to {to}"
fn payInvoice(id: int): string => wire("vendor-{id}", 100)
/// Pay an invoice by id.
tool fn pay(id: int): string => payInvoice(id)
agent Clerk { model: "mock", tools: [pay] }
fn main() { print(Clerk("pay 7")) }
```

```tin-error
// error: is a guarded tool, and this call skips approval
guarded tool fn drop(path: string): string => path
fn main() { drop("x") }
```

```tin-error
// error: a tool fn cannot be generic
tool fn id<T>(x: T): T => x
fn main() {}
```

## 7.7 Code as action

With `code: true`, the model may also answer by writing a Tin program that calls the agent's
tools. The runtime compiles it in *action* mode: its only outside functions are the agent's
tools; network, environment, input, other agents and `spawn` are refused before it runs; it runs
in its own WebAssembly instance with a fuel budget on every loop and call; guarded tools still
ask. A compile error goes back to the model as a failed call with the compiler's message.

## 7.8 Sub-agents

A top-level agent named in another agent's `tools` (a local agent value cannot be named there) is a sub-agent: the outer model calls it with a
question and gets its answer, with the same schema rules as a tool taking one string. Capabilities
of a sub-agent count toward every agent that can reach it ([chapter 8](08-capabilities.md)).

## 7.9 Voice agents

`voice agent Name { ... }` declares a speech-to-speech agent. Its fields are `model`, `system`,
`voice` (the voice name), `tools` and `restartAfter` (a `Duration` after which the
session is restarted with its conversation), plus `on` handlers; the request options of 7.4 and
`tokenBudget` are errors on it. It is driven with `talk(...)` and the audio functions of the prelude.

## 7.10 Taint

What a model replies, and what reaches a tool's parameters from a model, is *tainted*: it may not
reach outside code, a response header or cookie, or similar sinks unapproved.
[Chapter 9](09-taint.md) gives the rules.
