// One name, one tool (F2): what a model calls a tool must say which one runs, so no list order may decide it. Every
// program under `refused` compiled on 959b511c, where the first (or the built-in) of the name ran.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tsCheckDump } from './selfhost-ir.ts'
import { firstDiff, tinDumps, LIBS } from './selfhost-helpers.ts'
import { compile, CompileError } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'

/** every program a test here checked, for the self-hosted checker */
const all: [string, string][] = []
const dir = mkdtempSync(join(tmpdir(), 'tin-toolnames-'))
writeFileSync(join(dir, 'web.tin'), '/// The web.\ntool fn search(q: string): string => "imported"\n')
const build = (name: string, src: string) => {
  const b = src.includes('import "./web.tin"') ? bundle(join(dir, name), src) : undefined
  all.push([name, b?.src ?? src])
  return () => compile(b?.src ?? src, name, { segments: b?.segments })
}
const refused = (name: string, src: string, why: RegExp): CompileError => {
  let got: unknown
  try {
    build(name, src)()
  } catch (e) {
    got = e
  }
  assert.ok(got instanceof CompileError && why.test(got.message), `${name} compiled, or failed for another reason: ${(got as Error)?.message}\n${src}`)
  return got
}
const ok = (name: string, src: string) => assert.doesNotThrow(build(name, src), `${name} was refused:\n${src}`)

const MINE = '/// Mine.\nguarded tool fn web_search(q: string): string => "mine"\n'
const main = 'fn main() { print(X("hi")) }\n'
const add = '/// Add one.\ntool fn add(a: int): int => a + 1\n'

test('a local tool fn and an imported one may not be the same name to a model, in either order or in no list', () => {
  const why = /two tool fns are both named 'web_search' to a model: web_search and web\.search/
  const imp = 'import "./web.tin" as web\n'
  const a = refused('guarded first.tin', `${imp}${MINE}agent X { model: "mock", tools: [web_search, web.search] }\n${main}`, why)
  const b = refused('imported first.tin', `${imp}${MINE}agent X { model: "mock", tools: [web.search, web_search] }\n${main}`, why)
  assert.equal(a.diagnostic.message, b.diagnostic.message)
  // TIN_APPROVE=web_search and tin mcp go by the name too, whichever agent has which
  refused('two agents.tin', `${imp}${MINE}agent X { model: "mock", tools: [web.search] }\nagent Y { model: "mock", tools: [web_search] }\n${main}`, why)
  refused('listed by neither.tin', `${imp}${MINE}agent X { model: "mock" }\n${main}`, why)
  ok('another name.tin', `import "./web.tin" as net\n${MINE}agent X { model: "mock", tools: [web_search, net.search] }\n${main}`)
})

