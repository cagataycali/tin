// `tin mcp` in the native tin (compiler/mcp.tin): the same JSON-RPC replies, stderr, exit status and approval rules
// as the Node tin, with no node on the PATH.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

const files: Record<string, string> = {
  'lib.tin': '/// Triple it.\ntool fn triple(n: int): int => n * 3\n',
  'n.tin': `import "./lib.tin" as util
type Mood = | Good | Bad
type R = { m: Map<string, int>, note: Option<string>, big: i64, f: float, mood: Mood }
/// Stats of words.
tool fn stats(words: string[], note: Option<string>): R {
  var m: Map<string, int> = newMap()
  for w in words { m.set(w, w.len) }
  print("computing {words.len}")
  write("no newline;")
  R { m, note, big: i64(900000) * i64(10000), f: 0.1 + 0.2, mood: Good }
}
/// Returns nothing.
tool fn quiet(s: string) { print(s) }
/// Reads input.
tool fn ask(q: string): string => input(q)
/// Floats.
tool fn half(x: float): float => x / 2.0
/// Args.
tool fn argv(): string => join(args(), ",")
guarded tool fn drop(id: int): Result<string, string> => if id > 0 { Ok("dropped {id}") } else { Err("no such id") }
/// Calls the guarded one itself.
tool fn sweep(id: int): string => match approve drop(id) { Ok(_) => "ran", Err(_) => "refused" }
/// Parallel.
tool fn par(a: int): int {
  let t = spawn util.triple(a)
  let u = spawn util.triple(a + 1)
  await t + await u
}
/// Divides.
tool fn boom(n: int): int => n / 0
/// A child process writes to stdout.
tool fn loud(): int => match execInherit("echo", ["from-a-child"]) { Ok(s) => s, Err(_) => 1 }
`,
}

const call = (id: number, name: string, args: unknown) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
const session = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  call(3, 'stats', { words: ['a', 'bbb', 'é', '10', '2'] }), call(4, 'quiet', { s: 'hi' }), call(5, 'ask', { q: 'q?' }), call(6, 'half', { x: 3 }), call(8, 'argv', {}),
  call(9, 'drop', { id: 1 }), call(10, 'sweep', { id: 2 }), call(11, 'par', { a: 2 }), call(12, 'util_triple', { n: 4 }), call(13, 'stats', { words: [1] }), call(14, 'quiet', null),
  call(15, 'half', { x: '1', y: 2 }), call(17, 'boom', { n: 1 }), call(18, 'drop', [1]), call(19, 'drop', { id: -1 }), call(20, 'nope', {}),
  { jsonrpc: '2.0', id: 'p', method: 'ping' }, { jsonrpc: '2.0', id: 21, method: 'no/such' }, { jsonrpc: '2.0', id: 22, method: 'tools/call', params: {} },
].map((m) => JSON.stringify(m)).join('\n') + '\nnot json\n\n'

function both(sources: Record<string, string>, args: string[], extra: Record<string, string> = {}, input = session) {
  const t = nativeTinc()
  const run = (exe: string, pre: string[], path: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'tin-mcp-'))
    for (const [name, text] of Object.entries(sources)) writeFileSync(join(dir, name), text)
    const r = spawnSync(exe, [...pre, 'mcp', ...args], { cwd: dir, encoding: 'utf8', input, env: { ...t.env, ...extra, PWD: dir, PATH: path, TINC_AS: 'tin' }, timeout: 120000 })
    return { stdout: r.stdout, stderr: r.stderr, status: r.status }
  }
  return { node: run(process.execPath, [tin], process.env.PATH!), native: run(t.exe, [], t.env.PATH) }
}

