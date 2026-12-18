// A server's `grants [...]` cover what the API does for a model, not only what the program's own code calls: server tools,
// the MCP connector, the code container, `A.with`, and the raw `body:` / `toolFields` ways to ask for such a tool.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { check, compile, CompileError } from '../src/compiler.ts'
import { Capabilities } from '../src/caps.ts'
import { SERVER_TOOLS } from '../src/server-tools.ts'

const CLAUDE = 'claude-opus-5-5'
const server = (decls: string, grants = 'net.listen, model') => `${decls}\nserver Api grants [${grants}] {\n  get "/p" (req) => "x"\n}\n`
const agent = (opts: string, model = CLAUDE) => `agent R {\n  model: "${model}"\n  ${opts}\n}`

/** Compile, writing the grants each error's note asks for; the grants it asked for, in order. No fix offers them:
 *  what a server may do is widened by the person writing it, never by `tin fix` (tests/safe-fixes.test.ts). */
function asked(src: string): string[] {
  const grants: string[] = []
  for (let i = 0; i < 6; i++) {
    try {
      compile(src, 'app.tin')
      return grants
    } catch (e) {
      if (!(e instanceof CompileError)) throw e
      const d = e.diagnostic
      const need = /needs '([a-z.]+)', which server 'Api' does not grant/.exec(d.message)
      const add = /add it: `grants \[([^\]]*)\]`/.exec(d.notes.join('\n'))
      assert.ok(need && add, `${d.message}\n${src}`)
      assert.equal(d.fix, undefined)
      assert.equal(add![1].split(', ').at(-1), need![1])
      grants.push(need![1])
      src = src.replace(/grants \[[^\]]*\]/, `grants [${add![1]}]`)
    }
  }
  assert.fail('still refused:\n' + src)
}

const reach = (src: string) => new Capabilities(check(src, 'app.tin')).report()

// [option, model, the grants beyond net.listen and model that a server needs]
const HOSTED: [string, string, string[]][] = [
  ['serverTools: { webSearch: {} }', CLAUDE, ['net.fetch']],
  ['serverTools: { webFetch: {} }', CLAUDE, ['net.fetch']],
  ['serverTools: { codeExecution: {} }', CLAUDE, ['code']],
  ['serverTools: { advisor: { model: "claude-opus-5-5" } }', 'claude-sonnet-5-5', []],
  ['serverTools: { toolSearch: {} }', CLAUDE, []],
  ['serverTools: { fileSearch: { vectorStores: ["vs_1"] } }', 'openai:gpt-5', ['net.fetch']],
  ['serverTools: { imageGeneration: {} }', 'openai:gpt-5', []],
  ['serverTools: { webSearch: {} }', 'openai:gpt-5', ['net.fetch']],
  ['serverTools: { codeExecution: {} }', 'openai:gpt-5', ['code']],
  ['serverTools: { webSearch: {} }', 'gemini:gemini-3.8-flash', ['net.fetch']],
  ['serverTools: { webFetch: {} }', 'gemini:gemini-3.8-flash', ['net.fetch']],
  ['serverTools: { codeExecution: {} }', 'gemini:gemini-3.8-flash', ['code']],
  ['serverTools: { codeExecution: {}, webSearch: {} }', CLAUDE, ['code', 'net.fetch']],
  ['mcpServers: { cal: { url: "https://mcp.example.com/sse" } }', CLAUDE, ['net.fetch']],
  ['container: "cntr_1"', CLAUDE, ['code']],
  ['body: { tools: [] }', CLAUDE, ['code', 'net.fetch']],
  ['body: { mcp_servers: [] }', CLAUDE, ['code', 'net.fetch']],
  ['body: { web_search_options: {} }', 'openai:gpt-5', ['code', 'net.fetch']],
  ['body: parseJson("\\{}").or(Null)', CLAUDE, ['code', 'net.fetch']],
  ['tools: [add]\n  toolFields: { add: { type: "web_search_20250305" } }', CLAUDE, ['code', 'net.fetch']],
]
const ADD = '/// Add.\ntool fn add(a: int, b: int): int => a + b\n'

test('every server tool there is has a case here', () => {
  for (const name of [...Object.keys(SERVER_TOOLS), 'toolSearch']) assert.ok(HOSTED.some(([o]) => o.includes(`${name}:`)), name)
})

for (const [opt, model, grants] of HOSTED) {
  test(`a server must grant what the API does for ${opt.replace(/\s+/g, ' ')} (${model})`, () => {
    const src = server(`${opt.includes('[add]') ? ADD : ''}${agent(opt, model)}`)
    assert.deepEqual(asked(src), grants)
    const caps = reach(src.replace('net.listen, model', ['net.listen', 'model', ...grants].join(', '))).agents[0].capabilities
    for (const g of grants) assert.ok(caps.includes(g), `tin caps lacks ${g}: ${caps}`)
    // no other grant stands in for it
    if (grants.length) assert.throws(() => compile(server(`${opt.includes('[add]') ? ADD : ''}${agent(opt, model)}`, 'net.listen, model, net.connect, env, js, mcp, proc'), 'app.tin'), new RegExp(`needs '${grants[0].replace('.', '\\.')}'`))
  })
}

test('options that add no hosted tool need nothing more', () => {
  for (const opt of ['body: { generationConfig: { seed: 1 } }', 'tools: [add]\n  toolFields: { add: { strict: true } }', 'tools: [add]\n  toolFields: { add: { type: "custom" } }', 'betas: ["x"]']) {
    assert.deepEqual(asked(server(`${ADD}${agent(opt)}`)), [], opt)
  }
})

const WITH = 'R.with { serverTools: { codeExecution: {}, webSearch: {} } }.ask("x")'
const ROUTES: [string, string][] = [
  ['A.with in a handler', `${agent('')}\nserver Api grants [net.listen, model] {\n  agents: []\n  get "/p" (req) => ${WITH}\n}\n`],
  ['A.with in a function a handler calls', `${agent('')}\nfn go(): string => ${WITH}\nserver Api grants [net.listen, model] {\n  agents: []\n  get "/p" (req) => go()\n}\n`],
  ['A.with in a tool the server serves', `${agent('')}\n/// Go.\ntool fn go(): string => ${WITH}\nserver Api grants [net.listen, model] {\n  agents: []\n  tools: [go]\n}\n`],
  ['a sub-agent of an agent with an endpoint', `agent Deep { model: "${CLAUDE}", serverTools: { codeExecution: {}, webSearch: {} } }\n${agent('tools: [Deep]')}\nserver Api grants [net.listen, model] {\n  agents: [R]\n}\n`],
  ['an agent made inside a handler', `fn go(): string {\n  let a = agent { model: "${CLAUDE}", serverTools: { codeExecution: {}, webSearch: {} } }\n  a("x")\n}\nserver Api grants [net.listen, model] {\n  get "/p" (req) => go()\n}\n`],
]
for (const [what, src] of ROUTES) {
  test(`hosted tools reached through ${what} need their grants`, () => assert.deepEqual(asked(src).sort(), ['code', 'net.fetch']))
}

test('tin caps: A.with adds to what main and the tool can do', () => {
  const r = reach(`${agent('')}\n/// Go.\ntool fn go(): string => ${WITH}\nfn main() { print(go()) }\n`)
  assert.deepEqual(r.main, ['code', 'model', 'net.fetch', 'output'])
  assert.deepEqual(r.tools.find((t) => t.name === 'go')!.capabilities, ['code', 'model', 'net.fetch'])
})
