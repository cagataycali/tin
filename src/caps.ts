// Capability analysis: what can each function, tool and agent reach?
//
// Tool parameters are plain data and Tin has no global variables, so the only
// code a tool can run is code its body refers to. That makes reachability over
// the IR an exact upper bound on what a model can cause by calling a tool, and
// lets the compiler answer questions like "can any agent reach deleteFile
// without a human approving it?" before the program runs.

import { TinError } from './errors.ts'
import type { Span } from './errors.ts'
import type { IR, IRFunc, Program } from './ir.ts'

/** What a host import lets a program do. Imports not listed here are pure. */
export const CAPABILITY: Record<string, string> = {
  print: 'output',
  write: 'output',
  eprint: 'output',
  input: 'input',
  input_ended: 'input',
  fetch: 'net.fetch',
  fs_read: 'fs.read',
  fs_list: 'fs.read',
  fs_stat: 'fs.read',
  fs_write: 'fs.write',
  fs_info: 'fs.read',
  fs_mkdir: 'fs.write',
  fs_remove: 'fs.write',
  fs_rename: 'fs.write',
  fs_append: 'fs.write',
  proc_run: 'proc',
  proc_run2: 'proc',
  proc_spawn: 'proc',
  proc_write: 'proc',
  http_start: 'net.fetch',
  wsc_open: 'net.fetch',
  tcp_connect: 'net.connect',
  tcp_listen: 'net.listen',
  udp_bind: 'net.listen',
  udp_send: 'net.connect',
  dns_resolve: 'net.connect',
  env: 'env',
  args: 'env',
  exit: 'exit',
  now: 'clock',
  sleep: 'clock',
  clock_fake: 'clock',
  clock_advance: 'clock',
  random: 'random',
  random_bytes: 'random',
  // a database is a file the program writes (fs.write), and its statements are the db capability
  sqlite_open: 'fs.write',
  sqlite_run: 'db',
  agent_ask: 'model',
  mesh_bt_open: 'mesh',
  mesh_bt_peers: 'mesh',
  mesh_bt_send: 'mesh',
  mesh_bt_receive: 'mesh',
  mesh_bt_serve: 'mesh.serve',
  mesh_peers: 'mesh',
  mesh_ask: 'mesh',
  mesh_put: 'mesh',
  mesh_sub: 'mesh',
  mesh_next: 'mesh',
  mesh_estop: 'mesh',
  mesh_serve: 'mesh.serve',
  mesh_take: 'mesh.serve',
  mesh_answer: 'mesh.serve',
  mesh_devices: 'mesh',
  mesh_rpc: 'mesh',
  mesh_act: 'robot.move',
  mesh_events: 'mesh',
  mesh_mount: 'mesh.serve',
  mesh_emit: 'mesh.serve',
  agent_try: 'model',
  extern_call: 'tools',
  js_call: 'js',
  spawn: 'spawn',
  voice_open: 'model',
  voice_talk: 'model',
  audio_mic: 'mic',
  audio_read: 'mic',
  audio_speaker: 'speaker',
  audio_play: 'speaker',
  audio_clear: 'speaker',
}

/**
 * Capability names as this tin writes them, read from a record that may be older: tin.lock files and packages on the
 * registry written before the one-vocabulary rename call net.fetch `net`. Read it as that name, so that the rename by
 * itself neither adds reach nor hides any. Only for records; the compiler never produces `net`, and a signed record is
 * checked as it was written, before this.
 */
export function capNames(caps: string[]): string[] {
  return [...new Set(caps.map((c) => (c === 'net' ? 'net.fetch' : c)))]
}

/** The std socket fns: what they do, and which arguments are the host and port (no host: 127.0.0.1; port -1: none). */
const SOCKET_FNS: Record<string, { kind: string; host?: number; port: number }> = {
  tcpConnect: { kind: 'connect', host: 0, port: 1 },
  tcpConnectWithin: { kind: 'connect', host: 0, port: 1 },
  tcpListen: { kind: 'listen', port: 0 },
  tcpListenOn: { kind: 'listen', host: 0, port: 1 },
  udpBind: { kind: 'udp bind', port: 0 },
  udpBindOn: { kind: 'udp bind', host: 0, port: 1 },
  'UdpSocket.sendTo': { kind: 'udp send', host: 1, port: 2 },
  'UdpSocket.sendTextTo': { kind: 'udp send', host: 1, port: 2 },
  resolve: { kind: 'resolve', host: 0, port: -1 },
}

