// What the playground's worker gives a program that a computer would: the files it imports, a mesh and a server.
//   - imports: std/* modules, and the files beside the example the visitor opened (no packages)
//   - std/mesh: an in-memory mesh in this tab, with one peer that is a mock and says so. No network
//   - server: the program's handler (src/serve.ts, as under tin serve) answers requests typed into the page. No port
// No DOM and no Node: tests/play-host.test.ts runs it in Node.

import { bundleWith, type BundleHost } from '../../../src/bundle.ts'
import { memMesh, MemFabric } from '../../../src/mesh-host.ts'
import { createHandler, type HandlerOptions, type TinSocket } from '../../../src/serve.ts'
import type { Meta } from '../../../src/ir.ts'

/** `a/b/../c` → `a/c`; later absolute parts start over, as node:path resolve does. */
function resolveFrom(cwd: string, parts: string[]): string {
  let out: string[] = []
  for (const part of [cwd, ...parts]) {
    if (part.startsWith('/')) out = []
    for (const s of part.split('/')) if (s === '..') out.pop(); else if (s && s !== '.') out.push(s)
  }
  return '/' + out.join('/')
}

/** `src` and what it imports as one source. `files` are keyed by path from the examples folder; `dir` is the open one's. */
export function bundlePlay(file: string, src: string, dir = '', files: Record<string, string> = {}) {
  const host: BundleHost = {
    resolve: (...parts) => resolveFrom('/' + dir, parts),
    dirname: (p) => p.slice(0, p.lastIndexOf('/')) || '/',
    shown: (p) => p.slice(1),
    read: (p) => {
      const text = files[p.slice(1)]
      if (text === undefined) throw new Error('no such file')
      return text
    },
    packageImport: (_main, spec) => { throw new Error(`import "${spec}": a package needs tin add and the tin command line`) },
  }
  return bundleWith(host, file, src)
}

export const usesMesh = (src: string): boolean => /^import\s+"std\/mesh"/m.test(src)
export const MESH_NOTE = '[a mesh inside this tab, no network; the peer "mock-peer" is a mock]\n'
export function tabMesh() {
  const fabric = new MemFabric()
  fabric.serve('mock-peer', async (text) => `mock: mock-peer heard ${JSON.stringify(text)}`, { model: 'mock' })
  return memMesh(fabric)
}

/** A program to serve rather than run: it declares a server and has no main. */
export const isServer = (src: string): boolean => /^server\s+\w+/m.test(src) && !/^fn\s+main\s*\(/m.test(src)

export interface Endpoint { method: string; path: string; body: string }

export function endpoints(meta: Meta): Endpoint[] {
  const s = meta.server
  if (!s) return []
  const sample = (path: string) => path.replace(/[:*]\w+/g, '1')
  const voice = new Set(meta.agents.filter((a) => a.voice).map((a) => a.name))
  return [
    // sockets first: they are what a program with one is about. A voice socket carries audio, so it is not offered
    ...[...s.ws.filter((w) => !voice.has(w.agent)), ...(s.wsh ?? [])].map((w) => ({ method: 'WS', path: sample(w.path), body: 'hello' })),
    ...s.routes.map((r) => ({ method: r.method, path: sample(r.path), body: '' })),
    ...s.agents.filter((a) => !voice.has(a)).map((a) => ({ method: 'POST', path: `/agents/${a}`, body: '{"prompt": "hi"}' })),
    ...(s.tools.length ? [{ method: 'POST', path: '/mcp', body: '{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}' }] : []),
  ]
}

export type ServeEvent =
  | { type: 'response'; status: number; body: string }
  | { type: 'ws-message'; path: string; text: string }

/** The server of one run: requests and WebSocket messages in, `emit` for what comes back. */
export function serveInTab(options: HandlerOptions, emit: (e: ServeEvent) => void) {
  const log = options.log ?? (() => {})
  // the page shows each request and its answer itself: the server's own "GET /x 200 2ms" line would say it twice
  const handler = createHandler({ ...options, log: (line) => { if (!/^[A-Z]+ \S+ \d{3} \d+ms$/.test(line)) log(line) } })
  const sockets = new Map<string, TinSocket>()
  return {
    async request(method: string, path: string, body: string) {
      const url = 'http://localhost:8080' + (path.startsWith('/') ? path : '/' + path)
      const bare = method === 'GET' || method === 'HEAD'
      const res = await handler.fetch(new Request(url, { method, ...(bare || !body ? {} : { body, headers: { 'content-type': /^\s*[{[]/.test(body) ? 'application/json' : 'text/plain' } }) }))
      emit({ type: 'response', status: res.status, body: await res.text() })
    },
    /** Send `text` on the socket at `path`, opening it first. */
    message(path: string, text: string) {
      let conn = sockets.get(path)
      if (!conn) {
        const opened: TinSocket = {
          send: (data) => emit({ type: 'ws-message', path, text: typeof data === 'string' ? data : `(${data.byteLength} bytes)` }),
          close: (code = 1000, reason = '') => {
            if (sockets.get(path) !== opened) return
            sockets.delete(path)
            emit({ type: 'ws-message', path, text: `(closed ${code}${reason ? ' ' + reason : ''})` })
            opened.onclose?.(code, reason)
          },
        }
        sockets.set(path, (conn = opened))
        handler.socket(opened, new Request('http://localhost:8080' + path))
      }
      if (text) conn.onmessage?.(text)
    },
  }
}
