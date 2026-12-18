// Grants: what a fn, an agent or a server may reach, held at compile time and at run time.
//
//   tool fn note(name: string): string grants [fs.read("notes/")] =>
//     readFile("notes/{name}.txt").or("none")
//
//   agent Reader grants [fs.read("notes/"), net.fetch("api.example.com")] { model: "mock", tools: [note, look] }
//
// Decisions:
// - One word for every ceiling: `grants`, as on a server. Tin has no annotations; the clause sits where the
//   signature ends, so it reads as part of what the function is.
// - Compile time, by category: everything a granted fn (or a granted agent's tools) can reach must be granted
//   (src/caps.ts reach). Output, the clock, random numbers and tasks need no grant.
// - Run time, by argument: a clause that names paths, hosts, commands or variables is checked where the program
//   touches the outside. Every clause with arguments has a bit; a wasm global holds the bits of the clauses the
//   running code is inside (`grants_get` / `grants_set`, no import). A call is allowed only if every clause it is
//   inside allows it: nesting narrows, as an OS sandbox does. The check is Tin (`__grant` in src/prelude.ts) before
//   the host call, so it is the same on every host: JavaScript, WASI and native.
// - The bits follow the code: a granted fn sets its bit for its body (a wrapper around it, so every return restores
//   it); a spawned task starts with its parent's; every suspending host call puts the running code's bits back when it
//   resumes (other tasks ran meanwhile); a tool an agent calls runs with the asker's bits and the agent's.
// - Code the build added (the agent runtime of a native build, the py/js/mcp clients: `runtime`) acts for the
//   program: its model calls and bridges are the `model`, `py`, `js` or `mcp` grant, checked at compile time. Entering
//   it sets RUNTIME (bit 31); calling back into the program's code (a tool) clears it.
// - Paths are compared canonically (the host's `fs_real`: absolute, links resolved), so `notes/../secret` and a link
//   out of notes/ are both outside notes/.

import { TinError } from './errors.ts'
import type { Span } from './errors.ts'
import type { Grant, GrantsClause } from './ast.ts'
import type { IR, IRFunc, Program } from './ir.ts'
import { INT, VOID } from './ir.ts'
import { HOST } from './host.ts'
import { CAPABILITY } from './caps.ts'
import type { Capabilities } from './caps.ts'
import { GRANTS } from './server-check.ts'

/** What each argument of a grant is. */
export type GrantArg = 'path' | 'host' | 'hostport' | 'port' | 'cmd' | 'name'

/** Every grant a fn or an agent may list: the server's, and the ones a server never needs. */
export const FN_GRANTS: Record<string, { caps: string[]; what: string; arg?: GrantArg }> = {
  ...GRANTS,
  'fs.read': { ...GRANTS['fs.read'], arg: 'path' },
  'fs.write': { ...GRANTS['fs.write'], arg: 'path' },
  'net.fetch': { ...GRANTS['net.fetch'], arg: 'host' },
  'net.connect': { ...GRANTS['net.connect'], arg: 'hostport' },
  'net.listen': { ...GRANTS['net.listen'], arg: 'port' },
  proc: { ...GRANTS.proc, arg: 'cmd' },
  env: { ...GRANTS.env, arg: 'name' },
  js: { caps: ['js', 'tools'], what: GRANTS.js.what },
  input: { caps: ['input'], what: 'read standard input (input())' },
  exit: { caps: ['exit'], what: 'end the program (exit())' },
  mic: { caps: ['mic'], what: 'open a microphone' },
  speaker: { caps: ['speaker'], what: 'play to a speaker' },
  robot: { caps: ['robot.move'], what: 'move a robot' },
}
/** Needs no grant anywhere: logging, the clock, random numbers, tasks. */
export const FREE_CAPS = new Set(['output', 'clock', 'random', 'spawn'])

/** Set while code the build added runs for the program (see the header). */
export const RUNTIME_BIT = 1 << 31
/** Bits 0..30: one per clause with arguments. */
export const MAX_CLAUSES = 31

