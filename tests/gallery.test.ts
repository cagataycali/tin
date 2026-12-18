// The gallery (examples/gallery/): real programs, one per file, each run here offline and checked against
// tests/expected/gallery-<name>.out. They use the conventions of the learn chapters (docs/src/lib/learn-run.ts):
//   name.tin          run like `tin run`; name.in next to it is stdin, one line per input()
//   name.serve.tin    a server: each request in name.serve.requests (`METHOD /path [body]`, then indented
//                     `header: value` lines) is sent to it, the replies are the output; name.serve.env holds
//                     NAME=value lines (test-only secrets) for env()
//   name.ws.tin       a server with WebSocket routes, served on a free port: name.ws.script drives named clients
//                     (`ada open /path`, `ada send text`, `ada close`, or an HTTP `POST /path body`); after each line
//                     what every client received is the output
//   name.http         the outside web for a program that calls http()/fetch(): `METHOD url -> status body` lines,
//                     answered in order for each matching request (the last one repeats); every call is printed
//                     (not when a tape replays them: the tape holds the web's answers too)
//   (a program that imports std/sqlite or a file of its own (import "./lib/x.tin") runs here too, from the disk)
//   // run: --spans   prints the program's OpenTelemetry spans after its output (ids, timings and the mock's call ids taken out)
//   name.mesh.tin     runs on an in-memory mesh (src/mesh-host.ts MemFabric): what it publishes, it can subscribe to
//   // run: --replay tests/tapes/gallery-<name>.json   on the first line: the model side replays a tape
// The README lists every program. Write the expected files on purpose with:
//   GALLERY_UPDATE=1 node --test tests/gallery.test.ts

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runSnippet } from '../docs/src/lib/learn-run.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dir = join(root, 'examples/gallery')
const update = !!process.env.GALLERY_UPDATE
const names = readdirSync(dir).filter((f) => f.endsWith('.tin')).sort().map((f) => f.replace(/\.tin$/, ''))

// runSnippet resolves a snippet's side files (.requests, .in, js imports) under examples/learn/,
// so a gallery program is named from there.
const snippet = (name: string) => `../gallery/${name}`
const expectedPath = (name: string) => join(root, 'tests/expected', `gallery-${name}.out`)

/** The stand-in web of name.http: `METHOD urlprefix -> status body` lines, answered in order (the last one repeats). */
function standInWeb(name: string, log: (line: string) => void): typeof fetch {
  const httpFile = join(dir, name.replace(/\.mesh$/, '') + '.http')
  const answers: { method: string; url: string; status: number; body: string; used: boolean }[] = []
  if (existsSync(httpFile)) for (const l of readFileSync(httpFile, 'utf8').split('\n')) {
    const m = /^(\w+) (\S+) -> (\d+)(?: (.*))?$/.exec(l)
    if (m) answers.push({ method: m[1], url: m[2], status: +m[3], body: m[4] ?? '', used: false })
  }
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input), method = (init?.method ?? 'GET').toUpperCase()
    const body = init?.body ? new TextDecoder().decode(init.body instanceof Uint8Array ? init.body : new TextEncoder().encode(String(init.body))) : ''
    const mine = answers.filter((a) => a.method === method && url.startsWith(a.url))
    const a = mine.find((x) => !x.used) ?? mine[mine.length - 1]
    if (!a) throw new Error(`gallery: ${name} called ${method} ${url}, which ${name}.http does not answer`)
    a.used = true
    log(`  [http] ${method} ${url}${body ? ' ' + body : ''} -> ${a.status}\n`)
    return new Response(a.status === 204 ? null : a.body, { status: a.status, headers: { 'content-type': a.body.startsWith('{') ? 'application/json' : 'text/plain' } })
  }) as typeof fetch
}