interface Info {
  calls: Set<IRFunc>
  hosts: Set<string>
  /** Guarded tools called inside `approve`: a person said yes first. */
  approved: Set<IRFunc>
  /** Agents this function creates or refers to (indexes into meta.agents). */
  sites: Set<number>
  /** Names this function passes to env(): a string literal, or '*' for one computed at run time. */
  env: Set<string>
  /** Sockets this function opens (std tcpConnect / tcpListen): "connect host:port" / "listen address:port", '*' for a computed part. */
  net: Set<string>
}

export function children(ir: IR): IR[] {
  switch (ir.k) {
    case 'set':
      return [ir.v]
    case 'bin':
      return [ir.l, ir.r]
    case 'un':
    case 'drop':
      return [ir.e]
    case 'call':
    case 'host':
      return ir.args
    case 'calli':
      return [ir.callee, ...ir.args]
    case 'if':
      return ir.b ? [ir.c, ir.a, ir.b] : [ir.c, ir.a]
    case 'seq':
      return ir.items
    case 'loop':
      return [ir.cond, ir.body, ir.step].filter((x): x is IR => !!x)
    case 'return':
      return ir.v ? [ir.v] : []
    case 'load':
      return [ir.p]
    case 'store':
      return [ir.p, ir.v]
    case 'alloc':
      return [ir.size]
    case 'free':
      return [ir.p]
    case 'copy':
      return [ir.d, ir.s, ir.n]
    case 'catch':
      return [ir.call]
    case 'throw':
      return [ir.v]
    default:
      return []
  }
}

export class Capabilities {
  prog: Program
  info = new Map<IRFunc, Info>()
  /** The functions behind every agent's `on` handlers, with the agent's name. */
  handlers = new Map<IRFunc, string>()
  /** The functions behind every `system:` that is a closure, with the agent's name. */
  systems = new Map<IRFunc, string>()

  constructor(prog: Program) {
    this.prog = prog
    for (const fn of prog.funcs) {
      const info: Info = { calls: new Set(), hosts: new Set(), sites: new Set(), approved: new Set(), env: new Set(), net: new Set() }
      const walk = (ir: IR) => {
        // the agent runtime generated for hosts without JS asks (approve_call, in __tin_tool) before it calls a guarded
        // tool (from __tin_tc<i>, under __catch)
        if (ir.k === 'call' && (ir.approved || ((fn.name === '__tin_tool' || fn.name.startsWith('__tin_tc')) && !fn.user && ir.fn.guarded))) info.approved.add(ir.fn)
        else if (ir.k === 'call' || ir.k === 'fnref') {
          info.calls.add(ir.fn)
          // env("NAME"): which variables a program reads, for tin caps (a literal is a string blob: i32 length + UTF-8)
          // (by the library's own name for it, the label: a program that declares an `env` of its own moves the
          // library's aside under another compiled name)
          if (ir.k === 'call' && label(ir.fn) === 'env' && !ir.fn.user) {
            const a = ir.args[0]
            info.env.add(a?.k === 'data' ? new TextDecoder().decode(new Uint8Array(prog.data[a.id].bytes.slice(4))) : '*')
          }
          // tcpConnect("db.internal", 5432): where a program connects or listens, for tin caps
          const sock = ir.k === 'call' && fn.user && !ir.fn.user ? SOCKET_FNS[label(ir.fn)] : undefined
          if (sock && ir.k === 'call') {
            const str = (x: IR | undefined) => (x?.k === 'data' ? new TextDecoder().decode(new Uint8Array(prog.data[x.id].bytes.slice(4))) : '*')
            const num = (x: IR | undefined) => (x?.k === 'int' ? String(x.v) : '*')
            const host = sock.host === undefined ? '127.0.0.1' : str(ir.args[sock.host])
            info.net.add(sock.port < 0 ? `${sock.kind} ${host}` : `${sock.kind} ${host.includes(':') ? `[${host}]` : host}:${num(ir.args[sock.port])}`)
          }
        }
        else if (ir.k === 'data') for (const r of prog.data[ir.id].relocs) info.calls.add(r.fn)
        else if (ir.k === 'host') {
          // the grants check looks at paths for the runtime (src/grants.ts): that is no capability of the program's
          if (!fn.user && fn.name.startsWith('__grant_')) return
          info.hosts.add(ir.name)
          // agent_ctl 19: an agent takes its system: closure (checker.ts dynamicSystem)
          if (ir.name === 'agent_ctl' && ir.args[0].k === 'int' && ir.args[0].v === 19 && ir.args[3].k === 'int') {
            const agentName = prog.meta.agents[ir.args[3].v]?.name || 'this agent'
            const collect = (h: IR) => {
              if (h.k === 'fnref' || h.k === 'call') this.systems.set(h.fn, agentName)
              else if (h.k === 'data') for (const r of prog.data[h.id].relocs) this.systems.set(r.fn, agentName)
              children(h).forEach(collect)
            }
            collect(ir.args[2])
          }
          if (ir.name === 'agent_new' && ir.args[0].k === 'int') {
            info.sites.add(ir.args[0].v)
            // args 5..7 are the on text / toolCall / toolResult handlers: functions the agent loop
            // runs with model-controlled input (order: checker.ts agent_new, tests/caps-handlers.test.ts)
            const agentName = prog.meta.agents[ir.args[0].v]?.name || 'this agent'
            const collect = (h: IR) => {
              if (h.k === 'fnref' || h.k === 'call') this.handlers.set(h.fn, agentName)
              else if (h.k === 'data') for (const r of prog.data[h.id].relocs) this.handlers.set(r.fn, agentName)
              children(h).forEach(collect)
            }
            ir.args.slice(5, 8).forEach(collect)
          }
        }
        children(ir).forEach(walk)
      }
      if (fn.body) walk(fn.body)
      this.info.set(fn, info)
    }
  }

