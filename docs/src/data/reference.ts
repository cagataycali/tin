// The reference's lists of what a program may write: every top-level declaration, every agent field, option, event and
// call, a server's fields, a robot's fields. The reference pages render these tables, and tests/ref-coverage.test.ts
// compares them with the parser and the checker and compiles every example, so a new field without an entry fails.
// Plain data: no imports (the docs build and node --test both read it).

export interface Entry {
  /** as the parser or checker spells it */
  name: string
  /** a checked example */
  code: string
  note?: string
}

/** Every top-level declaration. `code` is a whole program. */
export const DECLARATIONS: (Entry & { page: string })[] = [
  { name: 'fn', code: 'fn double(x: int): int => x * 2', page: 'language/#functions' },
  { name: 'tool fn', code: 'tool fn add(a: int, b: int): int => a + b', page: 'agents/#tools' },
  { name: 'guarded tool fn', code: 'guarded tool fn remove(path: string): string => "removed {path}"', page: 'agents/#approve' },
  { name: 'grants', code: 'fn load(path: string): string grants [fs.read("notes/")] => readFile(path).or("")', note: 'all it may reach; on an agent too', page: 'agents/#grants' },
  { name: 'type', code: 'type Point = { x: float, y: float }', page: 'language/#structs' },
  { name: 'type (choices)', code: 'type Shape = Circle { r: float } | Square { side: float }', page: 'language/#sums' },
  { name: 'let', code: 'let limit = 10', note: 'a constant', page: 'language/#variables' },
  { name: 'trait', code: 'trait Area { fn area(x: Self): float }', page: 'language/#traits' },
  { name: 'test', code: 'test "adds" { assertEq(1 + 1, 2) }', page: 'language/#tests' },
  { name: 'test.skip', code: 'test.skip "later" { assert(false, "not yet") }', note: 'not run', page: 'cli/#test' },
  { name: 'test.only', code: 'test.only "just this" { assert(true, "") }', note: 'only these run', page: 'cli/#test' },
  { name: 'agent', code: 'agent Helper { model: "mock" }', page: 'agents/#agents' },
  { name: 'voice agent', code: 'voice agent Desk { model: "mock" }', page: 'agents/#voice' },
  { name: 'server', code: 'server Api grants [net.listen] { get "/" (req) => "hi" }', page: 'server/#decl' },
  { name: 'robot', code: 'robot Arm = so101', page: 'robot/#declare' },
  { name: 'import "std/…"', code: 'import "std/csv"', note: 'a module that comes with Tin', page: 'stdlib/' },
  { name: 'import "./…"', code: 'import "./other.tin"', note: 'your own file', page: 'language/#files' },
  { name: 'import js', code: 'import js "node:path" { extern fn basename(path: string): string }', note: 'JavaScript', page: 'language/#files' },
  { name: 'import py', code: 'import py "statistics" { extern fn median(data: float[]): float }', note: 'Python', page: 'language/#python' },
  { name: 'import mcp', code: 'import mcp "node server.mjs" { extern fn echo(message: string): string }', note: 'an MCP server', page: 'language/#mcp' },
  { name: 'extern fn', code: 'import js "./host.mjs"\nextern fn clock(): int', note: 'answered by the host', page: 'language/#files' },
]

/** A text agent's own fields, with what they are when left out. `code` goes inside `agent A { … }`. */
export const AGENT_FIELDS: (Entry & { without: string })[] = [
  { name: 'model', code: 'model: "mock"', without: '$TIN_MODEL, else tin' },
  { name: 'system', code: 'system: "Be short."', note: 'read before every model call', without: 'none' },
  { name: 'tools', code: 'tools: [add]', note: 'tool fns and agents', without: 'none' },
  { name: 'maxTurns', code: 'maxTurns: 5', note: 'model calls for one question', without: '20' },
  { name: 'tokenBudget', code: 'tokenBudget: 4000', note: 'input and output tokens for one question, its helpers\' too', without: 'no limit' },
  { name: 'code', code: 'code: true', note: 'the model may write a program', without: 'off' },
]