/** Sends a `.serve` program its requests (with headers, and env from name.env) and returns the transcript. */
async function runServe(name: string): Promise<string> {
  const { bundle } = await import('../src/modules.ts')
  const { compile } = await import('../src/compiler.ts')
  const { createHandler } = await import('../src/serve.ts')
  const { loadImports } = await import('../src/interop.ts')
  const file = join(dir, name + '.tin')
  const j = bundle(file, readFileSync(file, 'utf8'))
  const c = compile(j.src, file, { segments: j.segments, serve: true })
  const envFile = join(dir, name + '.env')
  const env: Record<string, string> = {}
  if (existsSync(envFile)) for (const l of readFileSync(envFile, 'utf8').split('\n')) { const m = /^(\w+)=(.*)$/.exec(l); if (m) env[m[1]] = m[2] }
  // a test-only file named in name.env under the temp dir (a database) starts empty on every run
  const { rmSync } = await import('node:fs')
  for (const v of Object.values(env)) if (v.startsWith('/tmp/tin-gallery-')) rmSync(v, { force: true })
  let out = ''
  const { nodeFs } = await import('../src/fs-node.ts')
  const h = createHandler({ wasm: new WebAssembly.Module(c.wasm as BufferSource), env, fs: nodeFs, runtime: { externs: await loadImports(c.meta, file), compile, fetch: standInWeb(name, (l) => (out += l)) }, log: (l) => void (/^[A-Z]+ \S+ \d{3} \d+ms$/.test(l) || (out += l + '\n')) })
  const reqs: { method: string; path: string; body?: string; headers: Record<string, string> }[] = []
  for (const line of readFileSync(join(dir, name + '.requests'), 'utf8').split('\n')) {
    if (!line.trim()) continue
    const hd = /^\s+([\w-]+):\s*(.*)$/.exec(line)
    const m = /^(GET|POST|PUT|PATCH|DELETE) (\S+)(?: (.*))?$/.exec(line)
    if (hd && reqs.length) reqs[reqs.length - 1].headers[hd[1].toLowerCase()] = hd[2]
    else if (m) reqs.push({ method: m[1], path: m[2], body: m[3], headers: {} })
    else throw new Error(`${name}.requests: '${line}' is not 'METHOD /path [body]' or an indented 'header: value'`)
  }
  for (const r of reqs) {
    const hs = Object.keys(r.headers).length ? ` (${Object.keys(r.headers).join(', ')})` : ''
    out += `${r.method} ${r.path}${r.body ? ` '${r.body}'` : ''}${hs}\n`
    const res = await h.fetch(new Request('http://localhost:8080' + r.path, { method: r.method, body: r.body, headers: r.headers }))
    const loc = res.headers.get('location')
    out += `→ ${res.status}${loc ? ` location: ${loc}` : ''}\n${(await res.text()).trimEnd()}\n\n`
  }
  return out.replace(/\r\n/g, '\n').trimEnd() + '\n'
}