  /** The functions an agent hands to its model: its tools, and the getters of its sub-agents. */
  agentTools(site: number): IRFunc[] {
    return this.prog.meta.agents[site].tools.map((t) => ('agent' in t ? this.prog.agentFns.get(t.agent)! : this.prog.toolFns[t.tool]))
  }

  /**
   * Everything reachable from `start`, with the path that led there.
   * `gated`: do not look inside guarded tools reached through an agent's tool
   * list — a human approves those calls, so what lies behind them is not
   * reachable unapproved.
   */
  reach(start: IRFunc[], gated: boolean): Map<IRFunc, IRFunc[]> {
    const seen = new Map<IRFunc, IRFunc[]>()
    const queue: IRFunc[] = []
    for (const fn of start) {
      seen.set(fn, [fn])
      queue.push(fn)
    }
    while (queue.length) {
      const fn = queue.shift()!
      const path = seen.get(fn)!
      const info = this.info.get(fn)!
      const visit = (next: IRFunc, viaAgent: boolean) => {
        if (seen.has(next)) return
        seen.set(next, [...path, next])
        if (gated && viaAgent && next.guarded) return
        queue.push(next)
      }
      for (const next of info.calls) visit(next, false)
      for (const site of info.sites) for (const next of this.agentTools(site)) visit(next, true)
      for (const next of info.approved) visit(next, true)
    }
    return seen
  }

  /** The sockets these functions open, sorted. */
  netUses(fns: Iterable<IRFunc>): string[] {
    const out = new Set<string>()
    for (const fn of fns) for (const n of this.info.get(fn)!.net) out.add(n)
    return [...out].sort()
  }

  /** The env() names these functions read, sorted; '*' (last) when one is computed at run time. */
  envNames(fns: Iterable<IRFunc>): string[] {
    const out = new Set<string>()
    for (const fn of fns) for (const n of this.info.get(fn)!.env) out.add(n)
    const names = [...out].filter((n) => n !== '*').sort()
    return out.has('*') ? [...names, '*'] : names
  }

  /**
   * What each tool fn (by meta.tools index) can do once called, guarded tools it can reach through an agent included (a
   * person may say yes), and whether it is or reaches a guarded tool: what its MCP annotations come from
   * (src/mcp-server.ts toolAnnotations).
   */
  toolCapabilities(): { capabilities: string[]; approves: boolean }[] {
    return this.prog.toolFns.map((fn) => {
      const reached = [...this.reach([fn], false).keys()]
      return { capabilities: this.capabilities(reached), approves: reached.some((f) => f.guarded) }
    })
  }

