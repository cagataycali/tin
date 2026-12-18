// `tin build --target <platform>`: compile, check the target, write a self-contained dist/ (Node only).
//
// Decisions:
// - dist/ is self-contained: the Tin runtime is copied in as plain JavaScript (dist/tin/*.js, the
//   import closure of runtime.ts + env-models.ts with types stripped), so a Deploy button, a
//   container or `wrangler deploy` needs nothing from this repo and no bundler. All of it is
//   browser/worker-safe (no Node built-ins).
// - Until the `server` decl lands (SERVE lane), the server build is a stand-in that already follows
//   contract v1: `createHandler({ wasm, manifest, env })`, worker.js / node.js entries and manifest/1.
//   It serves GET / (runs `main` in a fresh instance per request and returns its output), GET /healthz
//   and GET /.tin/manifest. `serverBuild` is the one seam SERVE replaces.
// - The target check runs before anything is written, and every failure is printed like a compile error.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripTypeScriptTypes } from 'node:module'
import { compile } from './compiler.ts'
import type { CompileResult } from './compiler.ts'
import { bundle } from './modules.ts'
import { tokenize } from './lexer.ts'
import { checkTarget, secretsForModel } from './deploy.ts'
import type { Manifest, ManifestAgent, ManifestRoute, ManifestSecret, Target, TargetError } from './deploy.ts'
import { implicitServer } from './serve.ts'
import { noEndpointsNote } from './server-check.ts'
import { adapterFiles, baseDir } from './deploy-adapters.ts'
import type { OutFile, RepoRef } from './deploy-adapters.ts'
import { providerInfo } from './provider-info.ts'
import { modelsWasm } from './tin-models.ts'

// bin/tin runs stripped copies from dist/js/ (bin/load.mjs); the TypeScript sources are in src/
const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = existsSync(join(HERE, 'runtime.ts')) ? HERE : join(HERE, '..', '..', 'src')
const VERSION = '0.1.0'