export interface Granted {
  clause: GrantsClause
  /** "fn note", "agent Reader" */
  owner: string
  /** the clause's bit, when it names paths, hosts, commands or variables (else it is held at compile time only) */
  bit?: number
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`

/** Refuse a clause that names something Tin does not have, or arguments a grant does not take. */
export function validateClause(clause: GrantsClause, owner: string): void {
  const seen = new Set<string>()
  for (const g of clause.items) {
    const kind = FN_GRANTS[g.name]
    if (!kind) {
      const e = new TinError(`unknown capability '${g.name}' in grants`, g.span, [`capabilities: ${Object.keys(FN_GRANTS).join(', ')}`])
      if (g.name === 'net') e.fix = { span: g.span, text: 'net.fetch', label: 'use net.fetch' }
      throw e
    }
    if (seen.has(g.name)) throw new TinError(`'${g.name}' is in ${owner}'s grants twice`, g.span, ['list its paths, hosts or names in one item: `fs.read("a/", "b/")`'])
    seen.add(g.name)
    const args = grantArgs(g)
    if (args && !kind.arg) throw new TinError(`'${g.name}' takes no ${g.arg !== undefined ? 'port' : 'arguments'}: it is all or nothing`, g.span, [`write \`${g.name}\``])
    if (g.arg !== undefined && kind.arg !== 'port') throw new TinError(`'${g.name}' takes ${argWords(kind.arg!)}, not a number`, g.span)
    for (const a of g.args ?? []) {
      const why = badArg(kind.arg!, a.v)
      if (why) throw new TinError(why, a.span, [argExample(g.name)])
    }
  }
}

const argWords = (a: GrantArg) => ({ path: 'paths', host: 'hosts', hostport: 'host:port pairs', port: 'ports', cmd: 'commands', name: 'variable names' })[a]
const argExample = (name: string) =>
  ({
    'fs.read': 'a path or a directory, relative to where the program runs or absolute: `fs.read("notes/", "/etc/hosts")`',
    'fs.write': 'a path or a directory, relative to where the program runs or absolute: `fs.write("out/")`',
    'net.fetch': 'a host, or every subdomain of one: `net.fetch("api.example.com", "*.github.com")`',
    'net.connect': 'a host, or host:port: `net.connect("127.0.0.1:6379", "db.internal")`',
    'net.listen': 'a port: `net.listen(8080)`',
    proc: 'a program, as exec is given it: `proc("git", "/usr/bin/rg")`',
    env: 'a variable name: `env("HOME", "OPENAI_API_KEY")`',
  })[name] ?? ''

function badArg(kind: GrantArg, v: string): string | undefined {
  if (v === '') return 'an empty grant names nothing: leave it out, or grant the whole capability without arguments'
  if (v.includes('\0') || v.includes('\n')) return 'a grant cannot hold a NUL or a newline'
  if (kind === 'host' || kind === 'hostport') {
    let h = v.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '')
    if (kind === 'host' && /:\d+$/.test(h)) h = h.replace(/:\d+$/, '')
    if (kind === 'hostport') h = h.replace(/:(\d+)$/, (_, p) => (Number(p) >= 1 && Number(p) <= 65535 ? '' : '!'))
    if (h === '*' || /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(h) || /^\[[0-9a-f:.]+\]$/i.test(h)) return undefined
    return `'${v}' is not a host: a name like api.example.com, *.example.com for its subdomains, or an address`
  }
  if (kind === 'port') return /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 65535 ? undefined : `'${v}' is not a port (1 to 65535)`
  if (kind === 'name') return /^[A-Za-z_][A-Za-z0-9_]*$/.test(v) ? undefined : `'${v}' is not an environment variable name`
  return undefined
}

/** A grant's arguments as text, or undefined for the whole capability. */
export function grantArgs(g: Grant): string[] | undefined {
  if (g.args) return g.args.map((a) => a.v)
  if (g.arg !== undefined) return [String(g.arg)]
  return undefined
}

/** Give each clause that names arguments its bit (declaration order), refusing more than fit. */
export function assignBits(all: Granted[]): void {
  let next = 0
  for (const g of all) {
    if (!g.clause.items.some((i) => grantArgs(i))) continue
    if (next >= MAX_CLAUSES) throw new TinError(`a program holds at most ${MAX_CLAUSES} grants that name paths, hosts, commands or variables`, g.clause.span, [`this is clause ${next + 1}`, 'grant a whole capability (`fs.read`) where a list is not needed, or put shared code under one granted fn'])
    g.bit = next++
  }
}