  /** What the API does for the model on behalf of this function: the server tools of the agents it makes, and those
   *  it gives a next question (\`A.with\`). The model reaches the network or runs code there, with no host call here. */
  hostedCaps(fn: IRFunc): string[] {
    const out: string[] = []
    for (const site of this.info.get(fn)!.sites) out.push(...(this.prog.meta.agents[site]?.serverCaps ?? []))
    out.push(...(this.prog.fnCaps?.get(fn) ?? []))
    return out
  }

  capabilities(fns: Iterable<IRFunc>): string[] {
    const out = new Set<string>()
    for (const fn of fns) {
      const info = this.info.get(fn)!
      for (const h of info.hosts) if (CAPABILITY[h]) out.add(CAPABILITY[h])
      // moving a robot is plain Tin (the built-in kinematic world, src/robot-prelude.ts): the world's step is the capability
      if (!fn.user && /^__robot_advance\b/.test(fn.name)) out.add('robot.move')
      for (const c of this.hostedCaps(fn)) out.add(c)
    }
    return [...out].sort()
  }

  /**
   * The rule: guarded code runs only after a person approves it.
   *
   * The one approved way into a `guarded tool fn` is an agent offering it to
   * its model: the agent loop asks first. So starting from everything that runs
   * without approval (`main`, and every unguarded tool an agent can call), no
   * ordinary call, function value or lambda may reach a guarded function.
   * Code reachable only from inside an approved guarded tool is not a root,
   * so it may call guarded tools freely.
   */
  /**
   * The outside code these functions reach, by import: `py "stats" (summarize, mean)`, `mcp "node srv.mjs" (add)`,
   * `js "./geometry.mjs" (hypot)`. A flat extern with several js imports is answered at run time by the one that
   * exports it, so it is listed as `js "./a.mjs" or "node:path"`.
   */
  outsideUses(fns: Iterable<IRFunc>): string[] {
    const imports = this.prog.meta.imports ?? []
    const by = new Map<string, Set<string>>()
    for (const fn of fns) {
      if (!this.info.get(fn)!.hosts.has('js_call')) continue
      const ext = this.prog.meta.externs?.find((x) => x.name === label(fn))
      if (!ext) continue
      const from = ext.module ?? (imports.length === 1 ? imports[0] : undefined)
      const flat = imports.filter((i) => !i.startsWith('py:')).map((i) => `"${i.replace(/^mcp:/, '').replace(/#.*$/, '')}"`)
      const key = !from ? `js ${flat.join(' or ')}` : from.startsWith('mcp:') ? `mcp "${from.slice(4).replace(/#.*$/, '')}"` : from.startsWith('py:') ? `py "${from.slice(3)}"` : `js "${from}"`
      if (!by.has(key)) by.set(key, new Set())
      by.get(key)!.add(ext.name)
    }
    return [...by.keys()].sort().map((k) => `${k} (${[...by.get(k)!].sort().join(', ')})`)
  }

  /** What answers an extern: JavaScript, an MCP server or Python (by its import). */
  outside(fn: IRFunc): string {
    const ext = this.prog.meta.externs?.find((x) => x.name === label(fn))
    const imports = this.prog.meta.imports ?? []
    const from = ext?.module ?? (imports.length === 1 ? imports[0] : undefined)
    return from?.startsWith('mcp:') ? `an MCP server (${from.slice(4)})` : from?.startsWith('py:') ? `Python (${from.slice(3)})` : 'JavaScript'
  }

