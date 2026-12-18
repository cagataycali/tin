// Three first-visit findings: the offline mock says what a refused call did, a browser (no Buffer, no sockets) says a TCP
// program needs tin run, and the examples in tin --help work for an installed tin.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { lines } from './helpers.ts'

const root = join(import.meta.dirname, '..')
const tin = join(root, 'bin', 'tin')
const guarded = '/// Delete.\nguarded tool fn wipe(path: string): string => "wiped {path}"\n/// Add.\ntool fn add(a: int, b: int): int => a + b\nagent A { model: "mock"\n tools: [wipe, add] }\nfn main() {\n  print(A("wipe \'x\'"))\n  print(A("wipe \'x\' and add 2 3"))\n}\n'
const answers = ['mock: not approved, nothing was done', 'mock: not approved, nothing was done; 5']

test('the mock model says a refused call was not approved, not that something failed', async () => {
  assert.deepEqual(await lines(guarded, { approve: async () => false }), answers)
  // the model is still told the same words
  const told = guarded.replace('tools: [wipe, add] }', 'tools: [wipe, add]\n on toolResult(name, out, ok) => print(out) }').replace(/fn main\(\) \{[^]*\}\n$/, 'fn main() { print(A("wipe \'x\'")) }\n')
  assert.deepEqual(await lines(told, { approve: async () => false }), ['Tool call not approved. Do not retry it; continue without it.', 'mock: not approved, nothing was done'])
})

const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), '/usr/local/bin/wasmtime', '/opt/homebrew/bin/wasmtime'].find((p) => existsSync(p))

test('the mock without JavaScript says the same', { skip: wasmtime ? false : 'no wasmtime' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-refusal-'))
  writeFileSync(join(dir, 'p.tin'), guarded)
  const b = spawnSync(process.execPath, [tin, 'build', 'p.tin', '--target', 'wasi', '-o', 'p.wasm'], { cwd: dir, encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const r = spawnSync(wasmtime!, ['run', 'p.wasm'], { cwd: dir, encoding: 'utf8', input: '' })
  assert.equal(r.stdout, answers.join('\n') + '\n', r.stderr)
})

test('in a browser (no Buffer, no node:net) a TCP program says it needs tin run', () => {
  const program = 'fn main() {\n  match tcpListen(0) { Ok(_) => print("listening"), Err(e) => print(e) }\n  match tcpConnect("localhost", 1) { Ok(_) => print("connected"), Err(e) => print(e) }\n}\n'
  const script = `import { compile } from ${JSON.stringify(join(root, 'src/compiler.ts'))}
import { instantiate } from ${JSON.stringify(join(root, 'src/runtime.ts'))}
const { wasm } = compile(${JSON.stringify(program)})
const out = process.stdout, exit = process.exit.bind(process)
let said = ''
const p = await instantiate(wasm, { write: (t) => (said += t) })
const keep = globalThis.process, buffer = globalThis.Buffer
globalThis.process = undefined
globalThis.Buffer = undefined
try { await p.run() } finally { globalThis.process = keep; globalThis.Buffer = buffer }
out.write(said)`
  const dir = mkdtempSync(join(tmpdir(), 'tin-browser-'))
  writeFileSync(join(dir, 'b.mjs'), script)
  const r = spawnSync(process.execPath, [join(dir, 'b.mjs')], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const why = 'sockets (TCP, UDP, DNS) are not in the browser: run it with tin run or a native build'
  assert.equal(r.stdout.split('\n').filter((l) => l.includes(why)).length, 2, r.stdout)
})

test('the examples in tin --help work from an empty folder', () => {
  const help = spawnSync(process.execPath, [tin, '--help'], { encoding: 'utf8' }).stdout
  const examples = help.slice(help.indexOf('\nexamples:')).split('\n').slice(2).filter(Boolean).map((l) => l.trim().split(/ {2,}/)[0])
  assert.ok(examples.length >= 3, help)
  const dir = mkdtempSync(join(tmpdir(), 'tin-help-'))
  for (const line of examples.join(' && ').split(' && ')) {
    const args = line.split(' ')
    assert.equal(args[0], 'tin', line)
    const r = spawnSync(process.execPath, [tin, ...args.slice(1)], { cwd: dir, encoding: 'utf8', env: { ...process.env, TIN_MODEL: 'mock' }, input: '' })
    assert.equal(r.status, 0, `${line}: ${r.stderr}`)
  }
})
