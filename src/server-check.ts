// The checks behind a `server` declaration (the HTTP side of Tin; runtime in src/serve.ts).
//
//   server Api grants [net.listen(8080), model] {
//     agents: [Support]                 // which agents get endpoints (default: all under tin serve, none in a build)
//     get "/hello/:name" (req) => "hi {req.params["name"]}"
//     post "/ask" (req) { Support(req.body) }
//     ws "/voice" = Concierge
//   }
//
// Decisions:
// - Each route handler is an ordinary function `route:N` taking a `Request` (src/serve-prelude.ts),
//   exported like a test, so caps.ts and taint.ts see it as a root: code reachable from a handler
//   follows the same approval rules as `main`, and its parameter is untrusted input.
// - `grants [...]` is a declared ceiling, checked against what the handlers and the exposed agents
//   actually reach. A server must grant `net.listen`: nothing else in Tin listens. Output (logs),
//   the clock, random numbers and tasks need no grant. Reading stdin, the microphone or speaker, and
//   `exit()` make no sense per request, so a server may not reach them at all.
// - Paths the platform answers itself (/agents/..., /mcp, /healthz, /.well-known/...) are reserved.

import { TinError } from './errors.ts'
import type { Span } from './errors.ts'
import type { ServerDecl } from './ast.ts'
import { telemetryV } from './agent-opts.ts'
import type { IRFunc, Meta, Program, ServerMeta } from './ir.ts'
import { typeStr } from './ir.ts'
import type { Capabilities } from './caps.ts'
import { CAPABILITY } from './caps.ts'
import type { Checker } from './checker.ts'

/** What a grant name allows, as caps.ts capability names. */
export const GRANTS: Record<string, { caps: string[]; what: string }> = {
  'net.listen': { caps: ['net.listen'], what: 'answer HTTP and WebSocket requests (and listen with tcpListen)' },
  'net.connect': { caps: ['net.connect'], what: 'open TCP connections (tcpConnect)' },
  'net.fetch': { caps: ['net.fetch'], what: 'make outside HTTP calls (fetch)' },
  model: { caps: ['model'], what: 'call a model (agents and voice agents)' },
  env: { caps: ['env'], what: 'read environment variables' },
  'fs.read': { caps: ['fs.read'], what: 'read files and directories (readFile, listDir, exists)' },
  'fs.write': { caps: ['fs.write'], what: 'write files (writeFile, writeBytes)' },
  proc: { caps: ['proc'], what: 'run programs (exec, execInherit)' },
  db: { caps: ['db'], what: 'run SQL statements on a database (std/sqlite)' },
  js: { caps: ['js'], what: 'call JavaScript (import js)' },
  py: { caps: ['js'], what: 'call Python (import py)' },
  mcp: { caps: ['js'], what: 'call an MCP server (import mcp)' },
  spawn: { caps: ['spawn'], what: 'start tasks' },
  code: { caps: ['code'], what: 'let a model run code at the API (serverTools: codeExecution, container, a raw tool list)' },
  mesh: { caps: ['mesh', 'mesh.serve'], what: 'join the LAN mesh: ask other agents, publish and subscribe, stop robots (std/mesh; the tiny fabric is cleartext)' },
}
/** Needs no grant: logging, the clock, random numbers, tasks. */
const FREE = new Set(['output', 'clock', 'random', 'spawn'])
/** Has no meaning per request. */
const NEVER_IN_SERVER: Record<string, string> = {
  input: 'read from stdin (there is no terminal behind a request)',
  mic: 'open a microphone (the browser sends audio over a `ws` route instead)',
  speaker: 'play to a speaker (a `ws` route sends audio back to the browser)',
  exit: 'call exit() (it would stop every request, not just this one; return a Response with a status instead)',
}
export const RESERVED_PATHS = ['/agents', '/mcp', '/healthz', '/.well-known']