/** Request options. `model` is the one the example is checked with (an option may be one provider's). */
export const AGENT_OPTIONS: (Entry & { model: string })[] = [
  { name: 'thinking', code: 'thinking: adaptive', note: 'adaptive, betweenTools, off, budget(tokens)', model: 'claude-sonnet-5-5' },
  { name: 'thinkingDisplay', code: 'thinking: adaptive\nthinkingDisplay: summarized', note: 'summarized, omitted', model: 'claude-sonnet-5-5' },
  { name: 'interleaved', code: 'thinking: budget(2048)\ninterleaved: true', note: 'think between tool calls', model: 'claude-sonnet-4-5' },
  { name: 'effort', code: 'effort: low', note: 'none, minimal, low, medium, high, xhigh, max', model: 'claude-sonnet-5-5' },
  { name: 'temperature', code: 'temperature: 0.2', note: 'not Claude', model: 'openai:gpt-5.1' },
  { name: 'topP', code: 'topP: 0.9', note: 'not Claude', model: 'openai:gpt-5.1' },
  { name: 'topK', code: 'topK: 40', note: 'not Claude', model: 'gemini:gemini-3.8-flash' },
  { name: 'stop', code: 'stop: ["END"]', note: 'texts that end the reply', model: 'mock' },
  { name: 'toolChoice', code: 'toolChoice: auto', note: 'auto, any, none, or a tool name', model: 'mock' },
  { name: 'parallelTools', code: 'parallelTools: false', note: 'several tool calls in one turn', model: 'mock' },
  { name: 'output', code: 'output: json', note: 'how a typed reply is asked for: json, tool', model: 'mock' },
  { name: 'strictTools', code: 'strictTools: true', note: 'tool inputs held to their schema', model: 'mock' },
  { name: 'toolFields', code: 'toolFields: { add: { strict: true } }', note: 'extra fields of one tool', model: 'mock' },
  { name: 'cache', code: 'cache: { ttl: 1h }', note: 'auto, off, server, { ttl: 5min | 1h }', model: 'claude-sonnet-5-5' },
  { name: 'headers', code: 'headers: { "x-team": "lab" }', note: 'request headers', model: 'mock' },
  { name: 'betas', code: 'betas: ["context-1m-2025-08-07"]', note: 'API beta names', model: 'claude-sonnet-5-5' },
  { name: 'body', code: 'body: { user: "ada" }', note: 'JSON merged into the request', model: 'mock' },
  { name: 'metadata', code: 'metadata: { userId: "u1" }', model: 'claude-sonnet-5-5' },
  { name: 'serviceTier', code: 'serviceTier: auto', note: 'auto, standardOnly', model: 'claude-sonnet-5-5' },
  { name: 'speed', code: 'speed: standard', note: 'standard, fast', model: 'claude-opus-5-5' },
  { name: 'inferenceGeo', code: 'inferenceGeo: "us"', model: 'claude-sonnet-5-5' },
  { name: 'verbosity', code: 'verbosity: low', note: 'OpenAI: low, medium, high', model: 'openai:gpt-5.1' },
  { name: 'reasoningSummary', code: 'reasoningSummary: auto', note: 'OpenAI: auto, concise, detailed', model: 'openai:gpt-5.1' },
  { name: 'serverTools', code: 'serverTools: { webSearch: { maxUses: 3 } }', note: 'tools the provider runs', model: 'claude-sonnet-5-5' },
  { name: 'mcpServers', code: 'mcpServers: { docs: { url: "https://mcp.example.com/sse" } }', note: 'Claude connects to the MCP server', model: 'claude-sonnet-5-5' },
  { name: 'container', code: 'container: "cntr_123"', note: 'reuse a code execution container', model: 'claude-sonnet-5-5' },
  { name: 'clientTools', code: 'tools: [remember]\nclientTools: { memory: remember }', note: 'Claude\'s own tool shapes, run by your tool fn', model: 'claude-sonnet-5-5' },
  { name: 'telemetry', code: 'telemetry: { sample: 0.5 }', note: 'attributes, sample, content', model: 'mock' },
  { name: 'compaction', code: 'compaction: { type: "compact_20260112" }', note: 'beta object, sent as written', model: 'claude-sonnet-5-5' },
  { name: 'contextManagement', code: 'contextManagement: { edits: [] }', note: 'beta object, sent as written', model: 'claude-sonnet-5-5' },
  { name: 'fallbacks', code: 'fallbacks: { model: "claude-haiku-5-5" }', note: 'beta object, sent as written', model: 'claude-sonnet-5-5' },
  { name: 'fallbackCreditToken', code: 'fallbackCreditToken: "token"', note: 'beta', model: 'claude-sonnet-5-5' },
  { name: 'thread', code: 'thread: { id: "t1" }', note: 'beta object, sent as written', model: 'claude-sonnet-5-5' },
  { name: 'diagnostics', code: 'diagnostics: { cache: true }', note: 'beta object, sent as written', model: 'claude-sonnet-5-5' },
  { name: 'taskBudget', code: 'taskBudget: { type: "tokens", total: 20000 }', note: 'beta object, sent as written', model: 'claude-sonnet-5-5' },
]

