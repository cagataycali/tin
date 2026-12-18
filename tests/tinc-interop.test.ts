// import py and import js in the native tin (compiler/nojs.tin njInteropExterns, a port of src/wasi-interop.ts): the
// same Tin text compiled into the program as tin build --native writes, and tinc run builds such programs natively
// (no Node tin to hand them to): Python with no node on the PATH, JavaScript with node beside it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { nativeAvailable } from '../src/native.ts'
import { findPython } from '../src/py.ts'
import { agentsSource, catchesPanics, decodeSource } from '../src/wasi-agents.ts'
import { interopFlags } from '../src/wasi-interop.ts'
import { otelSource } from '../src/wasi-otel.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tinc-interop-'))
const skip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !findPython(dir) ? 'python3 is not installed' : false

writeFileSync(join(dir, 'helpers.py'), 'def big(n: int) -> int:\n    return n * 2 + 1\ndef boom(n: int) -> int:\n    raise ValueError(f"bad {n}")\ndef shout(s, times=1):\n    print("to stderr")\n    return (s.upper() + "!") * times\n')
writeFileSync(join(dir, 'm.mjs'), 'export async function later(s) { await new Promise((r) => setTimeout(r, 5)); return s + "!" }\nexport const twice = (n) => n * 2n\nexport const pair = (p) => ({ a: p.b, b: p.a })\n')
const PROGRAMS: Record<string, string> = {
  'py.tin': 'import py "helpers" {\n  extern fn big(n: i64): i64\n  extern fn boom(n: int): Result<int, string>\n  extern fn shout(s: string, times: int): string\n}\nimport py "statistics" {\n  extern fn median(data: float[]): float\n}\nfn main() {\n  let n: i64 = 2305843009213693951\n  print(big(n))\n  print(boom(3))\n  print(shout("hi", 2))\n  print(median([3.0, 1.0, 2.0]))\n}\n',
  'js.tin': 'import js "./m.mjs"\nimport js "node:path" {\n  extern fn basename(path: string): string\n}\nextern fn later(s: string): string\nextern fn twice(n: i64): i64\nextern fn pair(p: P): P\ntype P = { a: int, b: int }\nfn main() {\n  print(later("tin"))\n  let n: i64 = 4611686018427387903\n  print(twice(n))\n  print(pair(P { a: 1, b: 2 }))\n  print(basename("/a/b.tin"))\n}\n',
  'agent.tin': 'import py "helpers" {\n  extern fn big(n: int): int\n}\n/// Double it, plus one.\nguarded tool fn d(n: int): int => big(n)\nagent A { model: "mock", tools: [d] }\nfn main() {\n  let t = spawn big(2)\n  print(await t)\n  print(A("use d 4"))\n}\n',
}
for (const [name, src] of Object.entries(PROGRAMS)) writeFileSync(join(dir, name), src)

/** What tin build --native compiles in (src/wasi-agents.ts compileNoJs), for a program with or without agents. */
function tinText(name: string): string {
  const file = join(dir, name)
  const r = compile(PROGRAMS[name], file)
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(r.wasm as BufferSource)).map((i) => i.name)
  const agents = r.meta.agents.length > 0 && imports.some((n) => n.startsWith('agent_'))
  const tn = (id: number) => r.typeNames![id]
  const spawns = imports.includes('spawn')
  return agents ? agentsSource(r.meta, tn, false, dir) + otelSource(false) + interopFlags(spawns, catchesPanics(r.meta)) : decodeSource(r.meta, tn, dir) + interopFlags(spawns, false)
}

test('tinc build --native: the same Tin for import py and import js as tin build --native', { skip }, () => {
  const t = nativeTinc()
  for (const name of Object.keys(PROGRAMS)) {
    const r = spawnSync(t.exe, ['build', name, '--native', '-o', name + '.exe'], { cwd: dir, encoding: 'utf8', env: { ...t.env, PWD: dir, TINC_DUMP_NOJS: '1' }, timeout: 300000 })
    assert.equal(r.status, 0, r.stderr)
    // the dump is the text, then the build's line
    assert.equal(r.stderr, tinText(name) + '\n', name)
  }
})

test('tinc run: Python with no node on the PATH, JavaScript with node beside it, as tin run prints them', { skip }, () => {
  const t = nativeTinc()
  const tincRun = (name: string, path: string, extra: Record<string, string> = {}) => spawnSync(t.exe, ['run', name], { cwd: dir, encoding: 'utf8', input: '', env: { ...t.env, PWD: dir, TINC_AS: 'tin', PATH: path, ...extra }, timeout: 300000 })
  const nodeDir = dirname(process.execPath)
  for (const [name, path] of [['py.tin', t.env.PATH], ['js.tin', `${nodeDir}:${t.env.PATH}`], ['agent.tin', t.env.PATH]]) {
    // the guarded tool: approved by TIN_APPROVE natively, by --yes under tin run
    const native = tincRun(name, path, { TIN_APPROVE: 'd' })
    const node = spawnSync(tin, ['run', name, '--yes'], { cwd: dir, encoding: 'utf8', input: '' })
    assert.equal(native.stdout, node.stdout, `${name}: ${native.stderr}`)
    assert.equal(native.stderr, node.stderr, name)
    assert.equal(native.status, 0, name)
  }
  // JavaScript with no node: the extern check says what is needed
  const js = tincRun('js.tin', t.env.PATH)
  assert.equal(js.status, 1)
  assert.equal(js.stdout, '')
  assert.match(js.stderr, /^tin: import js "\.\/m\.mjs": node is not on the PATH: a native program calls JavaScript through a node process, so it needs Node\.js/)
})