/** Register the routes (instantiating each handler); `finish()` runs once every body is checked. */
export function serverRoutes(c: Checker, decl: ServerDecl): { finish(): void } {
  const err = (msg: string, span: Span, notes: string[] = []) => new TinError(msg, span, notes)
  const agentNames = [...c.agents.values()].filter((a) => !a.prelude).map((a) => a.name)
  const known = (n: { name: string; span: Span }, what: string) => {
    const a = c.agents.get(n.name)
    if (!a || a.prelude) throw err(`'${n.name}' is not an agent in this program`, n.span, agentNames.length ? [`agents: ${agentNames.join(', ')}`] : [`declare one: \`agent ${n.name} { model: "mock" }\``])
    return a
  }
  const agents = decl.agents ? decl.agents.map((a) => known(a, 'agents').name) : agentNames
  const tools = (decl.tools ?? []).map((t, i) => {
    // /mcp lists the tool fns by name, so each is in the list once (an agent cannot share a tool fn's name: they are one
    // namespace, and `tools:` here takes no dotted names)
    if (decl.tools!.findIndex((o) => o.name === t.name) !== i) throw err(`'${t.name}' is in the server's tools twice`, t.span, ['/mcp lists one tool of each name'])
    const f = c.fns.get(t.name)
    if (!f?.tool || f.prelude) throw err(`'${t.name}' is not a tool fn, so it cannot be served over /mcp`, t.span, ['only `tool fn`s have a schema a client can call'])
    if (f.guarded) throw err(`'${t.name}' is a guarded tool: nobody is there to approve a call that arrives over /mcp`, t.span, ['give it to an agent instead, or make it an unguarded tool fn'])
    c.toolId(f)
    return f.name
  })
  const seen = new Map<string, Span>()
  const claim = (key: string, path: string, span: Span) => {
    const reserved = RESERVED_PATHS.find((r) => path === r || path.startsWith(r + '/'))
    if (reserved) throw err(`"${path}" is answered by the server itself (${reserved}${reserved === '/agents' ? '/<Name> are the agent endpoints' : reserved === '/mcp' ? ' is MCP' : reserved === '/healthz' ? ' is the health check' : '/ is for registration files'})`, span, ['pick another path'])
    const shape = key.replace(/([:*])[A-Za-z_][A-Za-z0-9_]*/g, '$1')
    if (seen.has(shape)) throw err(`${key.split(' ')[0]} "${path}" is declared twice`, span, ['each method and path pair has one handler'])
    seen.set(shape, span)
  }
  const fns: IRFunc[] = []
  decl.routes.forEach((r, i) => {
    claim(`${r.method} ${r.path}`, r.path, r.span)
    const fn = c.instFn(r.fn, [], r.span)
    Object.assign(fn, { exportName: `route:${i}`, label: `${r.method} ${r.path}`, user: true, route: true })
    fns.push(fn)
  })
  const ws = decl.ws.map((w) => {
    claim(`GET ${w.path}`, w.path, w.span)
    known(w.agent, 'ws')
    if (!agents.includes(w.agent.name)) agents.push(w.agent.name)
    return { path: w.path, agent: w.agent.name }
  })
  // ws "/p" { ... }: defaults are the ones the Agent sockets have (src/serve.ts maxBodyBytes) and Bun's backpressure limit
  const wsh = decl.wsHandlers.map((w, i) => {
    claim(`GET ${w.path}`, w.path, w.span)
    for (const k of ['open', 'message', 'close'] as const) {
      const d = w[k] && c.fns.get(`__ws${i}_${k}`)
      if (!d) continue
      // caps (checkServer) and request taint (taint.ts) see it as a route; all its parameters are the client's
      Object.assign(c.instFn(d, [], d.span), { label: `ws ${w.path} ${k}`, user: true, route: true, wsHandler: k })
    }
    const r = { path: w.path, params: w.params, export: `__ws${i}`, maxMessage: w.maxMessage ?? 1 << 20, maxBuffered: w.maxBuffered ?? 1 << 20, onSlow: w.onSlow ?? 'drop', idleMs: w.idleMs ?? 120_000 }
    // a message the size of the largest one a client may send must fit in an empty queue (an echo must work)
    if (r.maxBuffered < r.maxMessage) throw err(`ws "${w.path}": maxBuffered (${r.maxBuffered}) is smaller than maxMessage (${r.maxMessage}), so a message that size could never be sent back`, w.span, ['make maxBuffered at least maxMessage (both default to 1048576)'])
    return r
  })
  const listen = decl.grants.find((g) => g.name === 'net.listen')
  const meta: ServerMeta = { name: decl.name, grants: decl.grants.map((g) => g.name), ...(listen?.arg !== undefined ? { port: listen.arg } : {}), agents, tools, routes: [], ws, ...(wsh.length ? { wsh } : {}) }
  if (decl.telemetry) {
    const v = telemetryV(decl.telemetry)
    if (!('c' in v)) throw err('telemetry: a server takes constant values (strings and numbers), not env() or variables', decl.telemetry.span, ['the server is described before any code runs; set per-deployment values with OTEL_RESOURCE_ATTRIBUTES'])
    meta.telemetry = v.c as ServerMeta['telemetry']
    if (meta.telemetry?.content !== undefined) throw err('telemetry.content is set per agent (a server span holds no prompts)', decl.telemetry.span, ['put telemetry: { content: true } in the agent'])
  }
  c.meta.server = meta
  return {
    finish() {
      decl.routes.forEach((r, i) => {
        const fn = fns[i]
        const rt = fn.ret
        if (rt.k === 'task' || rt.k === 'fn' || (rt as { k: string }).k === 'agent') throw err(`a handler cannot return a ${typeStr(rt)}: return a string, a Response, or a value that becomes JSON`, r.span)
        meta.routes.push({ method: r.method, path: r.path, params: r.params, export: fn.exportName!, ret: c.typeId(rt.k === 'never' ? { k: 'void' } as typeof rt : rt, r.span), ...(fn.params.length ? { req: c.typeId(fn.params[0], r.span) } : {}) })
      })
    },
  }
}