  check(): void {
    // JavaScript can do anything on the machine, so a tool a model may call freely must not reach it
    for (const tool of this.prog.toolFns) {
      if (tool.guarded) continue
      for (const [fn, path] of this.reach([tool], true)) {
        if (!this.info.get(fn)!.hosts.has('js_call')) continue
        const names = path.map(label).filter((n, i, all) => n !== all[i - 1])
        const e = new TinError(`tool '${label(tool)}' can call ${this.outside(fn)} (an extern fn), which can do anything on this machine, without anyone approving it`, tool.span!, [
          `path: ${names.join(' → ')}`,
          `mark it \`guarded tool fn ${label(tool)}\` so a person approves each call`,
        ])
        e.fix = { span: { s: tool.span!.s, e: tool.span!.s }, text: 'guarded ', label: `mark ${label(tool)} as guarded` }
        throw e
      }
    }
    // an agent's `on` handlers run with what the model said, so they follow the same rule as a free tool
    for (const [handler, agent] of this.handlers) {
      for (const [fn, path] of this.reach([handler], true)) {
        if (fn.guarded || !this.info.get(fn)!.hosts.has('js_call')) continue
        const names = path.map(label).filter((n, i, all) => n !== all[i - 1])
        throw new TinError(`an 'on' handler of agent '${agent}' can call ${this.outside(fn)} (an extern fn), which can do anything on this machine, with model-controlled input and without anyone approving it`, handler.span ?? this.prog.agentFns.get(agent)?.span ?? fn.span ?? { s: 0, e: 0 }, [
          `path: ${names.join(' → ')}`,
          'move the JavaScript call into a `guarded tool fn` and give it to the agent, so a person approves each call',
        ])
      }
    }
    const roots = this.entryPoints()
    const path = new Map<IRFunc, IRFunc[]>()
    const queue: IRFunc[] = []
    for (const r of roots) {
      path.set(r, [r])
      queue.push(r)
    }
    while (queue.length) {
      const fn = queue.shift()!
      const info = this.info.get(fn)!
      for (const next of info.calls) {
        if (next.guarded) this.violation(path.get(fn)!, next)
        if (!path.has(next)) {
          path.set(next, [...path.get(fn)!, next])
          queue.push(next)
        }
      }
      for (const next of info.approved) {
        if (!path.has(next)) path.set(next, [...path.get(fn)!, next]) // approved: what lies behind is not reachable unasked
      }
      for (const site of info.sites) {
        for (const next of this.agentTools(site)) {
          if (next.guarded || path.has(next)) continue // offered to a model: the agent loop asks first
          path.set(next, [...path.get(fn)!, next])
          queue.push(next)
        }
      }
    }
    this.agentCycles()
  }

  /**
   * Every function of the program that something runs without asking a person, in one place. A new kind of export or
   * host callback belongs here, or a guarded tool can be reached through it:
   * - \`main\`, and every \`test\` block;
   * - every tool fn that is not guarded (a model, tin mcp or the host API calls it);
   * - every route and ws handler of a \`server\` (any request runs it; on a server nobody is there to ask);
   * - every top-level agent's getter (POST /agents/<Name>, /mcp and the host API build the agent first, which runs the
   *   program's code in its fields, and its \`on\` handlers are made there).
   * A guarded tool is not one: the way into it is an agent offering it or \`approve\`, and both ask.
   */
  entryPoints(): IRFunc[] {
    const fns = this.prog.funcs
    return [
      ...fns.filter((f) => f.exportName === 'main'),
      ...fns.filter((f) => f.exportName?.startsWith('test:')),
      ...this.prog.toolFns,
      ...fns.filter((f) => f.route),
      ...fns.filter((f) => f.name.startsWith('agent:')),
    ].filter((f) => f.body && !f.guarded)
  }

  /**
   * An agent answers one question at a time, so a question that comes back to its own agent (through a tool, a handler
   * or another agent) could never be answered: refused here when the code says so by name. (What the compiler cannot
   * see, an agent held in a value, the runtime refuses with a named error.) \`A.fresh()\` is another agent: bounded by
   * the depth limit, not an error. compiler/check.tin checkAgentCycles says the same.
   */
  agentCycles(): void {
    const { asks = [], agentRefs = [] } = this.prog
    if (!asks.length && !agentRefs.length) return
    interface Edge { to: string; at: Span; via: string; ask?: string }
    const edges = new Map<string, Edge[]>()
    for (const a of this.prog.meta.agents) {
      if (!a.name || a.voice) continue
      const out: Edge[] = agentRefs.filter((r) => r.from === a.name).map((r) => ({ to: r.to, at: r.at, via: `${r.to} is in ${a.name}'s tools` }))
      // what runs while a answers: its tool fns, its \`on\` handlers and its \`system:\`, and what they call
      const roots = [...a.tools.flatMap((t) => ('agent' in t ? [] : [this.prog.toolFns[t.tool]])), ...[...this.handlers, ...this.systems].filter(([, name]) => name === a.name).map(([fn]) => fn)]
      const seen = new Map<IRFunc, IRFunc[]>()
      for (const r of roots) seen.set(r, [r])
      for (const [fn, path] of seen) {
        for (const q of asks) {
          if (q.fn !== fn) continue
          const names = path.map(label).filter((n, i, all) => n !== all[i - 1])
          out.push({ to: q.agent, at: q.at, via: `${a.name} runs ${names.join(' → ')}, which asks ${q.agent}`, ask: q.as })
        }
        const info = this.info.get(fn)!
        // an agent's getter only makes it: what its tools and handlers ask is asked by its own questions
        for (const next of [...info.calls, ...info.approved]) if (!seen.has(next) && !next.name.startsWith('agent:')) seen.set(next, [...path, next])
      }
      edges.set(a.name, out)
    }
    const done = new Set<string>()
    const stack: string[] = []
    const taken: Edge[] = []
    const visit = (name: string): void => {
      stack.push(name)
      for (const e of edges.get(name) ?? []) {
        const back = stack.indexOf(e.to)
        if (back >= 0) this.cycle([...stack.slice(back), e.to], [...taken.slice(back), e])
        if (done.has(e.to)) continue
        taken.push(e)
        visit(e.to)
        taken.pop()
      }
      stack.pop()
      done.add(name)
    }
    for (const name of edges.keys()) if (!done.has(name)) visit(name)
  }