/** The program an agent example is checked in (the tools it names). */
export function agentProgram(lines: string, model?: string): string {
  // the agent's model and tools, unless the lines set them
  const body = [model && !/^model:/m.test(lines) ? `model: "${model}"` : '', /^tools:/m.test(lines) ? '' : 'tools: [add]', ...lines.split('\n')].filter(Boolean)
  return `tool fn add(a: int, b: int): int => a + b\ntool fn remember(input: string): string => input\n\nagent A {\n${body.map((l) => '  ' + l).join('\n')}\n}\n\nfn main() {}\n`
}

/** `on` handlers of a text agent. */
export const AGENT_EVENTS: Entry[] = [
  { name: 'text', code: 'on text(chunk) => print(chunk)', note: 'reply text arrives' },
  { name: 'toolCall', code: 'on toolCall(name, input) => print(name)', note: 'the model calls a tool' },
  { name: 'toolResult', code: 'on toolResult(name, output, ok) => print(output)', note: 'the tool answers' },
]

/** What an agent value can do. `code` is a statement in a program with `agent A`. */
export const AGENT_CALLS: Entry[] = [
  { name: 'ask', code: 'let reply = A.ask("hi")', note: 'ask; A("hi") is the same' },
  { name: 'try', code: 'let r: Result<string, AgentError> = A.try("hi")', note: 'ask; an Err instead of a panic' },
  { name: 'with', code: 'let short = A.with { stop: ["."] }.ask("hi")', note: 'options for one question' },
  { name: 'reset', code: 'A.reset()', note: 'forget the chat, once a running question ends' },
  { name: 'fresh', code: 'let b = A.fresh()', note: 'a copy with an empty chat' },
  { name: 'turns', code: 'let n = A.turns()', note: 'model calls so far' },
  { name: 'tokens', code: 'let used = A.tokens()', note: 'tokens so far' },
  { name: 'save', code: 'let state = A.save()', note: 'the chat as text' },
  { name: 'restore', code: 'let ok = A.restore(A.save())', note: 'bring this agent\'s saved chat back, between questions' },
  { name: 'open', code: 'let s = V.open()', note: 'voice agents: a Session' },
  { name: 'talk', code: 'print(V.talk(mic(), speaker()))', note: 'voice agents: one whole call' },
]

/** AgentError's cases (src/prelude.ts). */
export const AGENT_ERRORS: { name: string; note: string }[] = [
  { name: 'TurnLimit', note: 'over maxTurns' },
  { name: 'OverBudget', note: 'over tokenBudget' },
  { name: 'Refused', note: 'the model said no' },
  { name: 'Cut', note: 'the reply was cut off' },
  { name: 'NoAnswer', note: 'words, where a type was wanted' },
  { name: 'Failed', note: 'no key, offline, too many requests' },
]

/** A voice agent's fields. `code` goes inside `voice agent V { … }`. */
export const VOICE_FIELDS: Entry[] = [
  { name: 'model', code: 'model: "mock"', note: 'required: a speech-to-speech model' },
  { name: 'system', code: 'system: "Be brief."', note: 'instructions' },
  { name: 'voice', code: 'voice: "marin"', note: 'the provider\'s voice name' },
  { name: 'tools', code: 'tools: [add]', note: 'tool fns (not agents)' },
  { name: 'restartAfter', code: 'restartAfter: 8min', note: 'reconnect after this long, keeping the conversation' },
  { name: 'effort', code: 'effort: low', note: 'openai-realtime: reasoning effort, minimal to xhigh' },
]