/**
 * A build (tin build, tin deploy, to a platform or tin.ad: CompileOptions.deployed) gives endpoints only to the agents
 * a server lists in `agents: [...]`; a ws route still reaches its agent at its own path. A file served without a server
 * gets one that lists none; a program with a main and no server is only marked (Meta.deployed), since a `server` in its
 * meta would change how it is built and run. tin serve (the local development server) exposes every agent, as before.
 */
export function listedOnly(meta: Meta, decl: ServerDecl | undefined, serving: boolean): void {
  if (decl) {
    meta.server!.agents = (decl.agents ?? []).map((a) => a.name)
  } else if (!meta.agents.length) {
    return
  } else if (serving) {
    meta.server = { name: 'App', grants: ['net.listen'], agents: [], tools: [], routes: [], ws: [], implicit: true }
  } else {
    meta.deployed = true
  }
}

/** The line a build prints when its server has agents and gives none of them an endpoint (a ws route gives its one). */
export function noEndpointsNote(meta: Meta): string | undefined {
  const server = meta.server
  const names = meta.agents.map((a) => a.name).filter(Boolean)
  if (!server || server.agents.length || server.ws.length || !names.length) return undefined
  const list = `agents: [${names.join(', ')}]`
  const fix = server.implicit ? `e.g. \`server App grants [net.listen, model] { ${list} }\`` : `add \`${list}\` to server ${server.name}`
  return `note: no agent has an endpoint in this build: a build exposes only the agents a server lists, ${fix} (tin serve exposes all)`
}