/** Runs a program with a stand-in web (name.http) and/or an in-memory mesh (a .mesh program). */
async function runHosted(name: string): Promise<string> {
  const { bundle } = await import('../src/modules.ts')
  const { compile } = await import('../src/compiler.ts')
  const { instantiate, describeError } = await import('../src/runtime.ts')
  const { MemFabric, memMesh } = await import('../src/mesh-host.ts')
  const { nodeFs } = await import('../src/fs-node.ts')
  const file = join(dir, name + '.tin')
  const j = bundle(file, readFileSync(file, 'utf8'))
  const c = compile(j.src, file, { segments: j.segments })
  let out = ''
  const fakeFetch = standInWeb(name, (line) => log(line))
  // `// run: --replay tests/tapes/x.json`: the model side (and the web, which the tape holds too) comes from the tape.
  // GALLERY_RECORD=1 records that tape instead, with the real models and this stand-in web.
  const tapePath = /^\/\/ run:.*--replay (\S+)/.exec(readFileSync(file, 'utf8'))?.[1]
  const recording = !!(tapePath && process.env.GALLERY_RECORD)
  const { emptyTape } = await import('../src/tape.ts')
  const record = recording ? emptyTape() : undefined
  const models = recording ? (await import('../src/providers.ts')).nodeModels((n: string) => process.env[n]) : undefined
  const replay = tapePath && !recording ? JSON.parse(readFileSync(join(root, tapePath), 'utf8')) : undefined
  const log = (line: string) => void (replay ? undefined : (out += line))
  // `// run: --spans`: the OpenTelemetry console exporter's spans, printed after the program's output with the
  // trace and span ids and the timings taken out (they differ every run); a child span is indented under its parent
  const spans = /^\/\/ run:.*--spans/.test(readFileSync(file, 'utf8'))
  let spanOut = ''
  const telemetry = spans ? (await import('../src/otel.ts')).telemetryFromEnv((n) => (n === 'OTEL_TRACES_EXPORTER' ? 'console' : undefined), { writeErr: (t: string) => void (spanOut += t.endsWith('\n') ? t : t + '\n') }) : undefined
  const instance = await instantiate(c.wasm, { write: (t) => (out += t), compile, fetch: fakeFetch, fs: nodeFs, mesh: name.endsWith('.mesh') ? memMesh(new MemFabric()) : undefined, record, replay, models, telemetry })
  try {
    await instance.run()
  } catch (e) {
    throw new Error(`gallery: ${name} failed at run time: ${describeError(e)}\n--- output so far ---\n${out}`)
  } finally {
    await telemetry?.shutdown()
    if (record && tapePath) writeFileSync(join(root, tapePath), JSON.stringify(record, null, 1) + '\n')
  }
  if (spans) out += spanOut.replace(/^\[otel\] [0-9a-f]+ [0-9a-f]+( ← [0-9a-f]+)? (.*?) [\d.]+ms/gm, (_m, parent, what) => `[span] ${parent ? '  ' : ''}${what}`).replace(/"mock_\d+"/g, '"mock_…"')
  return recording ? out.replace(/^  \[http\] .*\n/gm, '') : out
}

/** Drives a `.ws` program with its script and returns the transcript. */
async function runWs(name: string): Promise<string> {
  const { compile } = await import('../src/compiler.ts')
  const { createHandler } = await import('../src/serve.ts')
  const { listen } = await import('../src/serve-node.ts')
  const { wasm } = compile(readFileSync(join(dir, name + '.tin'), 'utf8'), name + '.tin', { serve: true })
  let out = ''
  const handler = createHandler({ wasm: new WebAssembly.Module(wasm as BufferSource), log: (l) => void (/^[A-Z]+ \S+ \d{3} \d+ms$/.test(l) || (out += l + '\n')) })
  const { server, port } = await listen(() => handler, 0)
  const socks = new Set<import('node:stream').Duplex>()
  server.on('upgrade', (_req, sock) => socks.add(sock))
  const clients = new Map<string, { ws: WebSocket; got: string[] }>()
  let last = Date.now()
  // a step is over when nothing has arrived for 80 ms (at most 3 s)
  const settle = async () => {
    const t0 = Date.now()
    await new Promise((r) => setTimeout(r, 20))
    while (Date.now() - last < 80 && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 10))
  }
  try {
    for (const line of readFileSync(join(dir, name + '.script'), 'utf8').split('\n').filter((l) => l.trim())) {
      out += `> ${line}\n`
      const http = /^(GET|POST|PUT|DELETE) (\S+)(?: (.*))?$/.exec(line)
      const m = /^(\w+) (open|send|close)(?: (.*))?$/.exec(line)
      if (http) {
        const res = await fetch(`http://127.0.0.1:${port}${http[2]}`, { method: http[1], body: http[3] })
        out += `  → ${res.status} ${(await res.text()).trimEnd()}\n`
      } else if (m && m[2] === 'open') {
        const c = { ws: new WebSocket(`ws://127.0.0.1:${port}${m[3]}`), got: [] as string[] }
        c.ws.onmessage = (e) => ((last = Date.now()), c.got.push(typeof e.data === 'string' ? e.data : '<binary>'))
        c.ws.onclose = (e) => ((last = Date.now()), c.got.push(`<closed ${e.code}${e.reason ? ' ' + e.reason : ''}>`))
        clients.set(m[1], c)
        await new Promise<void>((res, rej) => ((c.ws.onopen = () => res()), (c.ws.onerror = () => rej(new Error(`${line}: could not connect`)))))
      } else if (m) {
        const c = clients.get(m[1])
        if (!c) throw new Error(`${name}.script: '${line}': ${m[1]} never opened`)
        if (m[2] === 'send') c.ws.send(m[3] ?? '')
        else c.ws.close()
      } else throw new Error(`${name}.script: '${line}' is not 'who open|send|close …' or 'METHOD /path [body]'`)
      await settle()
      for (const [who, c] of clients) for (const msg of c.got.splice(0)) out += `  ${who} ← ${msg}\n`
    }
  } finally {
    for (const c of clients.values()) c.ws.close()
    socks.forEach((x) => x.destroy())
    server.closeAllConnections?.()
    await new Promise<void>((r) => server.close(() => r()))
  }
  return out
}