/**
 * The clauses the run-time check reads (`__grants_table()` in the prelude): a line per allowed thing, `bit\tkind\targ`
 * (`*`: the whole capability), and `bit\t@\towner` for its messages.
 */
export function grantsTable(all: Granted[]): string {
  const lines: string[] = []
  for (const g of all) {
    if (g.bit === undefined) continue
    lines.push(`${g.bit}\t@\t${g.owner}`)
    for (const item of g.clause.items) {
      const args = grantArgs(item)
      if (!args) lines.push(`${g.bit}\t${item.name}\t*`)
      else for (const a of args) lines.push(`${g.bit}\t${item.name}\t${a}`)
    }
  }
  return lines.join('\n')
}

/** `grants [fs.read("notes/"), model]` as written, plus one more. */
export function clauseText(clause: GrantsClause, extra?: string): string {
  const items = clause.items.map((g) => {
    const args = g.args ? g.args.map((a) => JSON.stringify(a.v)).join(', ') : g.arg !== undefined ? String(g.arg) : ''
    return args ? `${g.name}(${args})` : g.name
  })
  if (extra) items.push(extra)
  return `grants [${items.join(', ')}]`
}

/**
 * Compile time: what each granted fn and each granted agent's tools can reach is within its grants, by category.
 * `roots` are the IR functions the clause covers (a fn: itself, every instance of it; an agent: its tools).
 */
export function checkGrants(prog: Program, caps: Capabilities, entries: { granted: Granted; roots: IRFunc[]; span: Span; subAgents?: boolean }[]): void {
  for (const { granted, roots, span, subAgents } of entries) {
    const allowed = new Set(granted.clause.items.flatMap((g) => FN_GRANTS[g.name].caps))
    const missing = (cap: string, path: string[], why?: string): never => {
      const grant = Object.keys(FN_GRANTS).find((g) => FN_GRANTS[g].caps.includes(cap))
      const notes = [`path: ${path.join(' → ')}`]
      if (why) notes.push(why)
      if (grant) notes.push(`${FN_GRANTS[grant].what}; add it: \`${clauseText(granted.clause, grant)}\``)
      const e = new TinError(`${granted.owner} reaches '${grant ?? cap}', which its grants do not list`, span, notes)
      if (grant) e.fix = { span: granted.clause.span, text: clauseText(granted.clause, grant), label: `grant ${grant}` }
      throw e
    }
    if (subAgents && !allowed.has('model')) missing('model', [granted.owner.replace(/^agent /, ''), 'its agents'], 'an agent among its tools asks a model')
    for (const root of roots) {
      for (const [f, path] of caps.reach([root], false)) {
        const lastUser = path.map((x) => !!x.user).lastIndexOf(true)
        const names = path.map((x) => x.label ?? x.name).filter((n, i, all) => n !== all[i - 1])
        for (const h of caps.info.get(f)!.hosts) {
          let cap = CAPABILITY[h]
          if (!cap) continue
          // the agent runtime of a native build (after the last user fn on the path) asks the model: that is the model call,
          // and the bridge behind an extern is the extern's import (as for a server, src/server-check.ts)
          const byRuntime = path.slice(lastUser + 1).some((x) => x.runtime)
          if (byRuntime) {
            const ext = lastUser >= 0 && prog.meta.externs?.some((x) => x.name === (path[lastUser].label ?? path[lastUser].name))
            cap = ext ? 'js' : 'model'
          }
          if (FREE_CAPS.has(cap) || allowed.has(cap)) continue
          missing(cap, names)
        }
        for (const cap of caps.hostedCaps(f)) if (!FREE_CAPS.has(cap) && !allowed.has(cap)) missing(cap, names, "its agent's tools at the API (serverTools, mcpServers, container or a raw body)")
        if (!f.user && /^__robot_advance\b/.test(f.name) && !allowed.has('robot.move')) missing('robot.move', names)
      }
    }
  }
}

// ── run time: the bits follow the code ────────────────────────────────────

