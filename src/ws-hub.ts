// The connections and topics of `ws "/p" { open/message/close }` routes, for every JS host
// (tin serve, the server target's node.js). Platform-neutral: it sees each client as a TinSocket. The Tin side
// (src/ws-handlers.ts __ws<i>) reaches it through the wsp_* imports (src/runtime.ts, RuntimeOptions.ws).
//
// Decisions:
// - Bounded both ways. Out: a client's queue is its socket's write buffer; a message that would take it past
//   maxBuffered is refused (send → Err) or, when published, skipped (onSlow: drop) or the client is closed with 1013
//   (onSlow: close). In: messages the handler has not taken yet are held up to maxBuffered bytes; past that the socket
//   is paused (TCP pushes back on the client) until the handler catches up. So memory per client is bounded.
// - close runs exactly once per connection: next() answers 0 once, then the code/reason the connection ended with
//   (the client's close frame, the code the server closed with, or 1006 when the TCP connection just went away).

import type { TinSocket } from './serve.ts'

export interface WsRoute {
  path: string
  params: string[]
  export: string
  maxMessage: number
  maxBuffered: number
  onSlow: 'drop' | 'close'
  idleMs: number
}

/** What the wsp_* imports call (one hub per server; handles are the peer ids). */
export interface WsHost {
  head(h: number): string
  next(h: number): number | Promise<number>
  data(h: number): string | Uint8Array
  code(h: number): number
  reason(h: number): string
  send(h: number, op: number, data: string | Uint8Array): string
  close(h: number, code: number, reason: string): void
  sub(h: number, topic: string, on: boolean): number
  pub(topic: string, op: number, data: string | Uint8Array, except: number): number
  buffered(h: number): number
  done(h: number): void
}

interface Peer {
  id: number
  sock: TinSocket
  route: WsRoute
  head: string
  inbox: (string | Uint8Array)[]
  inboxBytes: number
  paused: boolean
  current: string | Uint8Array
  wake?: () => void
  /** set once the connection has ended (code, reason known) */
  ended: boolean
  /** next() has answered 0 (the close handler is running) */
  told: boolean
  code: number
  reason: string
  topics: Set<string>
  dropped: number
  gen: number
}

/** per connection: topics, and bytes in a topic name (a client may choose them) */
const MAX_TOPICS = 256
const MAX_TOPIC = 256
const enc = new TextEncoder()
// (no Buffer: this file also runs in Workers)
const size = (d: string | Uint8Array) => (typeof d === 'string' ? (typeof Buffer !== 'undefined' ? Buffer.byteLength(d) : enc.encode(d).length) : d.length)

export class WsHub implements WsHost {
  private peers = new Map<number, Peer>()
  private topics = new Map<string, Set<Peer>>()
  private nextId = 1
  private lastSlowLog = new Map<number, number>()
  private log: (line: string) => void
  constructor(log: (line: string) => void = () => {}) {
    this.log = log
  }

  /** A client the platform accepted for route; its id is the handle __ws<i> gets. */
  attach(sock: TinSocket, route: WsRoute, request: { path: string; params: Record<string, string>; query: Record<string, string>; headers: Record<string, string> }, gen = 0): number {
    const id = this.nextId++
    const peer: Peer = { id, sock, route, head: JSON.stringify({ id, ...request }), inbox: [], inboxBytes: 0, paused: false, current: '', ended: false, told: false, code: 1006, reason: '', topics: new Set(), dropped: 0, gen }
    this.peers.set(id, peer)
    sock.onmessage = (m) => {
      const d = typeof m === 'string' ? m : m instanceof Uint8Array ? m : new Uint8Array(m)
      peer.inbox.push(d)
      peer.inboxBytes += size(d)
      if (peer.inboxBytes > route.maxBuffered && !peer.paused && sock.pause) (peer.paused = true, sock.pause())
      this.wake(peer)
    }
    sock.onclose = (code, reason) => {
      if (peer.ended) return
      peer.ended = true
      peer.code = code ?? 1006
      peer.reason = reason ?? ''
      this.unsubscribeAll(peer)
      this.wake(peer)
    }
    return id
  }

  /** Connections open now (tests, logs). */
  size(): number {
    return this.peers.size
  }

  /** End every connection (the instance running them panicked): 1011, as a crash. */
  failAll(reason: string, gen = 0, code = 1011): void {
    for (const p of [...this.peers.values()]) {
      if (p.gen !== gen) continue
      if (!p.ended) p.sock.close(code, reason.slice(0, 120))
      p.ended = true
      p.code = code
      p.reason = reason.slice(0, 120)
      this.unsubscribeAll(p)
      this.wake(p)
      this.peers.delete(p.id)
      this.lastSlowLog.delete(p.id)
    }
  }