test('a tool is in a list once, and the fix removes the repeat', () => {
  const e = refused('twice.tin', `${add}agent X { model: "mock", tools: [add, add] }\n${main}`, /'add' is in this agent's tools twice/)
  const fix = e.diagnostic.fix!
  assert.equal(fix.label, 'remove add')
  const src = all.at(-1)![1]
  assert.equal(src.slice(0, fix.start) + fix.text + src.slice(fix.end), `${add}agent X { model: "mock", tools: [add] }\n${main}`)
  refused('twice over lines.tin', `${add}agent X {\n  model: "mock"\n  tools: [\n    add,\n    add,\n  ]\n}\n${main}`, /'add' is in this agent's tools twice/)
  refused('twice in a voice agent.tin', `${add}voice agent X { model: "mock", tools: [add, add] }\nfn main() {}\n`, /'add' is in this agent's tools twice/)
  refused('the same agent twice.tin', `agent H { model: "mock" }\nagent X { model: "mock", tools: [H, H] }\n${main}`, /'H' is in this agent's tools twice/)
  ok('two agents may share a tool.tin', `${add}agent X { model: "mock", tools: [add] }\nagent Y { model: "mock", tools: [add] }\n${main}`)
})

test('an agent used as a tool may not have the name of a tool fn in the same list', () => {
  const why = /two of this agent's tools are named 'web_search' to the model: web\.search and web_search/
  refused('agent and fn.tin', `import "./web.tin" as web\nagent web_search { model: "mock" }\nagent X { model: "mock", tools: [web.search, web_search] }\n${main}`, why)
})

test('answer and run_code are the runtime\'s own tools', () => {
  const tool = (n: string) => `/// Mine.\ntool fn ${n}(q: string): string => "mine"\n`
  for (const n of ['answer', 'run_code']) {
    const why = new RegExp(`a tool cannot be named '${n}': the runtime has a tool of that name`)
    refused(`${n}.tin`, `${tool(n)}agent X { model: "mock", tools: [${n}] }\n${main}`, why)
    refused(`${n} with code.tin`, `${tool(n)}agent X { model: "mock", tools: [${n}], code: true }\n${main}`, why)
    refused(`${n} typed.tin`, `type R = { v: int }\n${tool(n)}agent X { model: "mock", tools: [${n}] }\nfn main() { let r: R = X("hi")\n  print(r) }\n`, why)
    refused(`${n} as an agent.tin`, `agent ${n} { model: "mock" }\nagent X { model: "mock", tools: [${n}] }\n${main}`, why)
    // a function of that name that no model is given is the program's business
    ok(`${n} not offered.tin`, `fn ${n}(): int => 1\nfn main() { print(${n}()) }\n`)
  }
})

test('a server tool or a client tool keeps its name', () => {
  const fnOf = (n: string) => `/// Mine.\ntool fn ${n}(input: string): string => input\n`
  const model = 'model: "anthropic:claude-haiku-4-5"'
  const m = 'fn main() { print("{X.turns()}") }\n'
  refused('server web_search.tin', `${fnOf('web_search')}agent X { ${model}, tools: [web_search], serverTools: { webSearch: {} } }\n${m}`, /'web_search' is already the name of a tool this agent gets from serverTools/)
  refused('server tool search.tin', `${fnOf('tool_search_tool_bm25')}agent X { ${model}, tools: [tool_search_tool_bm25], serverTools: { toolSearch: { kind: bm25 } } }\n${m}`, /already the name of a tool this agent gets from serverTools/)
  refused('client memory.tin', `${fnOf('memory')}${fnOf('remember')}agent X { ${model}, tools: [memory, remember], clientTools: { memory: remember } }\n${m}`, /'memory' is already the name of a tool this agent gets from clientTools/)
  refused('client bash.tin', `${fnOf('bash')}${fnOf('shell')}agent X { ${model}, tools: [shell, bash], clientTools: { bash: shell } }\n${m}`, /'bash' is already the name of a tool this agent gets from clientTools/)
  refused('for one question.tin', `${fnOf('web_search')}agent X { ${model}, tools: [web_search] }\nfn main() { print(X.with { serverTools: { webSearch: {} } }.ask("hi")) }\n`, /'web_search' is already the name of a tool this agent gets from serverTools/)
  ok('the fn that answers a client tool may have its name.tin', `${fnOf('memory')}agent X { ${model}, tools: [memory], clientTools: { memory: memory } }\n${m}`)
  ok('no server tool, any name.tin', `${fnOf('web_search')}agent X { ${model}, tools: [web_search] }\n${m}`)
})

test('/mcp offers one thing under each name', () => {
  const server = (body: string, pre = '') => `${pre}server S grants [net.listen, model] {\n${body}\n  get "/" (req) => "ok"\n}\nfn main() {}\n`
  refused('mcp tool twice.tin', server('  agents: []\n  tools: [add, add]', add), /'add' is in the server's tools twice/)
  ok('mcp one of each.tin', server('  tools: [add]', `${add}agent Helper { model: "mock" }\n`))
})

test('the checker written in Tin gives the same verdict, message and IR on every program above', async () => {
  const got = await tinDumps('compiler/check-main.tin', [...LIBS, ...all.map(([, s]) => s)])
  assert.ok(all.length >= 25, String(all.length))
  for (const [i, [name, src]] of all.entries()) assert.equal(got[i], tsCheckDump(src), firstDiff(name, got[i], tsCheckDump(src)))
})