const int = (v: number): IR => ({ k: 'int', v, t: INT })
const local = (id: number): IR => ({ k: 'local', id, t: INT })
const set = (id: number, v: IR): IR => ({ k: 'set', id, v, t: VOID })
const get = (): IR => ({ k: 'host', name: 'grants_get', args: [], t: INT })
const put = (v: IR): IR => ({ k: 'host', name: 'grants_set', args: [v], t: VOID })
const or = (l: IR, r: IR): IR => ({ k: 'bin', op: 'i32.or', l, r, t: INT })
const and = (l: IR, r: IR): IR => ({ k: 'bin', op: 'i32.and', l, r, t: INT })

/**
 * Around `inner` (a call, a host call, a catch): keep the bits in a local, set them to `to(saved)` (none: leave them),
 * and put them back after. The local is saved with a resumable frame, so a task that resumes gets its own bits back.
 */
export function around(fn: IRFunc, inner: IR, to?: (saved: IR) => IR): IR {
  const saved = fn.locals.length
  fn.locals.push(INT)
  const items: IR[] = [set(saved, get())]
  if (to) items.push(put(to(local(saved))))
  if (inner.t.k === 'void' || inner.t.k === 'never') return { k: 'seq', items: [...items, inner, put(local(saved))], t: inner.t }
  const r = fn.locals.length
  fn.locals.push(inner.t)
  return { k: 'seq', items: [...items, { k: 'set', id: r, v: inner, t: VOID }, put(local(saved)), { k: 'local', id: r, t: inner.t }], t: inner.t }
}

/** A granted fn's body: run `inner` (its own body, moved to a function of its own) with its bit set. */
export function grantedBody(fn: IRFunc, inner: IRFunc, bit: number): IR {
  const args = fn.params.map((t, i): IR => ({ k: 'local', id: i, t }))
  return around(fn, { k: 'call', fn: inner, args, t: inner.ret }, (saved) => or(saved, int(1 << bit)))
}

/**
 * After every body is lowered: every suspending host call puts the bits back when it resumes, a call from the program
 * into code the build added sets RUNTIME (and a call back clears it), and a `catch` (a tool that panicked, natively)
 * puts back what its call left.
 */
export function followBits(prog: Program): void {
  for (const fn of prog.funcs) {
    if (!fn.body) continue
    const rw = (ir: IR): IR => {
      const out = mapChildren(ir, rw)
      if (out.k === 'host' && HOST[out.name]?.suspends) return around(fn, out)
      if (out.k === 'call' && !fn.runtime && out.fn.runtime) return around(fn, out, (s) => or(s, int(RUNTIME_BIT)))
      if (out.k === 'call' && fn.runtime && !out.fn.runtime && out.fn.user) return around(fn, out, (s) => and(s, int(~RUNTIME_BIT)))
      if (out.k === 'catch') return around(fn, out)
      return out
    }
    fn.body = rw(fn.body)
  }
}

/** The same node with each child replaced by f(child). */
export function mapChildren(ir: IR, f: (c: IR) => IR): IR {
  switch (ir.k) {
    case 'set': return { ...ir, v: f(ir.v) }
    case 'bin': return { ...ir, l: f(ir.l), r: f(ir.r) }
    case 'un': case 'drop': return { ...ir, e: f(ir.e) }
    case 'call': case 'host': return { ...ir, args: ir.args.map(f) }
    case 'calli': return { ...ir, callee: f(ir.callee), args: ir.args.map(f) }
    case 'if': return { ...ir, c: f(ir.c), a: f(ir.a), ...(ir.b ? { b: f(ir.b) } : {}) }
    case 'seq': return { ...ir, items: ir.items.map(f) }
    case 'loop': return { ...ir, ...(ir.cond ? { cond: f(ir.cond) } : {}), body: f(ir.body), ...(ir.step ? { step: f(ir.step) } : {}) }
    case 'return': return ir.v ? { ...ir, v: f(ir.v) } : ir
    case 'load': return { ...ir, p: f(ir.p) }
    case 'store': return { ...ir, p: f(ir.p), v: f(ir.v) }
    case 'alloc': return { ...ir, size: f(ir.size) }
    case 'free': return { ...ir, p: f(ir.p) }
    case 'copy': return { ...ir, d: f(ir.d), s: f(ir.s), n: f(ir.n) }
    case 'catch': return { ...ir, call: f(ir.call) }
    case 'throw': return { ...ir, v: f(ir.v) }
    default: return ir
  }
}

export { plural }