test('native tin mcp: the same replies and the same approval of guarded tools', { skip }, () => {
  const policies: [string[], Record<string, string>][] = [
    [[], {}], [[], { TIN_APPROVE: 'all' }], [[], { TIN_APPROVE: 'drop' }], [[], { TIN_APPROVE: 'other' }], [[], { TIN_APPROVE: 'none' }], [['--yes'], {}], [['--yes'], { TIN_APPROVE: 'none' }],
  ]
  for (const [flags, env] of policies) {
    const r = both(files, ['n.tin', ...flags, '--', 'one', 'two'], env)
    const what = `${flags} ${JSON.stringify(env)}`
    assert.equal(r.native.stdout, r.node.stdout, what)
    assert.equal(r.native.stderr, r.node.stderr, what)
    assert.equal(r.native.status, r.node.status, what)
    const approved = flags.includes('--yes') || env.TIN_APPROVE === 'all' || env.TIN_APPROVE === 'drop'
    assert.equal(r.native.stdout.includes('dropped 1'), approved, what)
  }
})

test('native tin mcp: the same answer to a message of the wrong JSON-RPC shape, in its place among the others', { skip }, () => {
  const bad = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { id: 2, method: 'tools/list' }, { jsonrpc: '1.0', id: 3, method: 'ping' }, { jsonrpc: '2.0', id: { a: 1 }, method: 'ping' },
    { jsonrpc: '2.0', id: true, method: 'ping' }, { jsonrpc: '2.0', id: null, method: 'ping' }, { jsonrpc: '2.0', id: 1.5, method: 'ping' },
    { jsonrpc: '2.0', id: 7 }, [], 5, { jsonrpc: '2.0', id: 8, method: 5 }, { jsonrpc: '2.0', method: 9 }, { jsonrpc: '2.0', id: 's9', method: 'ping' },
  ].map((m) => JSON.stringify(m)).join('\n') + '\n'
  const r = both(files, ['n.tin'], {}, bad)
  assert.equal(r.native.stdout, r.node.stdout)
  const replies = r.node.stdout.trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(replies.slice(1).map((m) => [m.id, m.error?.code ?? 'ok', m.error?.message ?? '']), [
    [2, -32600, 'jsonrpc must be "2.0"'], [3, -32600, 'jsonrpc must be "2.0"'],
    [null, -32600, 'id must be a string or an integer'], [null, -32600, 'id must be a string or an integer'], [null, -32600, 'id must be a string or an integer'], [null, -32600, 'id must be a string or an integer'],
    [7, -32600, 'a request needs a method; a response needs result or error'],
    [null, -32600, 'not a JSON-RPC message: send one JSON object per message (batches are not supported)'], [null, -32600, 'not a JSON-RPC message: send one JSON object per message (batches are not supported)'],
    [8, -32600, 'method must be a string'], [null, -32600, 'method must be a string'],
    ['s9', 'ok', ''],
  ])
})

test('native tin mcp: stdout is only the protocol, and "y" on the pipe approves nothing', { skip }, () => {
  const input = [call(1, 'loud', {}), call(2, 'drop', { id: 7 })].map((m) => JSON.stringify(m)).join('\n') + '\ny\nyes\n'
  const r = both(files, ['n.tin'], {}, input)
  for (const line of r.native.stdout.trim().split('\n')) JSON.parse(line)
  assert.ok(!r.native.stdout.includes('dropped'))
  assert.ok(r.native.stderr.includes('from-a-child'))
  assert.ok(r.native.stderr.includes('denied drop'))
})

test('native tin mcp: the same refusals before serving', { skip }, () => {
  for (const [sources, args] of [
    [{ 'a.tin': 'fn main() { print(1) }\n' }, ['a.tin']],
    [{ 'a.tin': 'guarded tool fn w(): int => 1\nfn main() { print(w()) }\n' }, ['a.tin']],
    [{ 'a.tin': 'guarded tool fn w(): int => 1\ntool fn u(): int => w()\n' }, ['a.tin']],
  ] as [Record<string, string>, string[]][]) {
    const r = both(sources, args, {}, '')
    assert.deepEqual(r.native, r.node, sources['a.tin'])
    assert.equal(r.native.status, 1)
  }
})

