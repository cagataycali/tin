// Code as action: an agent with `code: true` may answer by writing a small
// Tin program that calls its tools. This file builds what the model is told,
// and decides whether a program it wrote is allowed to run.
//
// The program is compiled as its own WebAssembly module. Its only link to the
// outside is `extern fn` declarations for the agent's tools, generated here and
// appended to the model's code; a program that declares an `extern fn` of its own
// (a sub-agent, run_code, any other name) is refused. So "can this code do
// anything it should not?" is a question answered before a single instruction runs.
//
// One question has one step budget and one token budget for its programs: the
// runtime shares them between every program it runs and the questions their tool
// calls ask.

import type { Capabilities } from './caps.ts'
import type { AgentMeta, Meta, ToolMeta, TypeDesc } from './ir.ts'

export const RUN_CODE = 'run_code'

/** Loop passes and calls all the programs of one question may make together. */
export const CODE_FUEL = 20_000_000

/** What agent-written code may do besides calling the agent's tools. */
const ALLOWED = new Set(['tools', 'output', 'clock', 'random'])

/** The Tin spelling of a described type. */
function typeText(types: TypeDesc[], id: number): string {
  const t = types[id]
  switch (t.k) {
    case 'duration':
      return 'Duration'
    case 'array':
      return typeText(types, t.elem) + '[]'
    case 'struct':
    case 'enum':
      return t.name
    default:
      return t.k
  }
}

/** Declarations for every struct and sum type a set of tools mentions. */
function typeDecls(types: TypeDesc[], roots: number[]): string[] {
  const seen = new Set<number>()
  const out: string[] = []
  const visit = (id: number) => {
    if (id < 0 || seen.has(id)) return
    seen.add(id)
    const t = types[id]
    if (t.k === 'array') return visit(t.elem)
    if (t.k === 'struct') {
      t.fields.forEach((f) => visit(f.type))
      out.push(`type ${t.name} = { ${t.fields.map((f) => `${f.name}: ${typeText(types, f.type)}`).join(', ')} }`)
    } else if (t.k === 'enum') {
      t.variants.forEach((v) => v.fields.forEach((f) => visit(f.type)))
      if (t.base === 'Option' || t.base === 'Result') return // already in the standard library
      const variants = t.variants.map((v) => {
        if (!v.fields.length) return v.name
        const fields = v.fields.map((f) => (v.positional ? typeText(types, f.type) : `${f.name}: ${typeText(types, f.type)}`)).join(', ')
        return v.positional ? `${v.name}(${fields})` : `${v.name} { ${fields} }`
      })
      out.push(`type ${t.name} = | ${variants.join(' | ')}`)
    }
  }
  roots.forEach(visit)
  return out
}

const signature = (types: TypeDesc[], t: ToolMeta) =>
  `fn ${t.name}(${t.params.map((p) => `${p.name}: ${typeText(types, p.type)}`).join(', ')})${types[t.ret].k === 'void' ? '' : ': ' + typeText(types, t.ret)}`

/** The agent's tools that code may call. Generic user types cannot be redeclared, so tools using them are left out. */
export function callable(meta: Meta, agent: AgentMeta): ToolMeta[] {
  const plain = (id: number): boolean => {
    const t = meta.types[id]
    if (t.k === 'array') return plain(t.elem)
    if (t.k === 'struct') return !t.name.includes('<') && t.fields.every((f) => plain(f.type))
    if (t.k === 'enum') return (t.base === 'Option' || t.base === 'Result' || !t.name.includes('<')) && t.variants.every((v) => v.fields.every((f) => plain(f.type)))
    return true
  }
  return agent.tools.flatMap((t) => ('tool' in t ? [meta.tools[t.tool]] : [])).filter((t) => plain(t.ret) && t.params.every((p) => plain(p.type)))
}

