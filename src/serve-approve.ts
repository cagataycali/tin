// Who says yes to a guarded tool call on a server (src/serve.ts createHandler: tin serve, the deploy targets, tin.ad).
// A server without JavaScript decides the same way, in the same words (src/wasi-endpoints.ts APPROVE_FNS).
// Each call is decided in this order:
//   1. TIN_APPROVE in the server's own environment (names or `all`, read as tin run reads it: src/approve-policy.ts).
//      A project's .env never sets it (src/dotenv.ts); a deployment's comes from the platform's secrets
//      (`tin secrets set TIN_APPROVE` on tin.ad, `wrangler secret put`, an env var or secret on Cloud Run).
//      It only says yes in advance: a tool it does not name goes on to 2, so `TIN_APPROVE=none` pre-approves nothing.
//   2. The request's channel, when it has one. An agent's WebSocket (text agents on /agents/<Name>/ws and `ws "/x" =
//      Agent`, voice agents on both) sends {"type":"approve","id","tool","input"} and waits for the client's
//      {"type":"approve","id","ok":true|false} (socketQuestions below). MCP asks by elicitation: the `mcp` channel below
//      is the seam for it.
//   3. Nobody: no. The tool result (what the model and the client see) and the log line say why, and what would ask.
// Decisions:
// - One question at a time per conversation: the runtime asks one question at a time per approve function (inTurn in
//   src/approve-policy.ts, the rule tin run follows), and every instance gets a function of its own.
// - A question waits at most approveTimeoutMs (ServeLimits); no answer is a no. While it waits, the request's own
//   clock (requestTimeoutMs) stands still: a person reading a question is not a runaway request.
// - A client that goes away answers no to its open question, and its conversation stops (the instance is stopped).
// - Whoever can reach the socket can say yes. That is the owner's choice of address (127.0.0.1 under tin serve, a
//   listed agent once deployed); TIN_APPROVE is for tools the owner would run for anyone who can reach the server, and
//   the server says which tools it pre-approves when it starts (a warning when tin serve listens beyond this machine).
// - A host that passes its own `approve` to createHandler decides every call itself (tests, a host with its own dialog).
// Browser-safe: no Node imports.

import { approvePolicy } from './approve-policy.ts'
import type { Approval, RuntimeOptions } from './runtime.ts'

/** Where a request can ask a person about a guarded call. */
export type ApprovalChannel =
  /** an agent's WebSocket: the question goes to the client, which answers on the same socket (src/serve.ts) */
  | { kind: 'socket'; where: string; ask(tool: string, input: unknown, signal: AbortSignal): Promise<boolean> }
  /**
   * MCP: the client is asked by elicitation. The /mcp handler gives one per tools/call when the client declared the
   * elicitation capability, as `fresh(env, events, undefined, undefined, { channel: { kind: 'mcp', where: '/mcp', ask } })`
   * with `ask = (tool, input, signal) => askByElicitation(...)`, and sets `mcpAsks` in createHandler so the reasons
   * given elsewhere name it. `ask` resolves true only for an accept that says yes; a decline, a cancel, a client that
   * cannot elicit and an aborted `signal` (the timeout, or the request given up) resolve false.
   */
  | { kind: 'mcp'; where: string; ask(tool: string, input: unknown, signal: AbortSignal): Promise<boolean> }
  /** nobody can be asked: `where` names the request ("a POST to /agents/Helper"), `ways` what would ask instead */
  | { kind: 'none'; where: string; ways?: string[] }

/** What one instance's questions go through, besides its channel. */
export interface Asks {
  channel: ApprovalChannel
  /** a question starts (true) or ends (false) waiting for a person: the request's clock stands still meanwhile */
  waiting?: (on: boolean) => void
  /** a call was denied, and why (a POST's reply lists them) */
  denied?: (tool: string, why: string) => void
}