const own = (n: string) => /^\/\/ run:.*--spans/.test(readFileSync(join(dir, n + '.tin'), 'utf8')) || n.endsWith('.ws') || n.endsWith('.serve') || n.endsWith('.mesh') || existsSync(join(dir, n + '.http')) || /^import "(std\/sqlite|\.\/)/m.test(readFileSync(join(dir, n + '.tin'), 'utf8'))
for (const name of names.filter(own)) {
  test(`gallery ${name}`, async () => {
    const text = name.endsWith('.ws') ? await runWs(name) : name.endsWith('.serve') ? await runServe(name) : await runHosted(name)
    if (update) writeFileSync(expectedPath(name), text)
    assert.ok(existsSync(expectedPath(name)), `no expected output for gallery/${name}: check it, then run  GALLERY_UPDATE=1 node --test tests/gallery.test.ts`)
    assert.equal(text, readFileSync(expectedPath(name), 'utf8'))
  })
}

for (const name of names.filter((n) => !own(n))) {
  test(`gallery ${name}`, async () => {
    const src = readFileSync(join(dir, name + '.tin'), 'utf8')
    const lookup = (n: string) => (existsSync(join(dir, n + '.tin')) ? readFileSync(join(dir, n + '.tin'), 'utf8') : undefined)
    if (update) {
      const r = await runSnippet({ name: snippet(name), src, expected: '\u0000', lookup }).catch((e: Error) => e)
      const m = r instanceof Error ? /--- actual ---\n([\s\S]*)$/.exec(r.message) : null
      if (!m) throw r instanceof Error ? r : new Error(`gallery: ${name} unexpectedly matched a NUL expectation`)
      writeFileSync(expectedPath(name), m[1].trimEnd() + '\n')
    }
    assert.ok(existsSync(expectedPath(name)), `no expected output for gallery/${name}: check it, then run  GALLERY_UPDATE=1 node --test tests/gallery.test.ts`)
    await runSnippet({ name: snippet(name), src, expected: readFileSync(expectedPath(name), 'utf8'), lookup })
  })
}

test('the gallery README lists every program, and only those', () => {
  const readme = readFileSync(join(dir, 'README.md'), 'utf8')
  const listed = [...readme.matchAll(/\]\(\.\/([\w.-]+)\.tin\)/g)].map((m) => m[1]).sort()
  assert.deepEqual(listed, names)
})

test('every gallery program opens with a comment that says what it is, and is formatted', async () => {
  const { format } = await import('../src/fmt.ts')
  for (const name of names) {
    const src = readFileSync(join(dir, name + '.tin'), 'utf8')
    const body = src.replace(/^\/\/ run:.*\n/, '')
    assert.match(body, /^\/\/ \S/, `examples/gallery/${name}.tin should start with a // comment saying what it does`)
    assert.equal(format(src), src, `examples/gallery/${name}.tin is not formatted: run tin fmt on it`)
  }
})

test('a replayed gallery program has its tape', () => {
  for (const name of names) {
    const tape = /^\/\/ run:.*--replay (\S+)/.exec(readFileSync(join(dir, name + '.tin'), 'utf8'))?.[1]
    if (tape) assert.ok(existsSync(join(root, tape)), `gallery/${name} replays ${tape}, which does not exist`)
  }
})