/** Every relative module runtime.ts and env-models.ts load, as stripped JavaScript under tin/. */
export function runtimeFiles(): OutFile[] {
  const seen = new Set<string>()
  const queue = ['runtime.ts', 'env-models.ts', 'serve.ts', 'serve-node.ts']
  const out: OutFile[] = []
  while (queue.length) {
    const f = queue.pop()!
    if (seen.has(f)) continue
    seen.add(f)
    const ts = readFileSync(join(SRC, f), 'utf8')
    for (const m of ts.matchAll(/^import (?!type )[^'"]*from '\.\/([^']+)'/gm)) queue.push(m[1])
    const warn = process.emitWarning
    process.emitWarning = () => {}
    let js: string
    try {
      js = stripTypeScriptTypes(ts, { mode: 'strip' })
    } finally {
      process.emitWarning = warn
    }
    out.push({ path: `tin/${f.replace(/\.ts$/, '.js')}`, content: js.replace(/((?:from|import)\s*\(?\s*['"]\.{1,2}\/[^'"]*)\.ts(['"])/g, '$1.js$2') })
  }
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

export interface ServerBuild {
  wasm: Uint8Array
  /** said at build time when agents have no endpoint (src/server-check.ts) */
  note?: string
  manifest: Manifest
  files: OutFile[]
}

/** The server build (contract v1 shape). A program with a `server` declaration, or with agents, is
 *  served by src/serve.ts (routes, agent endpoints with SSE, /mcp, /healthz); a program with only
 *  `fn main()` (and every --target pages build) runs main per request. */
export function serverBuild(file: string, src: string, o: { mainOnly?: boolean } = {}): ServerBuild {
  const joined = bundle(file, src)
  const toks = tokenize(joined.src)
  const compiled: CompileResult = compile(joined.src, file, { segments: joined.segments, serve: !o.mainOnly, deployed: true })
  const meta = compiled.meta
  const served = !o.mainOnly && (!!meta.server || meta.agents.length > 0)
  // model strings from the tokens, so a model named in a comment is not a secret the program needs;
  // each one belongs to the agent declared before it
  const modelOf = new Map<string, string>()
  const models: string[] = []
  let agent = ''
  toks.forEach((t, i) => {
    if (t.text === 'agent' && toks[i + 1]?.kind === 'ident') agent = toks[i + 1].text
    if (t.kind === 'ident' && t.text === 'model' && toks[i + 1]?.text === ':' && toks[i + 2]?.kind === 'str' && toks[i + 2].parts?.length === 1 && typeof toks[i + 2].parts![0] === 'string') {
      const m = toks[i + 2].parts![0] as string
      models.push(m)
      if (agent && !modelOf.has(agent)) modelOf.set(agent, m)
    }
  })
  const server = served ? meta.server ?? implicitServer(meta) : undefined
  const exposed = server ? meta.agents.filter((a) => server.agents.includes(a.name)) : []
  // and the agents a ws route reaches at its own path
  const reached = server ? meta.agents.filter((a) => server.agents.includes(a.name) || server.ws.some((w) => w.agent === a.name)) : []
  const unlisted = server ? meta.agents.map((a) => a.name).filter((n) => n && !server.agents.includes(n)) : []
  // only the models of agents a request can reach are secrets the deployment needs; a main-only program needs all
  const needed = server && !server.routes.length && !server.ws.length && !server.wsh?.length && !server.tools.length ? exposed.map((a) => modelOf.get(a.name) ?? '').filter(Boolean) : models
  const secrets: ManifestSecret[] = []
  for (const model of needed) {
    for (const name of secretsForModel(model)) {
      if (secrets.some((s) => s.name === name)) continue
      const p = providerInfo.find((x) => x.env[0] === name)
      secrets.push({ name, for: p?.prefix || 'model', required: true, ...(name === 'AWS_BEARER_TOKEN_BEDROCK' ? { or: [['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']] } : {}) })
    }
  }
  // main.tin is named after its project folder (tin new hello → tin-hello, not tin-main)
  const stem = basename(file).replace(/\.tin$/, '')
  const name = stem === 'main' ? basename(dirname(resolve(file))) : stem
  const routes: ManifestRoute[] = server
    ? [
        ...server.routes.map((r): ManifestRoute => ({ method: r.method, path: r.path, kind: 'http', handler: r.export })),
        ...exposed.filter((a) => !a.voice).map((a): ManifestRoute => ({ method: 'POST', path: `/agents/${a.name}`, kind: 'agent', agent: a.name, stream: 'sse' })),
        ...server.ws.map((w): ManifestRoute => ({ method: 'GET', path: w.path, kind: 'ws', agent: w.agent, voice: !!meta.agents.find((a) => a.name === w.agent)?.voice })),
        ...(server.wsh ?? []).map((w): ManifestRoute => ({ method: 'GET', path: w.path, kind: 'ws', handler: w.export, handlers: true })),
        ...(exposed.some((a) => !a.voice) || server.tools.length ? [{ method: 'POST', path: '/mcp', kind: 'mcp' } as ManifestRoute] : []),
      ]
    : [{ method: 'GET', path: '/', kind: 'http', handler: 'main' }]
  const agents: ManifestAgent[] = reached.map((a) => {
    const model = modelOf.get(a.name) ?? ''
    return {
      name: a.name, description: a.description, voice: !!a.voice, model, provider: model.includes(':') ? model.slice(0, model.indexOf(':')) : model.startsWith('claude') ? 'anthropic' : model,
      tools: a.tools.map((t) => ('agent' in t ? t.agent : meta.tools[t.tool].name)), guarded: a.tools.flatMap((t) => ('tool' in t && meta.tools[t.tool].guarded ? [meta.tools[t.tool].name] : [])),
      endpoints: a.voice || !server!.agents.includes(a.name) ? {} : { http: `/agents/${a.name}`, mcp: '/mcp' },
    }
  })
  const manifest: Manifest = {
    tin: 'manifest/1',
    name,
    source: basename(file),
    compiler: `tin ${VERSION}`,
    files: { wasm: 'app.wasm', server: 'server.js', worker: 'worker.js', node: 'node.js' },
    server: server ? { name: server.name, declared: !!meta.server && !meta.server.implicit, port: server.port ?? 8080 } : { name: 'main', declared: false, port: 8080 },
    routes,
    agents,
    ...(unlisted.length ? { unlisted } : {}),
    capabilities: { granted: server?.grants ?? [], used: models.length ? ['model', 'output'] : ['output'] },
    secrets,
    env: [],
    needs: {
      listen: true, http: true, sse: routes.some((r) => r.stream === 'sse'), ws: routes.some((r) => r.kind === 'ws'), voice: routes.some((r) => r.voice), mcp: routes.some((r) => r.kind === 'mcp'),
      jspi: true, fetch: models.some((m) => m !== 'mock'),
      codegen: meta.agents.some((a) => a.code), node: !!meta.imports?.length || models.some((m) => m.startsWith('bedrock-sonic:')), tcp: false,
      py: toks.some((t, i) => t.text === 'import' && toks[i + 1]?.text === 'py'),
    },
    limits: { maxBodyBytes: 1 << 20, requestTimeoutMs: 120000, maxConcurrent: 64, memoryPages: 1024 },
  }
  return { wasm: compiled.wasm, note: noEndpointsNote(meta), manifest, files: [...(server ? SERVED : STAND_IN), ...runtimeFiles()] }
}

function pagesBuild(file: string, src: string, server: typeof serverBuild): ServerBuild {
  const asServer = server(file, src)
  return asServer.manifest.server.declared ? asServer : serverBuild(file, src, { mainOnly: true })
}

// served by src/serve.ts (copied into tin/ with the runtime); the entries are the same as the stand-in's
const SERVED: OutFile[] = []

const STAND_IN: OutFile[] = [
  { path: 'package.json', content: '{ "private": true, "type": "module" }\n' },
  {
    path: 'server.js',
    content: `// Stand-in Tin server (tin build, deploy lane), contract v1: createHandler({ wasm, manifest, env }).
// GET / runs main() in a fresh instance per request and returns what it printed. A panic fails only
// that request. Replaced by the real server build when the \`server\` declaration lands.
import { instantiate, describeError } from './tin/runtime.js'
import { envModels } from './tin/env-models.js'

export function createHandler({ wasm, manifest, env }) {
  const read = (name, platform) => platform?.[name] ?? (typeof env === 'function' ? env(name) : env?.[name])
  return {
    async fetch(req, platformEnv) {
      const url = new URL(req.url)
      if (url.pathname === '/healthz') return Response.json({ ok: true })
      if (url.pathname === '/.tin/manifest') return Response.json({ name: manifest.name, routes: manifest.routes, agents: manifest.agents, compiler: manifest.compiler })
      if (url.pathname !== '/' || (req.method !== 'GET' && req.method !== 'HEAD')) return new Response('not found\\n', { status: 404 })
      const lookup = (name) => read(name, platformEnv)
      let out = ''
      try {
        const instance = await instantiate(wasm, { write: (t) => (out += t), env: lookup, models: envModels(lookup), approve: async () => false })
        await instance.run()
        return new Response(out, { headers: { 'content-type': 'text/plain; charset=utf-8' } })
      } catch (e) {
        console.error(describeError(e))
        return new Response('500: the program failed on this request\\n', { status: 500 })
      }
    },
  }
}
`,
  },
  {
    path: 'worker.js',
    content: `// Workers entry (Cloudflare and other Workers-shaped hosts): the wasm arrives compiled, as Workers require.
import wasm from './app.wasm'
import manifest from './manifest.json'
import { createHandler } from './server.js'

let handler
export default {
  fetch(req, env, ctx) {
    handler ??= createHandler({ wasm, manifest, env: {} })
    return handler.fetch(req, env, ctx)
  },
}
`,
  },
  {
    path: 'node.js',
    content: `// Node entry: node node.js listens on $PORT (containers, tin serve). One compiled module per process.
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { createHandler } from './server.js'

const read = (f) => readFileSync(new URL('./' + f, import.meta.url))
const manifest = JSON.parse(read('manifest.json'))
const handler = createHandler({ wasm: new WebAssembly.Module(read(manifest.files.wasm)), manifest, env: (n) => process.env[n] })
const port = Number(process.env.PORT || manifest.server.port)

createServer(async (req, res) => {
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v)
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Readable.toWeb(req)
  const r = await handler.fetch(new Request(\`http://\${req.headers.host ?? 'localhost'}\${req.url}\`, { method: req.method, headers, body, duplex: 'half' }))
  res.writeHead(r.status, Object.fromEntries(r.headers))
  if (r.body) for await (const chunk of r.body) res.write(chunk)
  res.end()
}).listen(port, () => console.log(\`\${manifest.name} listening on http://localhost:\${port}\`))
`,
  },
]

/** A Workers entry imports tin/std-models.wasm (Workers may not compile wasm from bytes); write it next to the runtime. */
function writeModels(dir: string, base: string, files: OutFile[]): string[] {
  if (!files.some((f) => f.path === base + 'tin/tin-models.js')) return []
  writeFileSync(join(dir, base + 'tin/std-models.wasm'), modelsWasm(compile))
  return [base + 'tin/std-models.wasm']
}

export type BuildResult = { ok: true; dir: string; manifest: Manifest; files: string[]; note?: string } | { ok: false; errors: TargetError[] }

/** Build for a target into `dir` (wiped first). Target errors come back before anything is written. */
export function buildTarget(file: string, src: string, target: Target, dir: string, server = serverBuild, repo?: RepoRef): BuildResult {
  // a page runs main(); a file that declares a server is built as one so the pages check refuses it
  const b = target === 'pages' ? pagesBuild(file, src, server) : server(file, src)
  const errors = checkTarget(b.manifest, target)
  if (errors.length) return { ok: false, errors }
  rmSync(dir, { recursive: true, force: true })
  // adapters win over the server build's files of the same path (package.json)
  const base = baseDir(target)
  // a page needs the runtime and the module, not the server entries
  const own = target === 'pages' ? b.files.filter((f) => f.path.startsWith('tin/')) : b.files
  const files = [...new Map([...own.map((f) => ({ ...f, path: base + f.path })), ...adapterFiles(b.manifest, target, repo)].map((f) => [f.path, f])).values()]
  for (const f of files) {
    mkdirSync(dirname(join(dir, f.path)), { recursive: true })
    writeFileSync(join(dir, f.path), f.content)
  }
  writeFileSync(join(dir, base + b.manifest.files.wasm), b.wasm)
  const extra = writeModels(dir, base, files)
  return { ok: true, note: b.note, dir, manifest: JSON.parse(readFileSync(join(dir, base + 'manifest.json'), 'utf8')), files: [base + b.manifest.files.wasm, ...extra, ...files.map((f) => f.path)] }
}

SERVED.push(
  { path: 'package.json', content: STAND_IN[0].content },
  {
    path: 'server.js',
    content: `// The Tin server for this build: createHandler({ wasm, env }) from src/serve.ts (contract v1).
// Routes, POST /agents/<Name> (JSON or SSE), GET /agents/<Name>, POST /mcp, GET / (an index), GET /healthz.
// A fresh instance per request; secrets come from the platform's environment at run time.
export { createHandler } from './tin/serve.js'
`,
  },
  {
    path: 'worker.js',
    content: `// Workers entry (Cloudflare and other Workers-shaped hosts): the wasm arrives compiled, as Workers require.
// A WebSocket upgrade to an agent (/agents/<Name>/ws, a ws route) is accepted with a WebSocketPair.
import wasm from './app.wasm'
import models from './tin/std-models.wasm'
import manifest from './manifest.json'
import { createHandler } from './server.js'
import { useModelsModule } from './tin/tin-models.js'

// the model providers written in Tin arrive compiled too
useModelsModule(models)
let handler
export default {
  fetch(req, env, ctx) {
    handler ??= createHandler({ wasm, manifest, env: {} })
    if (handler.wants(req)) {
      const [client, server] = Object.values(new WebSocketPair())
      server.accept()
      const conn = { send: (d) => server.send(d), close: (c, r) => server.close(c, r) }
      // binary arrives as a Blob on Workers: read it in order, so {"type":"end"} cannot pass the audio before it
      let order = Promise.resolve()
      server.addEventListener('message', (e) => (order = order.then(async () => conn.onmessage?.(typeof e.data === 'string' || e.data instanceof ArrayBuffer ? e.data : new Uint8Array(await e.data.arrayBuffer())))))
      server.addEventListener('close', () => conn.onclose?.())
      handler.socket(conn, req, env)
      return new Response(null, { status: 101, webSocket: client })
    }
    return handler.fetch(req, env, ctx)
  },
}
`,
  },
  {
    path: 'node.js',
    content: `// Node entry: node node.js listens on $PORT (containers). HTTP and WebSocket, one compiled module per process.
import { readFileSync } from 'node:fs'
import { createHandler } from './server.js'
import { listen } from './tin/serve-node.js'

const read = (f) => readFileSync(new URL('./' + f, import.meta.url))
const manifest = JSON.parse(read('manifest.json'))
// the bytes too: plain routes reuse zeroed wasm memories (src/serve-pool.ts), each request still a fresh instance
const wasmBytes = read(manifest.files.wasm)
const handler = createHandler({ wasm: new WebAssembly.Module(wasmBytes), wasmBytes, manifest, env: (n) => process.env[n] })
const port = Number(process.env.PORT || manifest.server.port)
listen(() => handler, port, '0.0.0.0').then(() => console.log(\`\${manifest.name} listening on http://localhost:\${port}\`))
`,
  },
)

/** A deployed server nobody can ask anything: it has no route and lists no agent. `tin build` writes it and says so
 *  in one line (src/server-check.ts noEndpointsNote); `tin deploy`, to a platform or to tin.ad, refuses to upload it. */
export function noEndpoints(m: Manifest): TargetError | undefined {
  if (m.routes.length || !m.unlisted?.length) return undefined
  const server = m.server.declared ? `add \`agents: [${m.unlisted.join(', ')}]\` to server ${m.server.name}` : `add a server that lists them: \`server App grants [net.listen, model] { agents: [${m.unlisted.join(', ')}] }\``
  return { code: 'target-agents', message: 'this build answers nothing: a build gives endpoints only to the agents a server lists in `agents: [...]` (tin serve gives them to every agent)', fix: `${server} (list only the agents anyone who can reach the server may ask)` }
}

/** `tin build --target server`: the contract-v1 folder (app.wasm, server.js, worker.js, node.js, manifest.json, tin/)
 *  with no platform files, for hosts Tin has no adapter for. Nothing is checked against a platform. */
export function buildServerDir(file: string, src: string, dir: string): { dir: string; manifest: Manifest; files: string[]; note?: string } {
  const b = serverBuild(file, src)
  rmSync(dir, { recursive: true, force: true })
  const files = [...b.files, { path: 'manifest.json', content: JSON.stringify(b.manifest, null, 2) + '\n' }]
  for (const f of files) {
    mkdirSync(dirname(join(dir, f.path)), { recursive: true })
    writeFileSync(join(dir, f.path), f.content)
  }
  writeFileSync(join(dir, b.manifest.files.wasm), b.wasm)
  const extra = writeModels(dir, '', files)
  return { dir, note: b.note, manifest: b.manifest, files: [b.manifest.files.wasm, ...extra, ...files.map((f) => f.path)] }
}