/** The declarations appended to the model's code: its tools as extern fns, and their types. */
export function actionDeclarations(meta: Meta, agent: AgentMeta): string {
  const tools = callable(meta, agent)
  const types = typeDecls(meta.types, tools.flatMap((t) => [t.ret, ...t.params.map((p) => p.type)]))
  return [...types, ...tools.map((t) => `extern ${signature(meta.types, t)}`)].join('\n')
}

/** The description of the `run_code` tool: the functions the code may call, and Tin in brief. */
export function actionGuide(meta: Meta, agent: AgentMeta): string {
  const tools = callable(meta, agent)
  const types = typeDecls(meta.types, tools.flatMap((t) => [t.ret, ...t.params.map((p) => p.type)]))
  const functions = tools.map((t) => {
    const docs = [t.description, ...t.params.filter((p) => p.doc).map((p) => `${p.name}: ${p.doc}`)].filter(Boolean)
    return `${docs.map((d) => `/// ${d}`).join('\n')}${docs.length ? '\n' : ''}${signature(meta.types, t)}`
  })
  return `Run a program written in Tin, a small typed language. Use it when a task needs several tool calls, a loop, or arithmetic on tool results: one program instead of many separate calls. Whatever the program prints is returned to you.

The program must define fn main(). It can call these functions, which are your tools, and nothing else outside the standard library. Do not declare them yourself.

${[...types, ...functions].join('\n\n') || '(no functions)'}

Tin in brief:
- fn main() { ... } is the entry point. print(x) prints any value. Strings interpolate: "total: {x + 1}".
- let x = 1 never changes. var y = 0 can: y += 1. Types are inferred: int, float, bool, string, T[], Option<T>, Result<T, E>.
- int and float never mix silently: use float(n) and int(x). 7 / 2 is 3.
- fn area(w: int, h: int): int { w * h } — the last expression is the result. Or: fn sq(x: int): int => x * x
- if a > b { ... } else { ... } is an expression. Loops: for i in 0..n { }, for item in items { }, while cond { }.
- Arrays: [1, 2, 3], xs.len, xs[i]. xs.push(v) needs var xs. map(xs, x => x * 2), filter(xs, x => x > 0), reduce(xs, 0, (acc, x) => acc + x), sum(xs), sort(xs), join(strings, ", ").
- match on sum types: match r { Ok(v) => ..., Err(e) => ... } and match o { Some(v) => ..., None => ... }. Every case must be covered.
- Structs: Point { x: 1.0, y: 2.0 }, p.x. Strings: s.len, s.upper(), s.split(","), s.contains("a"), parseInt(s) gives Option<int>.
- There is no null, no exceptions, no imports and no network. One statement per line.
If the program does not compile you get the compiler's error, with the line and usually a fix: correct the program and run it again.`
}

/**
 * The compiled program's externs are the listed tools and nothing else: one it declared itself (a sub-agent,
 * run_code, any name) would be a call the host answers, so the program may not run at all.
 */
export function externViolation(meta: Meta, agent: AgentMeta, externs: Meta['externs']): string | undefined {
  const listed = new Set(callable(meta, agent).map((t) => t.name))
  const own = (externs ?? []).find((x) => x.module !== undefined || !listed.has(x.name))
  if (!own) return undefined
  return `the program declares \`extern fn ${own.name}\`. It may only call the functions listed in this tool's description (${[...listed].join(', ') || 'none'}), and it must not declare them itself.`
}

/** Why a compiled program may not run, or undefined if it may. */
export function actionViolation(caps: Pick<Capabilities, 'sandbox'>): string | undefined {
  const used = caps.sandbox()
  if (!used) return 'the program has no fn main()'
  const extra = used.filter((c) => !ALLOWED.has(c))
  if (!extra.length) return undefined
  const what: Record<string, string> = { 'net.fetch': 'the network (fetch)', input: 'user input (input)', env: 'environment variables (env)', model: 'other agents', spawn: 'tasks (spawn)', exit: 'stopping the program (exit)' }
  return `this program is not allowed to use ${extra.map((c) => what[c] ?? c).join(', ')}. It may only compute, print, and call the functions listed in this tool's description.`
}
