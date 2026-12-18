// Runs a WebSocket server example and its client for the reference (pages/ref/server.astro) and tests/ref-ws.test.ts:
// the server's handler (src/serve.ts, as under tin serve) listens on a free port of 127.0.0.1, the client program runs
// with that port written in place of 8080, and what the client printed must equal tests/expected/net-<client>.out.
// Mock model only. Node only (docs build and npm test).
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { compile } from '../../../src/compiler.ts'
import { instantiate } from '../../../src/runtime.ts'
import { createHandler } from '../../../src/serve.ts'
import { listen } from '../../../src/serve-node.ts'
import { standInModels } from '../../../src/stand-in.ts'
import { REPO } from './learn-run.ts'

/** `server` and `client` are names under examples/net/. Returns what the client printed. */
export async function runWs(server: string, client: string): Promise<string> {
  const read = (name: string) => readFileSync(resolve(REPO, 'examples/net', name + '.tin'), 'utf8')
  const handler = createHandler({ wasm: new WebAssembly.Module(compile(read(server)).wasm as BufferSource), models: () => standInModels(), log: () => {} })
  const { server: http, port } = await listen(() => handler, 0, '127.0.0.1')
  let out = ''
  try {
    const src = read(client).replaceAll('localhost:8080', `127.0.0.1:${port}`)
    await (await instantiate(compile(src).wasm, { write: (t) => (out += t) })).run()
  } finally {
    http.closeAllConnections?.()
    await new Promise<void>((done) => http.close(() => done()))
  }
  const file = resolve(REPO, 'tests/expected', `net-${client}.out`)
  if (process.env.TIN_UPDATE) writeFileSync(file, out)
  const expected = readFileSync(file, 'utf8')
  if (out !== expected) throw new Error(`examples/net/${client}.tin against ${server}.tin: output changed.\n--- expected ---\n${expected}\n--- actual ---\n${out}`)
  return out.trimEnd()
}