  cycle(names: string[], steps: { to: string; at: Span; via: string; ask?: string }[]): never {
    // the ask nearest the end of the circle is where one edit breaks it. No fix: a new conversation is another program,
    // and which question to move there is the writer's choice
    const asked = [...steps].reverse().find((s) => s.ask)
    const at = (asked ?? steps[steps.length - 1]).at
    const e = new TinError(`${names[0]} can be asked while it is answering (${names.join(' → ')}): that question could never be answered`, at, [
      ...steps.map((s) => s.via),
      asked ? `ask a separate conversation instead: \`${asked.ask}.fresh().ask(...)\`` : `take one of them out of the other's tools, or ask a \`.fresh()\` agent from a tool fn`,
    ])
    throw e
  }

  violation(trail: IRFunc[], target: IRFunc): never {
    const names = [...trail, target].map(label).filter((n, i, all) => n !== all[i - 1])
    const root = trail[0]
    // the use may be in a caller further up: `let f = nuke` in main reaches nuke through its $ref wrapper
    let site: Span | undefined
    for (let j = trail.length - 1; j >= 0 && !site; j--) site = this.prog.guardedSites?.get(`${trail[j].name}>${target.name}`)
    if (root.tool) {
      const e = new TinError(`tool '${label(root)}' can run '${label(target)}', which is guarded, without anyone approving it`, site ?? root.span!, [
        `path: ${names.join(' → ')}`,
        `mark it \`guarded tool fn ${label(root)}\` so the agent loop asks first`,
      ])
      e.fix = { span: { s: root.span!.s, e: root.span!.s }, text: 'guarded ', label: `mark ${label(root)} as guarded` }
      throw e
    }
    const span = site ?? [...trail].reverse().find((f) => f.span)?.span ?? { s: 0, e: 0 }
    throw new TinError(`'${label(target)}' is a guarded tool, and this call skips approval`, span, [
      `path: ${names.join(' → ')}`,
      'give the tool to an agent (the agent loop asks before it runs), or call it from another guarded tool fn',
      `or ask a person at this call: \`match approve ${label(target)}(...) { Ok(out) => ..., Err(why) => ... }\` (approve gives a Result: Err when denied)`,
    ])
  }

  /** A report of every agent and tool, for `tin caps`. */
  /**
   * Everything `main` reaches, the insides of guarded functions included (the report's `main` stops at them): what the
   * sandbox of agent-written code allows or refuses (src/action.ts). undefined: no main. compiler/caps.tin sandboxJson
   * answers the same for `tinc caps --sandbox`.
   */
  sandbox(): string[] | undefined {
    const main = this.prog.funcs.find((f) => f.exportName === 'main')
    return main && this.capabilities(this.reach([main], false).keys())
  }