// both eras: discover, modern requests and their errors, paging, listen, the methods it does not have
const M = (caps: Record<string, unknown> = {}) => ({ 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': caps })
const modern = [
  { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: M() } },
  { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: M(), cursor: 'c1' } },
  { jsonrpc: '2.0', id: 3, method: 'tools/list', params: { _meta: M(), cursor: 'x' } },
  { jsonrpc: '2.0', id: 4, method: 'tools/list', params: { _meta: { ...M(), 'io.modelcontextprotocol/protocolVersion': '1999' } } },
  { jsonrpc: '2.0', id: 5, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } },
  call(6, 'half', { x: 3 }), { ...call(7, 'half', { x: 5 }), params: { name: 'half', arguments: { x: 5 }, _meta: M() } },
  { ...call(8, 'drop', { id: 1 }), params: { name: 'drop', arguments: { id: 1 }, _meta: { ...M(), progressToken: 'a' } } },
  { jsonrpc: '2.0', id: 9, method: 'subscriptions/listen', params: { _meta: M(), notifications: { toolsListChanged: true } } },
  { jsonrpc: '2.0', id: 10, method: 'subscriptions/listen', params: {} },
  { jsonrpc: '2.0', id: 11, method: 'resources/list', params: { _meta: M() } },
  { jsonrpc: '2.0', id: 12, method: 'prompts/get', params: { _meta: M() } },
  { jsonrpc: '2.0', id: 13, method: 'completion/complete', params: { _meta: M() } },
  { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'drop', arguments: { id: 1 }, requestState: 'nope', _meta: M() } },
  { jsonrpc: '2.0', id: 15, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } },
  { jsonrpc: '2.0', id: 16, method: 'tools/list' },
].map((m) => JSON.stringify(m)).join('\n') + '\n'

test('native tin mcp: the same answers to modern (2026-07-28) requests, with the same tool annotations', { skip }, () => {
  const r = both(files, ['n.tin'], {}, modern)
  assert.equal(r.native.stdout, r.node.stdout)
  assert.equal(r.native.stderr, r.node.stderr)
  assert.equal(r.native.status, r.node.status)
  const list = r.native.stdout.trim().split('\n').map((l) => JSON.parse(l)).find((m) => m.id === 16).result.tools
  assert.deepEqual(list.find((t: any) => t.name === 'drop').annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: false })
  assert.deepEqual(list.find((t: any) => t.name === 'half').annotations, { readOnlyHint: true, idempotentHint: true, openWorldHint: false })
  assert.equal(list.find((t: any) => t.name === 'stats').title, 'Stats of words')
})