export const VOICE_EVENTS: Entry[] = [
  { name: 'heard', code: 'on heard(text) => print(text)', note: 'your words were transcribed' },
  { name: 'said', code: 'on said(text) => print(text)', note: 'its words were transcribed' },
  { name: 'text', code: 'on text(chunk) => print(chunk)', note: 'it wrote text' },
  { name: 'toolCall', code: 'on toolCall(name, input) => print(name)', note: 'it calls a tool' },
  { name: 'toolResult', code: 'on toolResult(name, output, ok) => print(output)', note: 'the tool answers' },
  { name: 'bargeIn', code: 'on bargeIn() => print("(interrupted)")', note: 'you talk over it' },
]

/** What goes inside `server Api grants [net.listen, model] { … }`. */
export const SERVER_FIELDS: Entry[] = [
  { name: 'get', code: 'get "/hello/:name" (req) => "hi"', note: ':name is one part of the path' },
  { name: 'post', code: 'post "/items" (req) => respond(201, req.body)' },
  { name: 'put', code: 'put "/items/:id" (req) => "saved"' },
  { name: 'patch', code: 'patch "/items/:id" (req) => "changed"' },
  { name: 'delete', code: 'delete "/files/*path" (req) => "gone"', note: '*name is the rest of the path' },
  { name: 'ws', code: 'ws "/chat" = Support', note: 'a WebSocket: an agent, or handlers' },
  { name: 'agents', code: 'agents: [Support]', note: 'which agents get an address (default: all under tin serve, none once built or deployed)' },
  { name: 'tools', code: 'tools: [add]', note: 'tool fns offered over /mcp' },
  { name: 'telemetry', code: 'telemetry: { sample: 0.5 }', note: 'attributes and sample, for request spans' },
]

export const serverProgram = (line: string) =>
  `tool fn add(a: int, b: int): int => a + b\nagent Support { model: "mock" }\n\nserver Api grants [net.listen, model] {\n  ${line}\n}\n`

/** A robot's fields. `code` is a whole declaration. */
export const ROBOT_FIELDS: Entry[] = [
  { name: 'world', code: 'robot Arm = so101 { world: mujoco }', note: 'kin (default), mujoco, py, feetech, mesh' },
  { name: 'scene', code: 'robot Arm = so101 { world: mujoco, scene: "agi.diy/ttt-board" }', note: 'a MuJoCo scene' },
  { name: 'port', code: 'robot Arm = so101 { world: feetech, port: "emulator" }', note: 'feetech: the serial device' },
  { name: 'calibration', code: 'robot Arm = so101 { world: feetech, port: "emulator", calibration: "arm.json" }', note: 'feetech: the LeRobot calibration file' },
  { name: 'device', code: 'robot Arm = so101 { world: mesh, device: "lab-b/arm2" }', note: 'mesh: the strands-robots device, tenant/id' },
  { name: 'mesh', code: 'robot Arm = so101 { mesh: "lab/arm1" }', note: 'serve this robot on the mesh as a strands-robots device, tenant/id (arm.serve())' },
  { name: 'skills', code: 'robot Arm = so101 { skills: [hold] }', note: 'policies it runs by name, each a fn wave(): Policy: arm.skill("wave"), agents, peers' },
]

export const ROBOT_WORLDS: { name: string; note: string; runs: string }[] = [
  { name: 'kin', note: 'built in, no physics', runs: 'tin run, the playground, native, WASI' },
  { name: 'mujoco', note: 'MuJoCo physics', runs: 'tin run, the playground, native (one more install)' },
  { name: 'py', note: 'Python strands_robots', runs: 'tin run' },
  { name: 'feetech', note: 'an SO-101 servo bus, run on an emulator', runs: 'tin run' },
  { name: 'mesh', note: 'a strands-robots device on another machine', runs: 'tin run' },
]