  report(): CapsReport {
    const meta = this.prog.meta
    const toolReport = (fn: IRFunc) => {
      const reached = [...this.reach([fn], true).keys()]
      return { name: label(fn), guarded: !!fn.guarded, capabilities: this.capabilities(reached) }
    }
    const agents = meta.agents.map((a) => {
      const own = a.name && this.prog.agentFns.get(a.name)
      const reached = this.reach(this.agentTools(a.id), false)
      const handlers = own ? this.reach([own], true) : new Map<IRFunc, IRFunc[]>()
      const tools = [...reached.keys()].filter((f) => f.tool)
      return {
        name: a.name || `agent#${a.id}`,
        ...(a.voice ? { voice: true } : {}),
        tools: a.tools.map((t) => ('agent' in t ? { name: t.agent, agent: true, guarded: false } : { name: meta.tools[t.tool].name, agent: false, guarded: meta.tools[t.tool].guarded })),
        reaches: tools.map(label).sort(),
        unapproved: tools.filter((f) => !f.guarded).map(label).sort(),
        needsApproval: tools.filter((f) => f.guarded).map(label).sort(),
        capabilities: ['model', ...[...new Set([...this.capabilities([...reached.keys(), ...handlers.keys()]), ...(a.serverCaps ?? [])])].filter((c) => c !== 'model').sort()],
        ...withEnv(this.envNames([...reached.keys(), ...handlers.keys()])),
        ...withEnv(this.outsideUses([...reached.keys(), ...handlers.keys()]), 'outside'),
      }
    })
    const main = this.prog.funcs.find((f) => f.exportName === 'main')
    const mainReach = main ? [...this.reach([main], true).keys()] : []
    return { agents, tools: this.prog.toolFns.map(toolReport), ...(meta.robots?.length ? { robots: meta.robots } : {}), ...(main ? { main: this.capabilities(mainReach), ...withEnv(this.envNames(mainReach), 'mainEnv'), ...withEnv(this.netUses(mainReach), 'mainNet'), ...withEnv(this.outsideUses(mainReach), 'mainOutside') } : {}), ...(meta.embeds?.length ? { embeds: meta.embeds } : {}), ...(this.prog.grants?.length ? { grants: this.prog.grants } : {}) }
  }

  /**
   * fakeClock / advanceClock are for tests: from main or a tool, a fake clock would make every timestamp,
   * timeout and token expiry of a shipped program lie. Tests (and the dispatch main of tin test --target) may.
   */
  checkTestOnly(): void {
    // everything a shipped program runs: the entry points but the tests, and the guarded tools too (approved, they run)
    const roots = [...new Set([...this.entryPoints().filter((f) => !f.exportName?.startsWith('test:')), ...this.prog.toolFns])]
    for (const root of roots) {
      for (const [fn, path] of this.reach([root], false)) {
        const h = this.info.get(fn)!.hosts
        if (!h.has('clock_fake') && !h.has('clock_advance')) continue
        const names = path.map(label).filter((n, i, all) => n !== all[i - 1])
        const what = h.has('clock_fake') ? 'fakeClock' : 'advanceClock'
        // point at the program's own function that calls it
        const at = [...path].reverse().find((f) => f.user && f.span)?.span ?? root.span ?? { s: 0, e: 0 }
        throw new TinError(`${what} is for tests, and ${label(root)} reaches it: a fake clock in a running program makes every timestamp and timeout lie`, at, [
          `path: ${names.join(' → ')}`,
          'call it inside a `test "..." { }` block: tin test runs each test on its own instance, so the clock is the test\'s alone',
        ])
      }
    }
  }

  /** Who can reach the function called `name`? */
  whoReaches(name: string): { agents: string[]; functions: string[] } | undefined {
    const targets = this.prog.funcs.filter((f) => label(f) === name)
    if (!targets.length) return undefined
    const hits = (from: IRFunc[]) => {
      const reached = this.reach(from, false)
      return targets.some((t) => reached.has(t) && !from.includes(t))
    }
    return {
      agents: this.prog.meta.agents.filter((a) => hits(this.agentTools(a.id)) || this.agentTools(a.id).some((t) => targets.includes(t))).map((a) => a.name || `agent#${a.id}`),
      functions: this.prog.funcs.filter((f) => f.user && !targets.includes(f) && hits([f])).map(label),
    }
  }
}