  /** Connections of instance generation gen still open. */
  countGen(gen: number): number {
    let n = 0
    for (const p of this.peers.values()) if (p.gen === gen) n++
    return n
  }

  /** One connection's handler panicked: close it with 1011 and forget it (its close handler does not run). */
  fail(h: number, reason: string): void {
    const p = this.peers.get(h)
    if (!p) return
    if (!p.ended) p.sock.close(1011, reason.slice(0, 120))
    p.ended = true
    this.unsubscribeAll(p)
    this.peers.delete(h)
    this.lastSlowLog.delete(h)
  }

  /** Topics with at least one subscriber (tests). */
  topicCount(): number {
    return this.topics.size
  }

  private wake(p: Peer) {
    const w = p.wake
    p.wake = undefined
    w?.()
  }

  private unsubscribeAll(p: Peer) {
    for (const t of p.topics) {
      const s = this.topics.get(t)
      s?.delete(p)
      if (s && !s.size) this.topics.delete(t)
    }
    p.topics.clear()
  }

  head(h: number): string {
    return this.peers.get(h)?.head ?? '{}'
  }

  next(h: number): number | Promise<number> {
    const p = this.peers.get(h)
    if (!p || p.told) return 0
    const take = (): number => {
      if (p.inbox.length) {
        const d = p.inbox.shift()!
        p.inboxBytes -= size(d)
        if (p.paused && p.inboxBytes <= p.route.maxBuffered / 2) (p.paused = false, p.sock.resume?.())
        p.current = d
        return typeof d === 'string' ? 1 : 2
      }
      p.told = true
      return 0
    }
    if (p.inbox.length || p.ended) return take()
    return new Promise<number>((resolve) => (p.wake = () => resolve(take())))
  }

  data(h: number): string | Uint8Array {
    return this.peers.get(h)?.current ?? ''
  }

  code(h: number): number {
    return this.peers.get(h)?.code ?? 1006
  }

  reason(h: number): string {
    return this.peers.get(h)?.reason ?? ''
  }

  private room(p: Peer, n: number): boolean {
    return (p.sock.buffered?.() ?? 0) + n <= p.route.maxBuffered
  }

  send(h: number, op: number, data: string | Uint8Array): string {
    const p = this.peers.get(h)
    if (!p || p.ended) return 'the WebSocket is closed'
    const n = size(data)
    if (!this.room(p, n)) return `backpressure: ${p.sock.buffered?.() ?? 0} bytes already queued for this client (maxBuffered ${p.route.maxBuffered})`
    p.sock.send(op === 1 ? String(data) : typeof data === 'string' ? enc.encode(data) : data)
    return ''
  }

  close(h: number, code: number, reason: string): void {
    const p = this.peers.get(h)
    if (!p || p.ended) return
    p.sock.close(code, reason)
  }

  sub(h: number, topic: string, on: boolean): number {
    const p = this.peers.get(h)
    if (!p || p.ended) return 0
    if (on) {
      if (size(topic) > MAX_TOPIC || (!p.topics.has(topic) && p.topics.size >= MAX_TOPICS)) return -1
      p.topics.add(topic)
      let s = this.topics.get(topic)
      if (!s) this.topics.set(topic, (s = new Set()))
      s.add(p)
    } else {
      p.topics.delete(topic)
      const s = this.topics.get(topic)
      s?.delete(p)
      if (s && !s.size) this.topics.delete(topic)
    }
    return p.topics.size
  }

  pub(topic: string, op: number, data: string | Uint8Array, except: number): number {
    const s = this.topics.get(topic)
    if (!s) return 0
    const n = size(data)
    const out = op === 1 ? String(data) : typeof data === 'string' ? enc.encode(data) : data
    let queued = 0
    for (const p of [...s]) {
      if (p.id === except || p.ended) continue
      if (!this.room(p, n)) {
        if (p.route.onSlow === 'close') p.sock.close(1013, 'slow consumer')
        else {
          p.dropped++
          const now = Date.now()
          if ((this.lastSlowLog.get(p.id) ?? 0) < now - 60_000) {
            this.lastSlowLog.set(p.id, now)
            this.log(`ws ${p.route.path}: client ${p.id} is slow (${p.sock.buffered?.() ?? 0} bytes queued); dropped ${p.dropped} published message${p.dropped === 1 ? '' : 's'} so far`)
          }
        }
        continue
      }
      p.sock.send(out)
      queued++
    }
    return queued
  }

  buffered(h: number): number {
    return this.peers.get(h)?.sock.buffered?.() ?? 0
  }

  done(h: number): void {
    const p = this.peers.get(h)
    if (!p) return
    if (!p.ended) p.sock.close(1000, '')
    this.unsubscribeAll(p)
    this.peers.delete(h)
    this.lastSlowLog.delete(h)
  }
}
