// MCP both ways: `tin mcp file.tin` serves tool fns; `import mcp "cmd"` calls a server's tools.
// Every server here is local (tests/fixtures/fake-mcp.mjs or `tin mcp` itself): no network.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpClient, splitCommand } from '../src/mcp.ts'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { loadImports } from '../src/interop.ts'
import type { Chat, ChatRequest } from '../src/models.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const fake = join(root, 'tests/fixtures/fake-mcp.mjs')
const dir = mkdtempSync(join(tmpdir(), 'tin-mcp-'))
const q = (s: string) => JSON.stringify(s) // a path inside a Tin string / command line

test('tin mcp: handshake, tools/list with schemas from types and /// docs, typed results', async () => {
  const c = await McpClient.start(`${q(tin)} mcp ${q(join(root, 'examples/mcp/units.tin'))}`, root)
  try {
    assert.deepEqual(c.tools.map((t) => t.name), ['convert', 'seconds'])
    const convert: any = c.tools[0]
    assert.equal(convert.description, 'Convert a temperature. `unit` is "C", "F" or "K".')
    assert.deepEqual(convert.inputSchema.required, ['value', 'unit'])
    assert.equal(convert.inputSchema.properties.value.description, 'the temperature to convert')
    assert.deepEqual(Object.keys(convert.outputSchema.properties), ['celsius', 'fahrenheit', 'kelvin'])
    assert.deepEqual(await c.call('convert', { value: 212, unit: 'F' }, true), { celsius: 100, fahrenheit: 212, kelvin: 373.15 })
    assert.equal(await c.call('seconds', { amount: 2, unit: 'h' }, true), 7200)
    await assert.rejects(c.call('convert', { value: -500, unit: 'C' }, true), /below absolute zero/)
    await assert.rejects(c.call('seconds', { amount: 'x', unit: 'h' }, true), /amount: expected an integer/)
    await assert.rejects(c.request('tools/call', { name: 'nope', arguments: {} }), /unknown tool: nope/)
    await assert.rejects(c.request('no/such', {}), /method not found/)
    assert.deepEqual(await c.request('ping', {}), {})
  } finally {
    c.close()
  }
})

