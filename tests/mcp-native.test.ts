// import mcp in native executables (tin build --native): the client of src/mcp.ts written in Tin (src/wasi-mcp.ts),
// against a modern and a legacy server (tests/fixtures/fake-mcp-eras.mjs), a Tin server (tin mcp) and tin serve's
// POST /mcp. Everything is local. Skipped when wasm2c is not installed; the HTTP case also needs Mbed TLS.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { mbedtlsDir } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const eras = join(root, 'tests/fixtures/fake-mcp-eras.mjs')
const dir = mkdtempSync(join(tmpdir(), 'tin-mcp-native-'))
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'
const q = (s: string) => JSON.stringify(s)

function build(name: string, src: string): { file: string; exe: string } {
  const file = join(dir, name + '.tin')
  writeFileSync(file, src)
  const exe = join(dir, name)
  const r = spawnSync(tin, ['build', file, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return { file, exe }
}

/**
 * Run with stdin on a terminal (script(1) gives it one), typing `typed`. script reads what is typed from a pipe of its own
 * (not a socket), kept open a while: the end of it ends the terminal, and a line not yet read with it.
 */
function onTerminal(exe: string, typed: string) {
  const run = process.platform === 'darwin' ? 'script -q /dev/null "$EXE"' : 'script -qec "$EXE" /dev/null'
  return spawnSync('sh', ['-c', `(printf '%s' "$TYPED"; sleep 8) | ${run}`], { encoding: 'utf8', cwd: dir, timeout: 90000, env: { ...process.env, TYPED: typed, EXE: exe } })
}

const CLIENT = `import mcp ${q(`node ${q(eras)} modern`)} {
  extern fn add(a: int, b: int): int
  extern fn confirm(what: string): Result<string, string>
}
import mcp ${q(`${q(process.execPath)} ${q(tin)} mcp ${q(join(root, 'examples/mcp/units.tin'))}`)} {
  extern fn convert(value: float, unit: string): Result<Temps, string>
  extern fn seconds(amount: int, unit: string): int
}
type Temps = { celsius: float, fahrenheit: float, kelvin: float }
fn main() {
  print(add(2, 40))
  match confirm("it") { Ok(t) => print(t), Err(e) => print("err: {e}") }
  match convert(100.0, "C") {
    Ok(t) => print("{t.fahrenheit}F {t.kelvin}K"),
    Err(e) => print(e),
  }
  match convert(1.0, "X") {
    Ok(_) => print("?"),
    Err(e) => print("error: {e}"),
  }
  print(seconds(3, "h"))
}
`

test('native import mcp: a modern server and a Tin server, typed results, the same output as tin run', { skip }, () => {
  const { file, exe } = build('client', CLIENT)
  const node = spawnSync(tin, ['run', file], { encoding: 'utf8', input: '' })
  const native = spawnSync(exe, [], { encoding: 'utf8', input: '', cwd: dir })
  assert.equal(native.stdout, "42\nerr: cannot ask: no elicitation\n212.0F 373.15K\nerror: unknown unit 'X': use C, F or K\n10800\n")
  assert.equal(native.stdout, node.stdout)
  assert.equal(native.status, 0, native.stderr)
  // a person at a terminal answers the modern server's question (input_required)
  const asked = onTerminal(exe, 'y\nnative\n')
  assert.match(asked.stdout, /asks: really it\?/)
  assert.match(asked.stdout, /did it \(native\)/)
})

test('native import mcp: a legacy server asks with its own elicitation/create request, answered at the terminal', { skip }, () => {
  const { exe } = build('legacy', `import mcp ${q(`node ${q(eras)} legacy`)} {
  extern fn confirm(what: string): Result<string, string>
  extern fn steps(): string
}
fn main() {
  print(steps())
  match confirm("that") { Ok(t) => print(t), Err(e) => print("err: {e}") }
}
`)
  const piped = spawnSync(exe, [], { encoding: 'utf8', input: 'y\n', cwd: dir })
  assert.equal(piped.stdout, 'stepped\nerr: cannot ask: no elicitation\n', 'piped text is never an answer')
  assert.match(piped.stderr, /warning: disk almost full/)
  const typed = onTerminal(exe, 'yes\n\n')
  assert.match(typed.stdout, /asks: really that\?/)
  assert.match(typed.stdout, /did that/)
  const declined = onTerminal(exe, '\n')
  assert.match(declined.stdout, /err: not done: decline/)
})

test('native import mcp: externs are checked against the tool list at the first call', { skip }, () => {
  const { exe } = build('bad', `import mcp ${q(`node ${q(eras)} modern`)} {
  extern fn nope(): int
}
fn main() {
  print("main ran")
  print(nope())
}
`)
  const r = spawnSync(exe, [], { encoding: 'utf8', input: '', cwd: dir })
  assert.equal(r.stdout, 'main ran\n')
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /import mcp "node .*fake-mcp-eras\.mjs.? modern": the server has no tool 'nope' \(its tools: add, confirm, slow, steps\)/)
})

test('native import mcp over HTTP: tin serve\'s POST /mcp, modern, with the MCP headers', { skip: skip || (mbedtlsDir() ? false : 'Mbed TLS is not installed') }, async () => {
  const { compile } = await import('../src/compiler.ts')
  const { createHandler, mcpCapabilities } = await import('../src/serve.ts')
  const { listen } = await import('../src/serve-node.ts')
  const { wasm, capabilities } = compile(`/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Calc { model: "mock", tools: [add] }
server Api grants [net.listen, model] { tools: [add] }
`, 'app.tin')
  const h = createHandler({ wasm: new WebAssembly.Module(wasm), log: () => {}, mcp: { capabilities: mcpCapabilities(capabilities) } })
  const seen: string[] = []
  const { server, port } = await listen(() => ({ ...h, fetch: (req: Request, ...rest: any[]) => (seen.push(`${req.headers.get('mcp-method')} ${req.headers.get('mcp-name')} ${req.headers.get('mcp-protocol-version')}`), (h.fetch as any)(req, ...rest)) }) as any, 0)
  try {
    const { exe } = build('http', `import mcp "http://127.0.0.1:${port}/mcp" {
  extern fn add(a: int, b: int): int
  extern fn Calc(prompt: string): string
}
fn main() {
  print(add(20, 22))
  print(Calc("add 1 and 2"))
}
`)
    const { spawn } = await import('node:child_process')
    const child = spawn(exe, [], { cwd: dir })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    const status = await new Promise((r) => child.on('close', r))
    assert.equal(out, '42\nmock: 3\n')
    assert.equal(status, 0)
    assert.deepEqual(seen, ['server/discover null 2026-07-28', 'tools/list null 2026-07-28', 'tools/call add 2026-07-28', 'tools/call Calc 2026-07-28'])
  } finally {
    server.close()
  }
})