/** One conversation with a server that waits for its answers: the same script for the Node and the native tin. */
async function converse(exe: string, pre: string[], env: Record<string, string>, dir: string) {
  const { spawn } = await import('node:child_process')
  const { createInterface } = await import('node:readline')
  const child = spawn(exe, [...pre, 'mcp', 'n.tin'], { cwd: dir, env: { ...env, PWD: dir, TINC_AS: 'tin' } })
  const got: any[] = []
  let wake = () => {}
  createInterface({ input: child.stdout }).on('line', (l) => (got.push(JSON.parse(l)), wake()))
  const next = async (pred: (m: any) => boolean) => {
    for (let i = 0; i < 600; i++) {
      const at = got.findIndex(pred)
      if (at >= 0) return got.splice(at, 1)[0]
      await new Promise<void>((r) => ((wake = r), setTimeout(r, 100)))
    }
    throw new Error('no answer')
  }
  const send = (m: unknown) => child.stdin.write(JSON.stringify(m) + '\n')
  const shown: unknown[] = []
  // modern: input_required, the retry with the answer (and a ping answered while the call waits)
  send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'drop', arguments: { id: 7 }, _meta: M({ elicitation: {} }) } })
  const asked = (await next((m) => m.id === 1)).result
  shown.push({ ...asked, requestState: typeof asked.requestState })
  send({ jsonrpc: '2.0', id: 2, method: 'ping' })
  shown.push(await next((m) => m.id === 2))
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'drop', arguments: { id: 7 }, requestState: asked.requestState, inputResponses: { 'ask-1': { action: 'accept', content: { allow: true } } }, _meta: M({ elicitation: {} }) } })
  shown.push(await next((m) => m.id === 3))
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'sweep', arguments: { id: 8 }, _meta: M({ elicitation: { form: {} } }) } })
  const again = (await next((m) => m.id === 4)).result
  shown.push({ ...again, requestState: typeof again.requestState })
  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'sweep', arguments: { id: 8 }, requestState: again.requestState, inputResponses: { 'ask-1': { action: 'decline' } }, _meta: M({ elicitation: { form: {} } }) } })
  shown.push(await next((m) => m.id === 5))
  // legacy: the server's own elicitation/create request
  send({ jsonrpc: '2.0', id: 6, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { elicitation: {} } } })
  shown.push(await next((m) => m.id === 6))
  send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'drop', arguments: { id: 9 } } })
  const q = await next((m) => m.method === 'elicitation/create')
  shown.push({ ...q, id: typeof q.id })
  send({ jsonrpc: '2.0', id: q.id, result: { action: 'accept', content: { allow: true } } })
  shown.push(await next((m) => m.id === 7))
  child.stdin.end()
  await new Promise((r) => child.on('close', r))
  return shown
}

test('native tin mcp: a guarded tool asks by elicitation as the Node tin does (modern input_required, legacy request)', { skip }, async () => {
  const t = nativeTinc()
  const dir = mkdtempSync(join(tmpdir(), 'tin-mcp-ask-'))
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  const node = await converse(process.execPath, [tin], { ...(process.env as Record<string, string>) }, dir)
  const native = await converse(t.exe, [], t.env, dir)
  assert.deepEqual(native, node)
  assert.match(JSON.stringify(node), /dropped 7/)
  assert.match(JSON.stringify(node), /"refused"/)
  assert.match(JSON.stringify(node), /dropped 9/)
})

test('native tin run imports a native tin mcp server: MCP both ways with no node on the PATH', { skip }, () => {
  const t = nativeTinc()
  const dir = mkdtempSync(join(tmpdir(), 'tin-mcp-both-'))
  writeFileSync(join(dir, 'units.tin'), '/// Convert Celsius to Fahrenheit.\ntool fn fahrenheit(c: float): float => c * 9.0 / 5.0 + 32.0\nguarded tool fn wipe(what: string): string => "wiped {what}"\n')
  writeFileSync(join(dir, 'client.tin'), `import mcp ${JSON.stringify(`${t.exe} mcp units.tin`)} {
  extern fn fahrenheit(c: float): float
  extern fn wipe(what: string): Result<string, string>
}
fn main() {
  print(fahrenheit(100.0))
  match wipe("disk") { Ok(t) => print(t), Err(e) => print("err: {e}") }
}
`)
  const r = spawnSync(t.exe, ['run', 'client.tin'], { cwd: dir, encoding: 'utf8', input: '', env: { ...t.env, PWD: dir, TINC_AS: 'tin' }, timeout: 300000 })
  assert.equal(r.stdout, '212.0\nerr: Tool call not approved. Do not retry it; continue without it.\n', r.stderr)
  assert.equal(r.status, 0)
  // the server's own approval rules: TIN_APPROVE reaches it through the environment
  const ok = spawnSync(t.exe, ['run', 'client.tin'], { cwd: dir, encoding: 'utf8', input: '', env: { ...t.env, PWD: dir, TINC_AS: 'tin', TIN_APPROVE: 'wipe' }, timeout: 300000 })
  assert.equal(ok.stdout, '212.0\nwiped disk\n', ok.stderr)
})