export interface CapsReport {
  agents: { name: string; voice?: boolean; tools: { name: string; agent: boolean; guarded: boolean }[]; reaches: string[]; unapproved: string[]; needsApproval: string[]; capabilities: string[]; env?: string[]; outside?: string[] }[]
  tools: { name: string; guarded: boolean; capabilities: string[] }[]
  robots?: { name: string; id: string; joints: string[] }[]
  /** What main can do without anyone approving (agents' guarded tools excluded): output, net.fetch, fs.read, fs.write... */
  main?: string[]
  /** The variables main can read with env(): literal names sorted, then '*' when one is computed at run time. */
  mainEnv?: string[]
  /** Where main connects and listens: "connect host:port", "listen address:port" ('*' for a computed part). */
  mainNet?: string[]
  /** The outside code (extern fns) main reaches, by import: `py "stats" (mean, summarize)`. All of it is the capability js. */
  mainOutside?: string[]
  /** embed()/embedBytes() files: compiled into the program, so no capability reads them at run time */
  embeds?: { path: string; size: number; sha256: string }[]
  /** every `grants [...]` on a fn or an agent (src/grants.ts): who, and what it lists */
  grants?: { owner: string; text: string }[]
}

/** `env` (or `key`) only when something is read, so reports of programs that read none are unchanged. */
const withEnv = (names: string[], key = 'env') => (names.length ? { [key]: names } : {})

/** A, B (and a name computed at run time) */
const envLine = (names: string[]) => names.filter((n) => n !== '*').join(', ') + (names.includes('*') ? `${names.length > 1 ? ', and ' : ''}a name computed at run time` : '')

const label = (fn: IRFunc) => fn.label ?? fn.name.replace(/^agent:/, '').replace(/(\$fn\d+)+$/, '')

export function formatReport(r: CapsReport): string {
  const out: string[] = []
  for (const a of r.agents) {
    out.push(`${a.voice ? 'voice agent' : 'agent'} ${a.name}`)
    out.push(`  tools:           ${a.tools.map((t) => t.name + (t.agent ? ' (agent)' : t.guarded ? ' (guarded)' : '')).join(', ') || 'none'}`)
    out.push(`  can call freely: ${a.unapproved.join(', ') || 'nothing'}`)
    out.push(`  needs approval:  ${a.needsApproval.join(', ') || 'nothing'}${a.needsApproval.length ? `  (pre-approve: TIN_APPROVE=${a.needsApproval.join(',')})` : ''}`)
    out.push(`  capabilities:    ${a.capabilities.join(', ')}`)
    if (a.env) out.push(`  env:             ${envLine(a.env)}`)
    if (a.outside) out.push(`  outside code:    ${a.outside.join(', ')}`)
    out.push('')
  }
  if (r.tools.length) {
    out.push('tools')
    const width = Math.max(...r.tools.map((t) => t.name.length))
    for (const t of r.tools) out.push(`  ${t.name.padEnd(width)}  ${t.guarded ? 'guarded' : 'free   '}  ${t.capabilities.join(', ') || 'pure'}`)
    out.push('')
  }
  if (r.robots?.length) {
    out.push('robots')
    for (const b of r.robots) out.push(`  ${b.name} = ${b.id}  ${b.joints.length} joints: ${b.joints.join(', ')}`)
    out.push('  world:           built-in kinematic sim (no hardware); moving it is robot.move')
    out.push('  from a model:    only through arm.drive (every step refused outside the bounds, one approval per drive)')
    out.push('')
  }
  if (r.main?.length) out.push('main', `  capabilities:    ${r.main.join(', ')}`)
  if (r.main?.length && r.mainEnv) out.push(`  env:             ${envLine(r.mainEnv)}`)
  if (r.main?.length && r.mainNet) out.push(`  sockets:         ${r.mainNet.join(', ')}`)
  if (r.main?.length && r.mainOutside) out.push(`  outside code:    ${r.mainOutside.join(', ')}`)
  if (r.grants?.length) {
    if (out.length && out[out.length - 1] !== '') out.push('')
    out.push('grants (all each may reach, checked at compile time; paths, hosts, commands and names at run time too)')
    const w = Math.max(...r.grants.map((g) => g.owner.length))
    for (const g of r.grants) out.push(`  ${g.owner.padEnd(w)}  ${g.text}`)
  }
  if (r.embeds?.length) {
    if (out.length && out[out.length - 1] !== '') out.push('')
    out.push('embedded (compiled in, read by nothing at run time)')
    const w = Math.max(...r.embeds.map((x) => x.path.length))
    for (const x of r.embeds) out.push(`  ${x.path.padEnd(w)}  ${x.size} bytes  sha256 ${x.sha256}`)
  }
  return out.join('\n').trimEnd()
}