/** "a", "a or b", "a, b, or c" */
export const orList = (xs: string[]) => (xs.length < 3 ? xs.join(' or ') : `${xs.slice(0, -1).join(', ')}, or ${xs.at(-1)}`)
const andList = (xs: string[]) => (xs.length < 3 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`)

/** Why nobody was asked about `tool` on a request with no channel: what the request was, and what would ask. */
export function nobodyToAsk(channel: { where: string; ways?: string[] }, tool: string): string {
  return `${channel.where} has no way to ask a person; ${orList([...(channel.ways ?? []), `set TIN_APPROVE=${tool} in the server's environment`])}`
}

/**
 * The approve function of one instance on a server. `env` reads the server's environment (the platform's, then the
 * host's own); `log` gets one line per decision. Questions on a channel time out after `timeoutMs`.
 */
export function serverApprove(env: (name: string) => string | undefined, asks: Asks, log: (line: string) => void, timeoutMs: number): NonNullable<RuntimeOptions['approve']> {
  const { channel } = asks
  return async (tool, input, context): Promise<Approval> => {
    if (approvePolicy(env('TIN_APPROVE'), tool) === true) {
      log(`approved guarded tool ${tool}: TIN_APPROVE`)
      return { ok: true, via: 'env' }
    }
    if (channel.kind === 'none') {
      const why = nobodyToAsk(channel, tool)
      log(`denied guarded tool ${tool}: ${why}`)
      asks.denied?.(tool, why)
      return { ok: false, why, via: 'none' }
    }
    // the channel's question is withdrawn when the time is up, or when nobody waits for the answer any more
    const ask = new AbortController()
    const secs = `${Math.round(timeoutMs / 100) / 10} s`
    let late = false
    const timer = setTimeout(() => ((late = true), ask.abort(`no answer within ${secs}: not approved`)), timeoutMs)
    const stopped = () => ask.abort('the conversation stopped')
    if (context?.signal.aborted) stopped()
    context?.signal.addEventListener('abort', stopped, { once: true })
    asks.waiting?.(true)
    try {
      const gone = new Promise<false>((resolve) => (ask.signal.aborted ? resolve(false) : ask.signal.addEventListener('abort', () => resolve(false), { once: true })))
      const ok = (await Promise.race([channel.ask(tool, input, ask.signal), gone])) === true && !ask.signal.aborted
      if (late) {
        const why = `nobody answered within ${secs}`
        log(`denied guarded tool ${tool}: ${why} over ${channel.where}`)
        asks.denied?.(tool, why)
        return { ok: false, why, via: channel.kind }
      }
      if (ask.signal.aborted) {
        log(`denied guarded tool ${tool}: the conversation on ${channel.where} stopped before an answer`)
        return { ok: false, via: channel.kind }
      }
      log(`${ok ? 'approved' : 'denied'} guarded tool ${tool}: ${ok ? 'yes' : 'no'} over ${channel.where}`)
      if (!ok) asks.denied?.(tool, 'the person said no')
      return { ok, via: channel.kind }
    } finally {
      clearTimeout(timer)
      context?.signal.removeEventListener('abort', stopped)
      asks.waiting?.(false)
    }
  }
}

/**
 * Approval questions on one agent WebSocket (`where`: its path). The server sends
 * {"type":"approve","id","tool","input"}; the client answers {"type":"approve","id","ok":true|false} on the same socket.
 * Ids are this socket's own ("a1", "a2", ...), so no other socket can answer them. A question that ends without an
 * answer (no answer in time, or the conversation stopped) is withdrawn with {"type":"approve_closed","id","message"},
 * so a client closes its dialog. The question goes out a turn after it is asked, so the call's own `tool` event (which
 * a voice session hands on a few promise hops later) comes first.
 */
export function socketQuestions(send: (event: unknown) => void, where: string) {
  let n = 0
  const open = new Map<string, (ok: boolean) => void>()
  const channel: ApprovalChannel = {
    kind: 'socket',
    where,
    ask: (tool, input, signal) =>
      new Promise<boolean>((resolve) => {
        const id = `a${++n}`
        let asked = false
        const end = (ok: boolean) => {
          if (!open.delete(id)) return
          signal.removeEventListener('abort', gone)
          clearTimeout(soon)
          resolve(ok)
        }
        const gone = () => {
          if (asked) send({ type: 'approve_closed', id, message: typeof signal.reason === 'string' ? signal.reason : 'the question was withdrawn' })
          end(false)
        }
        open.set(id, end)
        const soon = setTimeout(() => {
          asked = true
          send({ type: 'approve', id, tool, input })
        }, 0)
        if (signal.aborted) return gone()
        signal.addEventListener('abort', gone, { once: true })
      }),
  }
  return {
    channel,
    /** A client's {"type":"approve"} message: settles its question, or answers the error text (and nothing changes). */
    answer(m: Record<string, unknown>): string | undefined {
      const how = 'answer a question with {"type":"approve","id":"<its id>","ok":true} (or "ok":false)'
      if (typeof m.id !== 'string') return `${how}: "id" must be the question's id, a string`
      if (typeof m.ok !== 'boolean') return `${how}: "ok" must be true or false`
      const settle = open.get(m.id)
      if (!settle) return `no question with id ${JSON.stringify(m.id.slice(0, 40))} is open on this socket (answered already, withdrawn, or never asked here)`
      settle(m.ok)
      return undefined
    },
  }
}

/** 127.0.0.1 (any of 127/8), ::1 or localhost: only this machine reaches it. */
export const isLoopback = (host: string) => /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\])$/i.test(host.trim())

/**
 * What a server says when it starts, about the TIN_APPROVE it was given: which guarded tools run without asking (and
 * names in it that are none), and a warning when `host` (where tin serve listens) is not this machine alone.
 * Nothing when TIN_APPROVE is not set.
 */
export function approvalNote(guarded: string[], policy: string | undefined, host?: string): string[] {
  if (policy === undefined) return []
  const yes = guarded.filter((t) => approvePolicy(policy, t))
  const named = policy === 'all' ? [] : [...new Set(policy.split(',').map((n) => n.trim()).filter((n) => n && n !== 'none'))]
  const strangers = named.filter((n) => !guarded.includes(n))
  const not = strangers.length ? `; ${andList(strangers)} ${strangers.length === 1 ? 'is not a guarded tool' : 'are not guarded tools'} of this program` : ''
  if (!yes.length) return [`TIN_APPROVE=${policy}: no guarded tool runs without asking${guarded.length ? '' : ' (this program has none)'}${not}`]
  const lines = [`TIN_APPROVE=${policy}: ${andList(yes)} ${yes.length === 1 ? 'runs' : 'run'} without asking, for anyone who can reach this server${not}`]
  if (host !== undefined && !isLoopback(host)) lines.push(`warning: this server listens on ${host}, not only on this machine: anyone who can reach it can make ${andList(yes)} run with no person saying yes. Set TIN_APPROVE only for tools you would run for anyone who can reach the server.`)
  return lines
}