/** grants [...] against what the handlers and exposed agents reach. */
export function checkServer(prog: Program, caps: Capabilities, decl: ServerDecl): void {
  for (const g of decl.grants) {
    if (!GRANTS[g.name]) {
      const e = new TinError(`unknown capability '${g.name}' in grants`, g.span, [`capabilities: ${Object.keys(GRANTS).join(', ')}`])
      // `net` was what `tin caps` printed for fetch: the grant has that one name
      if (g.name === 'net' && g.arg === undefined) e.fix = { span: g.span, text: 'net.fetch', label: 'use net.fetch' }
      throw e
    }
    if (g.args) throw new TinError("a server's grants name whole capabilities and net.listen's port: paths, hosts and commands go on the fns its routes call", g.span, [`\`fn load(path: string): string grants [${g.name}(${g.args.map((a) => JSON.stringify(a.v)).join(', ')})] => ...\``])
    if (g.arg !== undefined && g.name !== 'net.listen') throw new TinError(`'${g.name}' takes no argument`, g.span)
    if (g.name === 'net.listen' && g.arg !== undefined && (g.arg < 1 || g.arg > 65535)) throw new TinError(`port ${g.arg} is out of range (1 to 65535)`, g.span)
  }
  // no fix for a grant that is not there: what a server may do is for the person writing it to widen
  const addIt = (grant: string) => `add it: \`grants [${[...decl.grants.map((g) => g.name + (g.arg !== undefined ? `(${g.arg})` : '')), grant].join(', ')}]\``
  if (!decl.grants.some((g) => g.name === 'net.listen')) {
    throw new TinError(`server '${decl.name}' listens, so it must grant net.listen`, decl.span, ['listening is a capability: only code that says so can open a port', addIt('net.listen')])
  }
  const meta = prog.meta.server!
  const roots: { fn: IRFunc; what: string }[] = [
    ...prog.funcs.filter((f) => f.route).map((f) => ({ fn: f, what: f.wsHandler ? `the ${f.wsHandler} handler of ${f.label!.slice(0, -f.wsHandler.length - 1)}` : `the handler of ${f.label}` })),
    ...meta.agents.map((a) => ({ fn: prog.agentFns.get(a)!, what: `agent '${a}' (it has an endpoint)` })),
    ...meta.tools.map((t) => ({ fn: prog.toolFns[prog.meta.tools.findIndex((x) => x.name === t)], what: `tool '${t}' (served over /mcp)` })),
  ].filter((r) => r.fn)
  const allowed = new Set(decl.grants.flatMap((g) => GRANTS[g.name].caps))
  const missing = (grant: string, what: string, span: Span, note: string) => new TinError(`${what} needs '${grant}', which server '${decl.name}' does not grant`, span, [note, addIt(grant)])
  // an agent with an endpoint is asked by every request to it: that is a model call
  for (const a of meta.agents) if (!allowed.has('model')) throw missing('model', `agent '${a}' (it has an endpoint)`, prog.agentFns.get(a)?.span ?? decl.span, `${GRANTS.model.what}; or leave it out with \`agents: [...]\``)
  for (const { fn, what } of roots) {
    const reach = caps.reach([fn], false)
    for (const [f, path] of reach) {
      // a server without JS decides guarded calls itself (src/wasi-endpoints.ts __tin_srv_approve: TIN_APPROVE, its
      // socket): that is the server's, not the handler's, as approve's question to the host is under tin serve
      if (path.some((x) => x.name === '__tin_srv_approve')) continue
      for (const h of caps.info.get(f)!.hosts) {
        // env reads and fetches of the agent runtime compiled in for hosts without JS (after the last user fn on the path) are the model call
        const lastUser = path.map((x) => !!x.user).lastIndexOf(true)
        const byRuntime = path.slice(lastUser + 1).some((x) => x.runtime) && (CAPABILITY[h] === 'env' || CAPABILITY[h] === 'net.fetch')
        // what the code that answers an extern natively does (a bridge process, its reads: src/wasi-interop.ts) is the
        // extern's call, which its import's grant covers
        const byExtern = lastUser >= 0 && path.slice(lastUser + 1).some((x) => x.runtime) && !!prog.meta.externs?.some((x) => x.name === (path[lastUser].label ?? path[lastUser].name))
        const cap = byExtern ? 'js' : byRuntime ? 'model' : CAPABILITY[h]
        if (!cap || FREE.has(cap)) continue
        const names = path.map((x) => x.label ?? x.name).filter((n, i, all) => n !== all[i - 1])
        if (NEVER_IN_SERVER[cap]) throw new TinError(`${what} would ${NEVER_IN_SERVER[cap]}`, fn.span ?? decl.span, [`path: ${names.join(' → ')}`])
        if (allowed.has(cap)) continue
        const grant = Object.keys(GRANTS).find((g) => GRANTS[g].caps.includes(cap) && (cap !== 'js' || g === kindOf(prog, byExtern ? path[lastUser] : f)))
        if (!grant) throw new TinError(`${what} needs capability '${cap}', which no server grant gives`, fn.span ?? decl.span, [`path: ${names.join(' → ')}`])
        throw missing(grant, what, fn.span ?? decl.span, `path: ${names.join(' → ')} (${GRANTS[grant].what})`)
      }
      // tools the API runs for the model (serverTools, mcpServers, container, raw body): no host call, same grant
      for (const cap of caps.hostedCaps(f)) {
        if (allowed.has(cap)) continue
        const names = path.map((x) => x.label ?? x.name).filter((n, i, all) => n !== all[i - 1])
        const grant = Object.keys(GRANTS).find((g) => GRANTS[g].caps.includes(cap))!
        throw missing(grant, what, fn.span ?? decl.span, `path: ${names.join(' → ')}: its agent's tools at the API (serverTools, mcpServers, container or a raw body) can ${GRANTS[grant].what}`)
      }
    }
  }
}

/** js, py or mcp: which kind of import answers an extern call. */
function kindOf(prog: Program, fn: IRFunc): string {
  const ext = prog.meta.externs?.find((x) => x.name === (fn.label ?? fn.name))
  const from = ext?.module ?? (prog.meta.imports?.length === 1 ? prog.meta.imports[0] : '')
  return from.startsWith('mcp:') ? 'mcp' : from.startsWith('py:') ? 'py' : 'js'
}
