// Runs a reference server snippet while the docs are built: compiles it, sends each request to its fetch handler
// (src/serve.ts, as under tin serve, without a socket) and returns what came back. Mock model only.
import { compile } from '../../../src/compiler.ts'
import { createHandler } from '../../../src/serve.ts'
import { standInModels } from '../../../src/stand-in.ts'

export interface Sent { path: string; headers?: Record<string, string> }

/** `GET <path>` for each: the request, the status, any set-cookie header and the body. */
export async function runServe(src: string, requests: Sent[]): Promise<string> {
  const handler = createHandler({ wasm: new WebAssembly.Module(compile(src, 'api.tin', { serve: true }).wasm as BufferSource), models: () => standInModels(), log: () => {} })
  const out: string[] = []
  for (const r of requests) {
    const res = await handler.fetch(new Request('http://localhost:8080' + r.path, { headers: r.headers }))
    const cookie = res.headers.get('set-cookie')
    out.push([`GET ${r.path}${Object.entries(r.headers ?? {}).map(([k, v]) => `   ${k}: ${v}`).join('')}`, `→ ${res.status}${cookie ? `   set-cookie: ${cookie}` : ''}`, (await res.text()).trimEnd()].join('\n'))
  }
  return out.join('\n\n')
}
