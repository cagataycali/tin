// The reference has an entry for everything a program may write. docs/src/data/reference.ts holds the lists the
// reference pages render; here they are compared with the parser and the checker, and every example is compiled.
// A new declaration, agent field, option, event, call, grant, server or robot field fails until it has an entry.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as ref from '../docs/src/data/reference.ts'
import { AGENT_OPTS } from '../src/ast.ts'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { parse } from '../src/parser.ts'
import { GRANTS } from '../src/server-check.ts'

const root = join(import.meta.dirname, '..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')
const parser = read('src/parser.ts')
const checker = read('src/checker.ts')
const names = (xs: { name: string }[]) => xs.map((x) => x.name).sort()
const same = (have: string[], want: Iterable<string>, what: string) => assert.deepEqual([...new Set(have)].sort(), [...new Set(want)].sort(), what)
/** The text of a parser method, from its name to the next method. */
function method(name: string): string {
  const at = parser.search(new RegExp(`^  ${name}\\(`, 'm'))
  assert.ok(at > 0, `src/parser.ts has no ${name}()`)
  const rest = parser.slice(at + 3)
  return rest.slice(0, rest.search(/^  [a-zA-Z]+\([^\n]*\{$/m))
}
const quoted = (text: string, re: RegExp) => [...text.matchAll(re)].map((m) => m[1])
const keysOf = (constName: string) => {
  const body = new RegExp(`const ${constName}[^=]*= \\{\\n([\\s\\S]*?)\\n\\}`).exec(checker)?.[1]
  assert.ok(body, `src/checker.ts has no ${constName}`)
  return quoted(body!, /^  (\w+):/gm)
}
const builds = (src: string, what: string) => {
  try {
    if (/^import "std\//m.test(src)) {
      const j = bundle(join(root, 'snippet.tin'), src)
      compile(j.src, 'snippet.tin', { segments: j.segments })
    } else compile(src, 'snippet.tin')
  } catch (e) {
    assert.fail(`${what} does not compile:\n${(e as Error).message}\n--- example ---\n${src}`)
  }
}

test('every kind of top-level declaration has an entry', () => {
  const ast = read('src/ast.ts')
  const kinds = /^export type Decl = (.*)$/m.exec(ast)![1].split('|').map((s) => s.trim())
    .map((t) => new RegExp(`interface ${t}\\b[^{]*\\{[\\s\\S]*?\\n  k: '(\\w+)'`).exec(ast)![1])
  // importing a Tin file parses only with the command line (src/modules.ts joins the files)
  const parsed = ref.DECLARATIONS.filter((d) => !d.name.startsWith('import "')).flatMap((d) => parse(d.code).map((x) => x.k))
  same(parsed, kinds, 'DECLARATIONS covers the Decl union of src/ast.ts')
  // the words that start a declaration, as decl() looks for them
  for (const word of ['import', 'extern', 'guarded', 'test', 'server', 'robot', 'voice', 'agent', 'type', 'trait', 'let', 'tool', 'fn']) {
    assert.ok(ref.DECLARATIONS.some((d) => new RegExp(`\\b${word}\\b`).test(d.name)), `no declaration entry for '${word}'`)
  }
  for (const lang of ['js', 'mcp', 'py']) assert.ok(names(ref.DECLARATIONS).includes(`import ${lang}`), `import ${lang}`)
  for (const mode of ['test.skip', 'test.only']) assert.ok(names(ref.DECLARATIONS).includes(mode), mode)
  for (const d of ref.DECLARATIONS) if (d.name !== 'import "./…"') builds(/\bfn main\(|^server /m.test(d.code) ? d.code : d.code + '\nfn main() {}', d.name)
})

test('every agent field and option the parser accepts has an entry', () => {
  const body = method('agentBody')
  const keys = quoted(body, /key\.text === '(\w+)'/g).filter((k) => k !== 'on')
  const voiceOnly = quoted(body, /voice && key\.text === '(\w+)'/g)
  // request options a voice agent takes too (effort): options of a text agent, fields of a voice agent
  const voiceOpts = quoted(body, /!voice \|\| key\.text === '(\w+)'/g)
  same(names(ref.AGENT_FIELDS), keys.filter((k) => !voiceOnly.includes(k) && !voiceOpts.includes(k)), 'AGENT_FIELDS')
  // a voice agent has no maxTurns, tokenBudget or code: the checker refuses them
  const refused = ['maxTurns', 'tokenBudget', 'code']
  for (const k of refused) assert.throws(() => compile(`voice agent V { model: "mock", ${k}: ${k === 'code' ? 'true' : '1'} }\nfn main() {}`), new RegExp(k), k)
  same(names(ref.VOICE_FIELDS), keys.filter((k) => !refused.includes(k)), 'VOICE_FIELDS')
  same(names(ref.AGENT_OPTIONS), AGENT_OPTS, 'AGENT_OPTIONS covers AGENT_OPTS of src/ast.ts')
  for (const f of ref.AGENT_FIELDS) builds(ref.agentProgram(f.code, 'mock'), `agent field ${f.name}`)
  for (const o of ref.AGENT_OPTIONS) builds(ref.agentProgram(o.code, o.model), `agent option ${o.name}`)
  for (const f of ref.VOICE_FIELDS) builds(`tool fn add(a: int, b: int): int => a + b\nvoice agent V {\n${f.name === 'model' ? '' : '  model: "mock"\n'}  ${f.code}\n}\nfn main() {}`, `voice field ${f.name}`)
})

test('every agent event, call and error has an entry', () => {
  same(names(ref.AGENT_EVENTS), keysOf('AGENT_EVENTS'), 'AGENT_EVENTS')
  same(names(ref.VOICE_EVENTS), keysOf('VOICE_EVENTS'), 'VOICE_EVENTS')
  same(names(ref.AGENT_CALLS), quoted(/const AGENT_METHODS = new Set\(\[(.*?)\]\)/.exec(checker)![1], /'(\w+)'/g), 'AGENT_CALLS')
  const errors = /^type AgentError = (.*)$/m.exec(read('src/prelude.ts'))![1].split('|').map((s) => s.trim().replace(/\(.*/, '')).filter(Boolean)
  same(names(ref.AGENT_ERRORS), errors, 'AGENT_ERRORS')
  for (const e of ref.AGENT_EVENTS) builds(ref.agentProgram(e.code, 'mock'), `on ${e.name}`)
  for (const e of ref.VOICE_EVENTS) builds(`voice agent V {\n  model: "mock"\n  ${e.code}\n}\nfn main() {}`, `voice on ${e.name}`)
  for (const c of ref.AGENT_CALLS) builds(`agent A { model: "mock" }\nvoice agent V { model: "mock" }\nfn main() {\n  ${c.code}\n}`, `call ${c.name}`)
})

test('every server field, grant and WebSocket setting has an entry', () => {
  const body = method('serverDecl')
  const methods = quoted(/const METHODS[^=]*= \{(.*?)\}/.exec(body)![1], /(\w+):/g)
  same(names(ref.SERVER_FIELDS), [...methods, ...quoted(body, /key\.text === '(\w+)'/g)], 'SERVER_FIELDS')
  for (const f of ref.SERVER_FIELDS) builds(ref.serverProgram(f.code), `server ${f.name}`)
  // the grants table is rendered from GRANTS itself
  const page = read('docs/src/pages/ref/server.astro')
  assert.match(page, /Object\.entries\(GRANTS\)/)
  assert.ok(Object.keys(GRANTS).length > 0)
  const ws = method('wsHandlers')
  const settings = quoted(/const OPTIONS = \[(.*?)\]/.exec(ws)![1], /'(\w+)'/g)
  const handlers = quoted(/const POSITIONAL[^=]*= \{([\s\S]*?)\n    \}/.exec(ws)![1], /^      (\w+):/gm)
  assert.ok(settings.length === 4 && handlers.length === 3, `${settings} / ${handlers}`)
  for (const s of settings) assert.match(page, new RegExp(`\`${s}: `), `server reference has no WebSocket option ${s}`)
  for (const h of handlers) assert.match(page, new RegExp(`<code>${h}\\(c`), `server reference has no WebSocket handler ${h}`)
})

test('every robot field and world has an entry', () => {
  const robot = checker.slice(checker.indexOf("if (d.k === 'robot')"), checker.indexOf("if (d.k === 'server')"))
  same(names(ref.ROBOT_FIELDS), quoted(robot, /f\.name === '(\w+)'/g), 'ROBOT_FIELDS')
  same(names(ref.ROBOT_WORLDS), quoted(/const ROBOT_WORLDS = \[(.*?)\]/.exec(checker)![1], /'(\w+)'/g), 'ROBOT_WORLDS')
  for (const f of ref.ROBOT_FIELDS) builds(`${f.code}\nfn main() { let a = Arm() }`, `robot ${f.name}`)
})

test('every list is on a reference page, and each declaration links to a section that exists', () => {
  const dir = 'docs/src/pages/ref'
  const pages = readdirSync(join(root, dir)).filter((f) => f.endsWith('.astro')).map((f) => read(`${dir}/${f}`)).join('\n')
  for (const list of ['DECLARATIONS', 'AGENT_FIELDS', 'AGENT_OPTIONS', 'AGENT_EVENTS', 'AGENT_CALLS', 'AGENT_ERRORS', 'VOICE_FIELDS', 'VOICE_EVENTS', 'SERVER_FIELDS', 'ROBOT_FIELDS', 'ROBOT_WORLDS']) {
    assert.match(pages, new RegExp(`(rows=\\{|\\{)${list}\\b[.\\}]`), `no reference page renders ${list}`)
  }
  for (const d of ref.DECLARATIONS) {
    const [page, id] = d.page.split('#')
    const file = read(`${dir}/${page.replace(/\/$/, '')}.astro`)
    if (id) assert.match(file, new RegExp(`id="${id}"`), `${d.name}: ref/${d.page} has no such section`)
  }
})