test('tin mcp: guarded tools need --yes; the program prints to stderr, never into the protocol', async () => {
  const f = join(dir, 'guarded.tin')
  writeFileSync(f, '/// Delete a file (pretend).\nguarded tool fn remove(path: string): string {\n  print("removing {path}")\n  "removed {path}"\n}\n')
  const no = await McpClient.start(`${q(tin)} mcp ${q(f)}`, dir)
  try {
    assert.equal((no.tools[0] as any).annotations?.destructiveHint, true)
    await assert.rejects(no.call('remove', { path: 'a.txt' }, false), /not approved/)
  } finally {
    no.close()
  }
  const yes = await McpClient.start(`${q(tin)} mcp ${q(f)} --yes`, dir)
  try {
    assert.equal(await yes.call('remove', { path: 'a.txt' }, false), 'removed a.txt')
  } finally {
    yes.close()
  }
  const plain = join(dir, 'plain.tin')
  writeFileSync(plain, 'fn main() { print(1) }\n')
  const r = spawnSync(tin, ['mcp', plain], { encoding: 'utf8', input: '' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /no tool fns to serve/)
})

test('import mcp: typed externs over a server, Result turns a tool error into Err', () => {
  const r = spawnSync(tin, ['run', join(root, 'examples/mcp/client.tin')], { encoding: 'utf8' })
  assert.equal(r.stderr, '')
  assert.equal(r.stdout, '42\nOslo: -3.5°C, clear\nthe tool failed: the fake server always fails here\n')
})

test('import mcp: externs are checked against the server before main runs', () => {
  const cases: [string, RegExp][] = [
    ['extern fn nope(): int', /the server has no tool 'nope' \(its tools: add, weather, fail, echo_env\)/],
    ['extern fn add(a: string, b: int): int', /argument 'a' of 'add' is integer, but extern fn add declares it string/],
    ['extern fn add(a: int): int', /tool 'add' needs the argument 'b', which extern fn add does not declare/],
    ['extern fn add(a: int, b: int, c: int): int', /tool 'add' has no argument 'c'/],
  ]
  cases.forEach(([decl, err], i) => {
    const f = join(dir, `bad${i}.tin`)
    writeFileSync(f, `import mcp ${q('node ' + q(fake))} {\n  ${decl}\n}\nfn main() { print("main ran") }\n`)
    const r = spawnSync(tin, ['run', f], { encoding: 'utf8' })
    assert.equal(r.status, 1, decl)
    assert.equal(r.stdout, '', decl)
    assert.match(r.stderr, err)
  })
  const f = join(dir, 'missing.tin')
  writeFileSync(f, 'import mcp "no-such-mcp-server-xyz" {\n  extern fn add(a: int, b: int): int\n}\nfn main() { print(add(1, 2)) }\n')
  const r = spawnSync(tin, ['run', f], { encoding: 'utf8' })
  assert.match(r.stderr, /import mcp "no-such-mcp-server-xyz": the MCP server "no-such-mcp-server-xyz" could not start/)
})

test('Tin talks to Tin over MCP: one program serves, another imports', () => {
  const f = join(dir, 'uses-units.tin')
  writeFileSync(f, `import mcp ${q(q(tin) + ' mcp ' + q(join(root, 'examples/mcp/units.tin')))} {
  extern fn convert(value: float, unit: string): Result<Temps, string>
  extern fn seconds(amount: int, unit: string): int
}
type Temps = { celsius: float, fahrenheit: float, kelvin: float }
fn main() {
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
`)
  const r = spawnSync(tin, ['run', f], { encoding: 'utf8' })
  assert.equal(r.stderr, '')
  assert.equal(r.stdout, "212.0F 373.15K\nerror: unknown unit 'X': use C, F or K\n10800\n")
})

test('an agent uses an MCP tool through a guarded tool fn: typed result to the model, approval per call', async () => {
  const f = join(dir, 'agent.tin')
  const src = `import mcp ${q('node ' + q(fake))} {
  extern fn weather(city: string): Weather
}
type Weather = { city: string, tempC: float, sky: string }
/// The weather in a city.
guarded tool fn cityWeather(city: string): Weather => weather(city)
agent Forecaster { model: "x", system: "weather", tools: [cityWeather] }
fn main() { print(Forecaster.ask("Oslo?")) }
`
  writeFileSync(f, src)
  // a free tool reaching an MCP server is a compile error, naming the server
  assert.throws(() => compile(src.replace('guarded tool fn', 'tool fn'), f), /tool 'cityWeather' can call an MCP server \(node ".*fake-mcp\.mjs"\) \(an extern fn\)/)
  const { wasm, meta } = compile(src, f)
  const seen: ChatRequest[] = []
  let turn = 0
  const chat: Chat = async (req) => {
    seen.push(structuredClone({ ...req, onText: undefined }))
    if (turn++ === 0) return { content: [{ type: 'tool_use', id: 't1', name: 'cityWeather', input: { city: 'Oslo' } }], stop: 'tool_use', inputTokens: 1, outputTokens: 1 }
    const result: any = req.messages.at(-1)!.content.find((b: any) => b.type === 'tool_result')
    return { content: [{ type: 'text', text: `model saw ${result.text}` }], stop: 'end', inputTokens: 1, outputTokens: 1 }
  }
  let out = ''
  const asked: unknown[] = []
  const instance = await instantiate(wasm, {
    externs: await loadImports(meta, f),
    models: () => ({ chat, model: 'scripted' }),
    write: (t) => (out += t),
    approve: async (tool, input) => (asked.push([tool, input]), true),
  })
  await instance.run()
  assert.deepEqual(asked, [['cityWeather', { city: 'Oslo' }]])
  assert.equal(out, 'model saw {"city":"Oslo","tempC":-3.5,"sky":"clear"}\n')
  assert.equal(seen[0].tools[0].name, 'cityWeather')
})

test('splitCommand: quotes group words, no shell', () => {
  assert.deepEqual(splitCommand(`node "a b.mjs" --x 'y z' ""`), ['node', 'a b.mjs', '--x', 'y z', ''])
  assert.throws(() => splitCommand('node "open'), /unclosed/)
})

test('tin mcp: an argument the schema does not list is an error; int carries its 32-bit range', async () => {
  const c = await McpClient.start(`${q(tin)} mcp ${q(join(root, 'examples/mcp/units.tin'))}`, root)
  try {
    await assert.rejects(c.call('seconds', { amount: 2, unit: 'h', extra: 1 }, true), /unknown argument 'extra' \(seconds takes: amount, unit\)/)
    const amount: any = (c.tools[1].inputSchema as any).properties.amount
    assert.deepEqual(amount, { type: 'integer', minimum: -2147483648, maximum: 2147483647 })
  } finally {
    c.close()
  }
})

test('values an extern returns are strict: no number-to-string or string-to-number coercion', () => {
  const m = join(dir, 'loose.mjs')
  writeFileSync(m, 'export const joints = () => [0.1, 0.2]\nexport const count = () => "5"\nexport const flag = () => "true"\nexport const name = () => 42\n')
  const cases: [string, RegExp][] = [
    ['extern fn joints(): string[]\nfn main() { print(joints()) }', /joints\[0\]: expected a string, got 0.1/],
    ['extern fn count(): int\nfn main() { print(count()) }', /count: expected an integer, got "5"/],
    ['extern fn flag(): bool\nfn main() { print(flag()) }', /flag: expected true or false, got "true"/],
    ['extern fn name(): string\nfn main() { print(name()) }', /name: expected a string, got 42/],
  ]
  cases.forEach(([body, err], i) => {
    const f = join(dir, `strict${i}.tin`)
    writeFileSync(f, `import js "./loose.mjs"\n${body}\n`)
    const r = spawnSync(tin, ['run', f], { encoding: 'utf8' })
    assert.equal(r.status, 1, body)
    assert.match(r.stderr, err)
  })
  // an MCP tool whose text is a number, declared string: the text is the string (no JSON parse), so it fits
  const f = join(dir, 'mcpstr.tin')
  writeFileSync(f, `import mcp ${q('node ' + q(fake))} {\n  extern fn add(a: int, b: int): string\n}\nfn main() { print(add(1, 2) + "!") }\n`)
  assert.equal(spawnSync(tin, ['run', f], { encoding: 'utf8' }).stdout, '3!\n')
})
