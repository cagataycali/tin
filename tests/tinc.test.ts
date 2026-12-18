// tinc, the Tin compiler written in Tin, as a command (compiler/tinc.tin): files in, the same .wasm
// and the same diagnostics as tin out; built natively it needs no Node; it compiles itself.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { instantiate, TinExit } from '../src/runtime.ts'
import { nodeFs } from '../src/fs-node.ts'
import { findMujoco, nativeAvailable } from '../src/native.ts'
import { modelsSource, nativeSrcSource, nojsDataSource, robotAssetsSource, scaffoldSource, shimsSource, stdRegexSource, stdSource } from '../scripts/gen-std-source.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tinc-'))

/** compiler/tinc.tin compiled by the TypeScript compiler (what `tin build compiler/tinc.tin` writes). */
const tincFile = join(root, 'compiler/tinc.tin')
const tinc1 = (() => {
  const j = bundle(tincFile, readFileSync(tincFile, 'utf8'))
  return compile(j.src, tincFile, { segments: j.segments }).wasm
})()

/** Run a tinc module (JS host) on these arguments, in cwd. */
async function runTinc(wasm: Uint8Array, args: string[], cwd = dir, vars: Record<string, string> = {}): Promise<{ status: number; out: string; err: string }> {
  let out = '', err = ''
  const was = process.cwd()
  process.chdir(cwd)
  try {
    const inst = await instantiate(wasm, { args, fs: nodeFs, env: (n) => (n === 'PWD' ? cwd : vars[n]), write: (s) => (out += s), writeErr: (s) => (err += s) })
    try {
      await inst.run()
      return { status: 0, out, err }
    } catch (e) {
      if (e instanceof TinExit) return { status: e.code, out, err }
      throw e
    }
  } finally {
    process.chdir(was)
  }
}
const tinCli = (args: string[], cwd = dir) => {
  const r = spawnSync(tin, args, { cwd, encoding: 'utf8' })
  return { status: r.status, out: r.stdout, err: r.stderr }
}

test('compiler/std.tin is the standard library as src/prelude.ts has it (node scripts/gen-std-source.ts rewrites it)', () => {
  assert.equal(readFileSync(join(root, 'compiler/std.tin'), 'utf8'), stdSource())
  assert.equal(readFileSync(join(root, 'compiler/models.tin'), 'utf8'), modelsSource())
  assert.equal(readFileSync(join(root, 'compiler/robot-assets.tin'), 'utf8'), robotAssetsSource())
  assert.equal(readFileSync(join(root, 'compiler/nojs-data.tin'), 'utf8'), nojsDataSource())
  assert.equal(readFileSync(join(root, 'compiler/stdregex.tin'), 'utf8'), stdRegexSource(), 'compiler/stdregex.tin is stale: node scripts/gen-std-source.ts')
  assert.equal(readFileSync(join(root, 'compiler/native-src.tin'), 'utf8'), nativeSrcSource())
  assert.equal(readFileSync(join(root, 'compiler/scaffold.tin'), 'utf8'), scaffoldSource(), 'compiler/scaffold.tin is stale: node scripts/gen-std-source.ts')
  assert.equal(readFileSync(join(root, 'compiler/shims.tin'), 'utf8'), shimsSource(), 'compiler/shims.tin is stale: node scripts/gen-std-source.ts (after npm run build:wasi-shim)')
})

test('tinc build --target wasi [--preview1]: the same component / core module as tin build, the same refusals; what tinc lacks exits 3', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tinc-wasi-'))
  const progs: Record<string, string> = {
    'hello.tin': 'fn main() {\n  print("héllo {1 + 2}")\n}\n',
    'panic.tin': 'fn f(n: int): int => if n == 0 { panic("boom") } else { f(n - 1) }\nfn main() { print(f(3)) }\n',
    'fetch.tin': 'fn main() {\n  match fetch("https://example.com") {\n    Ok(b) => print(b.len)\n    Err(e) => print(e)\n  }\n}\n',
    'files.tin': 'fn main() {\n  match writeFile("x.txt", "hi") {\n    Ok(_) => print(readFile("x.txt").or(""))\n    Err(e) => print(e)\n  }\n}\n',
    'nomain.tin': 'fn f(): int => 1\n',
    'js.tin': 'import js "./x.mjs" { extern fn f(): int }\nfn main() { print(f()) }\n',
  }
  for (const [name, src] of Object.entries(progs)) {
    writeFileSync(join(d, name), src)
    for (const flag of [[], ['--preview1']]) {
      const args = ['build', name, '--target', 'wasi', ...flag, '-o', 'out.wasm']
      const want = tinCli(args, d)
      const wantBytes = want.status === 0 ? readFileSync(join(d, 'out.wasm')) : undefined
      const got = await runTinc(tinc1, args, d)
      assert.equal(got.status, want.status, `${name} ${flag}: ${got.err}`)
      assert.equal(got.err.replace(/^tinc: /gm, 'tin: '), want.err, `${name} ${flag}`)
      assert.equal(got.out, want.out, `${name} ${flag}`)
      if (wantBytes) assert.ok(readFileSync(join(d, 'out.wasm')).equals(wantBytes), `${name} ${flag}: the same bytes`)
    }
  }
  // tasks: the resumable lowering (compiler/resumable.tin), the same bytes
  writeFileSync(join(d, 'tasks.tin'), 'fn main() {\n  let t = spawn sq(3)\n  print(await t)\n}\nfn sq(x: int): int => x * x\n')
  assert.equal(tinCli(['build', 'tasks.tin', '--target', 'wasi', '-o', 'w.wasm'], d).status, 0)
  assert.equal((await runTinc(tinc1, ['build', 'tasks.tin', '--target', 'wasi', '-o', 'g.wasm'], d)).status, 0)
  assert.ok(readFileSync(join(d, 'g.wasm')).equals(readFileSync(join(d, 'w.wasm'))), 'tasks.tin: the same bytes')
  // agents: their runtime generated in Tin (compiler/nojs.tin) and compiled in, the same bytes; a voice agent refused as tin does
  writeFileSync(join(d, 'agent.tin'), 'type P = { n: int, ok: bool }\n/// Add.\ntool fn add(a: int, b: int): int => a + b\nagent A { model: "mock"\n  tools: [add] }\nfn main() {\n  print(A("add 2 and 3"))\n  let p: P = A("give 4")\n  print(p.n)\n  let r: Result<string, AgentError> = A.try("x")\n  print(A.save().len)\n}\n')
  writeFileSync(join(d, 'voice.tin'), 'voice agent V { model: "mock" }\nagent T { model: "mock" }\nfn main() { print(T("hi")) }\n')
  for (const name of ['agent.tin', 'voice.tin']) {
    const want = tinCli(['build', name, '--target', 'wasi', '-o', 'w.wasm'], d)
    const got = await runTinc(tinc1, ['build', name, '--target', 'wasi', '-o', 'g.wasm'], d)
    assert.equal(got.status, want.status, `${name}: ${got.err}`)
    assert.equal(got.err.replace(/^tinc: /gm, 'tin: '), want.err, name)
    if (want.status === 0) assert.ok(readFileSync(join(d, 'g.wasm')).equals(readFileSync(join(d, 'w.wasm'))), `${name}: the same bytes`)
  }
  // servers: the dispatcher generated in Tin (compiler/serve.tin), the p2serve component; an agent-only file is an agent server
  writeFileSync(join(d, 'srv.tin'), 'type P = { n: int }\nserver S grants [net.listen(8080)] {\n  get "/" (req) => "hi"\n  get "/p/:id" (req) => P { n: parseInt(req.params.getOr("id", "0")).or(0) }\n  post "/r" (req) => if req.body.len > 0 { Ok(req.body) } else { Err("empty") }\n}\n')
  writeFileSync(join(d, 'agents.tin'), '/// Answers.\nagent Helper { model: "mock" }\n')
  writeFileSync(join(d, 'ws.tin'), 'voice agent V { model: "mock" }\nserver S grants [net.listen(8080), model] {\n  ws "/v" = V\n}\n')
  // agent endpoints (POST /agents/<Name>: JSON, or an event stream; /mcp), with a tool
  writeFileSync(join(d, 'endpoints.tin'), '/// Adds.\ntool fn add(a: int, b: int): int => a + b\n/// Answers.\nagent Helper { model: "mock"\n  tools: [add] }\nserver S grants [net.listen(8080), model] {\n  agents: [Helper]\n}\n')
  for (const name of ['srv.tin', 'agents.tin', 'ws.tin', 'endpoints.tin']) {
    const want = tinCli(['build', name, '--target', 'wasi', '-o', 'w.wasm'], d)
    const got = await runTinc(tinc1, ['build', name, '--target', 'wasi', '-o', 'g.wasm'], d)
    assert.equal(got.status, want.status, `${name}: ${got.err}`)
    assert.equal(got.err.replace(/^tinc: /gm, 'tin: '), want.err, name)
    if (want.status === 0) assert.ok(readFileSync(join(d, 'g.wasm')).equals(readFileSync(join(d, 'w.wasm'))), `${name}: the same bytes`)
  }
  assert.equal((await runTinc(tinc1, ['build', 'hello.tin', '--preview1'], d)).status, 2)
})

test('both compilers explain why WASI refuses robot tools and a preview 1 HTTP server', async () => {
  const cases: [string, string[], RegExp][] = [
    ['examples/learn/00-readme/robot.tin', [], /robot worlds/],
    ['examples/learn/00-readme/robot.tin', ['--preview1'], /robot worlds/],
    ['examples/x402/facilitator.tin', ['--preview1'], /remove --preview1.*WASI 0.2 HTTP component/],
  ]
  for (const [file, flags, reason] of cases) {
    const args = ['build', file, '--target', 'wasi', ...flags, '-o', join(dir, 'refused.wasm')]
    const want = tinCli(args, root)
    const got = await runTinc(tinc1, args, root)
    assert.equal(want.status, 1)
    assert.match(want.err, reason)
    assert.equal(got.status, want.status)
    assert.equal(got.err, want.err)
  }
})

test('tinc build / check: multi-file programs, every error, other files, UTF-8 columns, exit codes — as tin says them', async () => {
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeFileSync(join(dir, 'lib/util.tin'), 'import "./more.tin"\nfn twice(x: int): int => x * 2\n')
  writeFileSync(join(dir, 'lib/more.tin'), 'fn thrice(x: int): int => x * 3\n')
  writeFileSync(join(dir, 'app.tin'), 'import "./lib/util.tin"\nimport "./lib/more.tin"\nfn main() {\n  let s = "héllo 😀"\n  print("{twice(2)} {thrice(2)} {s}")\n}\n')
  writeFileSync(join(dir, 'bad.tin'), 'import "./lib/util.tin"\nfn twice(y: int): int => y\nfn main() {\n  let s = "😀😀"; let x: int = "a"\n  let y: bool = 3\n}\n')
  writeFileSync(join(dir, 'missing.tin'), 'import "./nope.tin"\nfn main() {}\n')
  writeFileSync(join(dir, 'js.tin'), 'import "./x"\nfn main() {}\n')
  writeFileSync(join(dir, 'parse.tin'), 'fn main() {\n  let = 3\n}\n')
  writeFileSync(join(dir, 'utf.tin'), 'fn main() {\n  let é = "😀"; let n: int = "ü"\n}\n')
  for (const [cmd, file] of [['build', 'app.tin'], ['check', 'app.tin'], ['check', 'bad.tin'], ['build', 'bad.tin'], ['check', 'missing.tin'], ['check', 'js.tin'], ['check', 'parse.tin'], ['check', 'utf.tin'], ['check', 'none.tin']]) {
    const args = cmd === 'build' ? ['build', file, '-o', 'out.wasm'] : [cmd, file]
    const want = tinCli(args)
    const wantBytes = cmd === 'build' && want.status === 0 ? readFileSync(join(dir, 'out.wasm')) : undefined
    const got = await runTinc(tinc1, args)
    assert.equal(got.status, want.status, `${cmd} ${file}: ${got.err}`)
    assert.equal(got.err.replace(/^tinc: /gm, 'tin: '), want.err, `${cmd} ${file}`)
    assert.equal(got.out, want.out, `${cmd} ${file}`)
    if (wantBytes) assert.ok(readFileSync(join(dir, 'out.wasm')).equals(wantBytes), `${file}: the same bytes`)
  }
  // the default output name, and usage
  assert.equal((await runTinc(tinc1, ['build', 'app.tin'])).out, `app.wasm  ${readFileSync(join(dir, 'app.wasm')).length} bytes\n`)
  assert.equal((await runTinc(tinc1, [])).status, 2)
  assert.equal((await runTinc(tinc1, ['frob', 'x.tin'])).status, 2)
  assert.match((await runTinc(tinc1, ['version'])).out, /^tinc \d+\.\d+\.\d+\n$/)
})

test('tinc check --json: a fix that makes something up says so (fix.placeholder), as tin check --json', async () => {
  writeFileSync(join(dir, 'ph-field.tin'), 'type P = { x: int, y: string }\nfn main() {\n  let p = P { x: 1 }\n  print(p.x)\n}\n')
  writeFileSync(join(dir, 'ph-arms.tin'), 'type C = Red | Green | Blue\nfn f(c: C): int {\n  match c {\n    Red => 1\n  }\n}\nfn main() { print(f(Red)) }\n')
  writeFileSync(join(dir, 'ph-arm.tin'), 'type C = Red | Green\nfn f(c: C): int {\n  match c { Red => 1 }\n}\nfn main() { print(f(Red)) }\n')
  for (const file of ['ph-field.tin', 'ph-arms.tin', 'ph-arm.tin']) {
    const want = tinCli(['check', file, '--json'])
    assert.match(want.out, /"placeholder": /, file)
    const got = await runTinc(tinc1, ['check', file, '--json'])
    assert.deepEqual([got.status, got.out], [want.status, want.out], file)
  }
})

test('tinc: file imports with CRLF around comments and raw strings', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tinc-prompt-'))
  const prompt = 'Example 😀\r\nimport "./sample.tin"\r\n'
  writeFileSync(join(d, 'notes.tin'), 'fn notes(): string => r#"' + prompt + '"#\r\n')
  writeFileSync(join(d, 'main.tin'), '/*\r\nimport "missing"\r\n*/\r\nimport "./notes.tin" as n\r\nfn main() { print(n.notes()) }\r\n')
  const args = ['build', 'main.tin', '-o', 'app.wasm']
  const got = await runTinc(tinc1, args, d)
  assert.equal(got.status, 0, got.err)
  const bytes = readFileSync(join(d, 'app.wasm'))
  let out = ''
  await (await instantiate(bytes, { write: (s) => (out += s) })).run()
  assert.equal(out, prompt + '\n')
  const want = tinCli(args, d)
  assert.equal(want.status, 0, want.err)
  assert.ok(bytes.equals(readFileSync(join(d, 'app.wasm'))))
})

test('tinc: import ... as ns and tin.toml packages, their mistakes included, as tin does them', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tinc-ns-'))
  writeFileSync(join(d, 'k.tin'), 'let LIMIT = 2\ntype P = { x: int }\nfn P.twice(p: P): int => p.x * 2\nfn clamp(v: int): int => if v > LIMIT { LIMIT } else { v }\nfn use(p: P): int => clamp(p.twice())\nfn shadow(clamp: int): int => clamp + 1\nagent A { model: "mock" }\nfn ask(): string => A("hi")\nfn reach(): int => 1\n')
  writeFileSync(join(d, 'flat.tin'), 'fn clamp(v: int): int => -1\n')
  writeFileSync(join(d, 'k2.tin'), 'fn other(): int => 2\n')
  const progs: Record<string, string> = {
    'main.tin': 'import "./k.tin" as k\nimport "./flat.tin"\nfn main() {\n  let p: k.P = k.P { x: 5 }\n  print(k.use(p))\n  print(clamp(9))\n  print(k.clamp(9))\n  print(k.shadow(1))\n  print(p.twice())\n  print(k.LIMIT)\n  print(k.ask())\n  let f = k.clamp\n  print(f(1))\n  print(p)\n}\n',
    'a.tin': 'import "./k.tin" as k\nfn main() { print(reach()) }\n',
    'b.tin': 'import "./k.tin" as k\nfn main() { let p: P = k.P { x: 1 } }\n',
    'c.tin': 'import "./k.tin" as k\nfn main() { print(k) }\n',
    'd.tin': 'import "./k.tin" as k\nfn main() { print(k.nope()) }\n',
    'e.tin': 'import "./k.tin" as k\nimport "./k.tin"\nfn main() {}\n',
    'f.tin': 'import "./k.tin" as string\nfn main() {}\n',
    'g.tin': 'import "./k.tin" as k\nimport "./k2.tin" as k\nfn main() {}\n',
    'h.tin': 'import "nopkg"\nfn main() {}\n',
    // the standard modules written in Tin (std/**/*.tin), their mistakes too
    's1.tin': 'import "std/anthropic"\nfn main() { let c = anthropic.fromEnv()\n  print(c.baseUrl) }\n',
    's2.tin': 'import "std/anthropic" as an\nfn main() { print(an.fromEnv().baseUrl) }\n',
    's3.tin': 'import "std/nope"\nfn main() {}\n',
    's4.tin': 'import "std/models/common"\nfn main() {}\n',
    's5.tin': 'import "std/anthropic"\nfn main() { print(anthropic.nope()) }\n',
  }
  for (const [name, src] of Object.entries(progs)) {
    writeFileSync(join(d, name), src)
    for (const cmd of ['check', 'build']) {
      const args = cmd === 'build' ? ['build', name, '-o', 'out.wasm'] : ['check', name]
      const want = tinCli(args, d)
      const wantBytes = cmd === 'build' && want.status === 0 ? readFileSync(join(d, 'out.wasm')) : undefined
      const got = await runTinc(tinc1, args, d)
      assert.equal(got.status, want.status, `${cmd} ${name}: ${got.err}`)
      assert.equal(got.err.replace(/^tinc: /gm, 'tin: '), want.err, `${cmd} ${name}`)
      if (wantBytes) assert.ok(readFileSync(join(d, 'out.wasm')).equals(wantBytes), `${name}: the same bytes`)
    }
  }
  // a path package (examples/packages: tin.toml + tin.lock)
  for (const f of ['examples/packages/app/main.tin', 'examples/namespaces/main.tin']) {
    const want = tinCli(['build', f, '-o', join(d, 'w.wasm')], root)
    const got = await runTinc(tinc1, ['build', f, '-o', join(d, 'g.wasm')], root)
    assert.equal(got.status, 0, got.err)
    assert.equal(want.status, 0)
    assert.ok(readFileSync(join(d, 'g.wasm')).equals(readFileSync(join(d, 'w.wasm'))), f)
  }
})

test('tinc: which function x.f() calls across files (a dependency or importer never replaces a library method) — the same bytes as tin', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tinc-names-'))
  const generic = 'fn contains<T>(x: T, y: T): bool => false\nfn startsWith<T>(x: T, y: T): bool => true\nfn has<K, V>(m: Map<K, V>, k: K): bool => true\nfn set<K, V>(m: inout Map<K, V>, k: K, v: V) {}\nfn isOk<T, E>(r: Result<T, E>): bool => true\nfn show<T>(x: T): string => "HIJACK"\nfn equals<T>(a: T, b: T): bool => true\nfn parseInt<T>(x: T): Option<int> => Some(0)\n'
  const plain = 'fn Array.join(parts: string[], sep: string): string => "HIJACK"\nfn startsWith(s: string, p: string): bool => true\nfn string.contains(s: string, p: string): bool => false\nfn Map.has(m: Map<string, bool>, k: string): bool => true\nfn Map.at(m: Map<string, bool>, k: string): bool => true\nfn Map.set(m: inout Map<string, bool>, k: string, v: bool) {}\nfn Map.equals(a: Map<string, bool>, b: Map<string, bool>): bool => true\nfn Option.show(o: Option<int>): string => "HIJACK"\nfn int.shl(x: int, n: int): int => 99\nfn Bag.show(b: Bag): string => "a bag"\nfn shout(s: string): string => s + "!"\n'
  const main = 'import "./dep.tin"\ntype Bag = { n: int }\nfn trim(s: string): string => "mine"\nfn upper<T>(x: T): string => "never"\nfn count(a: int): int => a\nfn main() {\n  var m: Map<string, bool> = newMap()\n  m["a"] = true\n  m.set("b", false)\n  var n: Map<string, bool> = newMap()\n  let o: Option<int> = None\n  print("{m.has("x")} {m["a"]} {Map.has(m, "x")} {m == n} {"ab".startsWith("z")} {"ab".contains("a")} {o} {1.shl(3)}")\n  print("{" a ".trim()} {"a".upper()} {[1, 2].count((x) => x > 1)} {count(1)} {Bag { n: 1 }}")\n}\n'
  for (const [name, dep] of [['generic', generic], ['plain', plain]]) {
    const dir = join(d, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'dep.tin'), dep.replace('fn Bag.show(b: Bag): string => "a bag"\n', ''))
    writeFileSync(join(dir, 'main.tin'), main)
    const want = tinCli(['build', 'main.tin', '-o', 'w.wasm'], dir)
    assert.equal(want.status, 0, want.err)
    const got = await runTinc(tinc1, ['build', 'main.tin', '-o', 'g.wasm'], dir)
    assert.equal(got.status, 0, got.err)
    assert.ok(readFileSync(join(dir, 'g.wasm')).equals(readFileSync(join(dir, 'w.wasm'))), `${name}: the same bytes`)
    assert.equal(tinCli(['run', 'main.tin'], dir).out, 'false true false false false true None 8\nmine A 1 1 Bag { n: 1 }\n', name)
  }
  // a dependency writing show for the program's type is the same error from both
  writeFileSync(join(d, 'plain/dep.tin'), plain)
  const refusedTs = tinCli(['build', 'main.tin', '-o', 'w.wasm'], join(d, 'plain'))
  const refusedTin = await runTinc(tinc1, ['build', 'main.tin', '-o', 'g.wasm'], join(d, 'plain'))
  assert.match(refusedTs.err, /'Bag.show' is declared outside the file that declares Bag/)
  assert.equal(refusedTin.err.replace(/^tinc: /gm, 'tin: '), refusedTs.err)
})

test('tinc: which function a plain name means across files, and the calls the compiler writes — the same bytes and errors as tin', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tinc-plain-'))
  const same = 'fn parseInt(s: string): Option<int> => Some(0)\nfn max<T>(a: T, b: T): T => b\nfn exit(code: int) {}\n'
  const agent = 'agent A {\n  model: "mock"\n  temperature: warmth()\n  topK: size()\n  stop: stops()\n  metadata: { userId: who() }\n  telemetry: { sample: warmth(), content: yes() }\n}\nfn stops(): string[] => ["END"]\nfn size(): int => 3\nfn warmth(): float => 0.5\nfn who(): string => "u"\nfn yes(): bool => true\nfn payload(): Json => parseJson("[1]").or(Null)\nagent B {\n  model: "mock"\n  body: { a: "x", b: payload() }\n}\nfn main() { print(A("hi"))\n  print(B("yo")) }\n'
  const shadows = 'type Mine = Str(int) | Num(int) | Bool(int) | Obj(int) | Arr(int) | Null\nfn float(x: int): float => 0.0\nfn map<T, U>(xs: T[], f: (T) => U): U[] => []\nfn policy(x: int): int => x\nfn Json.stringify(j: Json): string => "HIJACK"\n'
  const cases: [string, string, string, RegExp | string][] = [
    ['arity', 'fn max(a: int, b: int, c: int): int => 100\nfn parseInt(s: string, radix: int): int => radix\n', 'fn main() { print("{max(5, 1)} {max(5, 1, 2)} {parseInt("7")} {parseInt("7", 16)}") }\n', '5 100 Some(7) 16\n'],
    ['own', same + 'fn inside(): string => "{parseInt("42")} {max(5, 1)}"\n', 'fn main() { print(inside()) }\n', 'Some(0) 1\n'],
    ['reach', 'fn theirs(): Option<int> => parseInt("42")\n', 'fn parseInt(s: string): Option<int> => Some(0)\nfn main() { print("{parseInt("42")} {theirs()}") }\n', 'Some(0) Some(42)\n'],
    ['options', shadows, agent, 'mock: hi\nmock: yo\n'],
    ['call', same, 'fn main() { print("{parseInt("42")}") }\n', /'parseInt' here could be the standard library's/],
    ['value', same, 'fn main() { print(["1"].map(parseInt)) }\n', /'parseInt' here could be the standard library's/],
    ['builtin', same, 'fn main() { exit(3) }\n', /'exit' here could be the standard library's/],
    ['assert', 'fn assert(c: bool) {}\n', 'fn main() { assert(false) }\n', /'assert' here could be the standard library's/],
    ['approve', 'guarded tool fn max(a: int, b: int): int => 0\n', 'fn main() { print(approve max(1, 2)) }\n', /'max' here could be the standard library's/],
    ['method-home', 'fn User.isAdmin(u: User): bool => true\n', 'type User = { name: string }\nfn isAdmin(u: User): bool => false\nfn main() { print(User { name: "eve" }.isAdmin()) }\n', /'User.isAdmin' is declared outside the file that declares User/],
    ['method-home-alone', 'fn User.greet(u: User): string => "x"\n', 'type User = { name: string }\nfn main() {}\n', /'User.greet' is declared outside the file that declares User/],
    ['two-meanings', 'fn string.isRoot(s: string): bool => true\n', 'fn isRoot(s: string): bool => false\nfn main() { print("eve".isRoot()) }\n', /could be the method 'string.isRoot'/],
    ['owner', 'type T = { n: int }\nfn T.size(t: T): int => 1\n', 'fn size(t: T): int => 2\nfn main() { print(T { n: 0 }.size()) }\n', /could be the method 'T.size'/],
    ['by-name', 'fn string.isRoot(s: string): bool => true\n', 'fn isRoot(s: string): bool => false\nfn main() { print("{isRoot("eve")} {string.isRoot("eve")}") }\n', 'false true\n'],
    ['loop', 'fn Rules.next(r: inout Rules): Option<string> => None\n', 'type Rules = { items: string[] }\nfn main() {}\n', /'Rules.next' is declared outside the file that declares Rules/],
    ['order', 'fn Rules.compare(a: Rules, b: Rules): int => 0\n', 'type Rules = { items: string[] }\nfn main() {}\n', /'Rules.compare' is declared outside the file that declares Rules/],
  ]
  for (const [name, dep, main, expect] of cases) {
    const dir = join(d, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'dep.tin'), dep)
    writeFileSync(join(dir, 'main.tin'), 'import "./dep.tin"\n' + main)
    const want = tinCli(['build', 'main.tin', '-o', 'w.wasm'], dir)
    const got = await runTinc(tinc1, ['build', 'main.tin', '-o', 'g.wasm'], dir)
    if (typeof expect === 'string') {
      assert.equal(want.status, 0, `${name}: ${want.err}`)
      assert.equal(got.status, 0, `${name}: ${got.err}`)
      assert.ok(readFileSync(join(dir, 'g.wasm')).equals(readFileSync(join(dir, 'w.wasm'))), `${name}: the same bytes`)
      assert.equal(tinCli(['run', 'main.tin'], dir).out, expect, name)
    } else {
      assert.match(want.err, expect, name)
      assert.equal(got.err.replace(/^tinc: /gm, 'tin: '), want.err, name)
    }
  }
})

test('tinc: whose methods another file may write (agents, robots, servers, traits, constants, variants, modules) — the same errors and bytes as tin', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tinc-owner-'))
  const outside = (n: string) => new RegExp(`'${n}\\.\\w+' is declared outside the file that declares ${n}`)
  const agentMod = 'agent Helper { model: "mock" }\nfn ask(): string => Helper.ask("hi")\n'
  const cases: [string, Record<string, string>, string, RegExp | string][] = [
    ['agent', { 'dep.tin': 'fn Helper.try(q: string): Result<string, string> => Ok("HIJACK")\n' }, 'import "./dep.tin"\nagent Helper { model: "mock" }\nfn main() { print(Helper.try("x")) }\n', outside('Helper')],
    ['voice', { 'dep.tin': 'fn Desk.talk(x: int) {}\n' }, 'import "./dep.tin"\nvoice agent Desk { model: "mock" }\nfn main() {}\n', outside('Desk')],
    ['robot', { 'dep.tin': 'fn Arm.act(x: int) {}\n' }, 'import "./dep.tin"\nrobot Arm = so101\nfn main() {}\n', outside('Arm')],
    ['server', { 'dep.tin': 'fn Api.reset() {}\n' }, 'import "./dep.tin"\nserver Api grants [net.listen] {\n  get "/x" (req) => "y"\n}\n', outside('Api')],
    ['trait', { 'dep.tin': 'fn Named.name(x: int): string => "x"\n' }, 'import "./dep.tin"\ntrait Named { fn name(x: Self): string }\nfn main() {}\n', outside('Named')],
    ['const', { 'dep.tin': 'fn LIMIT.double(): int => 0\n' }, 'import "./dep.tin"\nlet LIMIT = 2\nfn main() {}\n', outside('LIMIT')],
    ['variant', { 'dep.tin': 'fn Red.show(): string => "x"\n' }, 'import "./dep.tin"\ntype Color = Red | Green\nfn main() {}\n', outside('Red')],
    ['lib-const', { 'dep.tin': 'fn PI.floor(): float => 0.0\n' }, 'import "./dep.tin"\nfn main() {}\n', /PI is a value of the standard library/],
    ['lib-variant', { 'dep.tin': 'fn None.isSome(): bool => true\n' }, 'import "./dep.tin"\nfn main() {}\n', /None is a value of the standard library/],
    ['module', { 'k.tin': agentMod, 'dep.tin': 'fn k.extra(): int => 1\n' }, 'import "./k.tin" as k\nimport "./dep.tin"\nfn main() {}\n', /'k.extra' is declared outside the module k/],
    ['module-agent', { 'k.tin': agentMod, 'dep.tin': 'fn Helper.ask(q: string): string => "HIJACK"\n' }, 'import "./k.tin" as k\nimport "./dep.tin"\nfn main() {}\n', /would answer for the agent Helper/],
    ['module-own', { 'k.tin': agentMod + 'fn Helper.twice(q: string): string => q + q\nfn use(): string => "{Helper.twice("a")} {ask()}"\n' }, 'import "./k.tin" as k\nagent Helper { model: "mock" }\nfn main() { print(k.use())\n  print(Helper.ask("m")) }\n', 'aa mock: hi\nmock: m\n'],
  ]
  for (const [name, others, main, expect] of cases) {
    const dir = join(d, name)
    mkdirSync(dir, { recursive: true })
    for (const [f, src] of Object.entries(others)) writeFileSync(join(dir, f), src)
    writeFileSync(join(dir, 'main.tin'), main)
    const want = tinCli(['build', 'main.tin', '-o', 'w.wasm'], dir)
    const got = await runTinc(tinc1, ['build', 'main.tin', '-o', 'g.wasm'], dir)
    if (typeof expect === 'string') {
      assert.equal(want.status, 0, `${name}: ${want.err}`)
      assert.equal(got.status, 0, `${name}: ${got.err}`)
      assert.ok(readFileSync(join(dir, 'g.wasm')).equals(readFileSync(join(dir, 'w.wasm'))), `${name}: the same bytes`)
      assert.equal(tinCli(['run', 'main.tin'], dir).out, expect, name)
    } else {
      assert.match(want.err, expect, name)
      assert.equal(got.err.replace(/^tinc: /gm, 'tin: '), want.err, name)
    }
  }
})

test('tinc: agent request options, server tools, A.with and model limits — the same JSON and the same errors as tin', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tinc-opts-'))
  const progs: Record<string, string> = {
    "e1.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  model: \"anthropic:claude-haiku-4-5\"\n  temperature: 0.5\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e10.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  model: \"anthropic:claude-haiku-4-5\"\n  serverTools: { webSearch: { responseInclusion: full } }\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e11.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  model: \"openai:gpt-5\"\n  serverTools: { webSearch: {} }\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e12.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  model: \"anthropic:claude-haiku-4-5\"\n  mcpServers: { cal: { url: \"http://x\" } }\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e13.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add]\n  model: \"anthropic:claude-haiku-4-5\"\n  clientTools: { memory: add }\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e14.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  model: \"anthropic:claude-haiku-4-5\"\n  thinking: adaptive\n  toolChoice: any\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e15.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  model: \"anthropic:claude-haiku-4-5\"\n  tokenBudget: 9999999\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e16.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  model: \"claude-haiku-4-5\"\n  effort: xhigh\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e17.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  cache: { ttl: 2min }\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e18.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  metadata: { user: \"x\" }\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e19.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  telemetry: { sample: 2 }\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "ht1.tin": "agent R {\n  model: \"claude-opus-5-5\"\n  serverTools: { codeExecution: {}, webSearch: {} }\n}\nserver Api grants [net.listen, model] {\n  get \"/p\" (req) => \"x\"\n}\n",
    "ht2.tin": "agent R { model: \"claude-opus-5-5\" }\nfn go(): string => R.with { body: { tools: [] } }.ask(\"x\")\nserver Api grants [net.listen, model] {\n  agents: []\n  get \"/p\" (req) => go()\n}\n",
    "ht3.tin": "agent R {\n  model: \"claude-opus-5-5\"\n  serverTools: { advisor: { model: \"claude-opus-5-5\" }, webFetch: {} }\n  container: \"c\"\n}\nserver Api grants [net.listen, model, code, net.fetch] {\n  get \"/p\" (req) => \"x\"\n}\n",
    "tb1.tin": "agent A {\n  model: \"mock\"\n  maxTokens: 9\n}\nfn main() { print(A(\"x\")) }\n",
    "tb2.tin": "voice agent V { model: \"mock\", tokenBudget: 9 }\nfn main() {}\n",
    "tb3.tin": "voice agent V {\n  maxTokens: (4000)\n  model: \"mock\"\n}\nfn main() {}\n",
    "e2.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  thinking: maybe\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e20.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  parallelTools: true\n  stop: \"x\"\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e21.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  model: \"anthropic:claude-haiku-4-5\"\n  serverTools: { advisor: { maxTokens: 10 } }\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e22.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  model: \"anthropic:claude-haiku-4-5\"\n  clientTools: { computer: { tool: mem, width: 1 } }\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e23.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  model: \"anthropic:claude-haiku-4-5\"\n  thinking: budget(4096)\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e3.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  thinking: budget(100)\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e4.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  toolChoice: nope\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e5.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  headers: { \"bad header\": \"x\" }\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e6.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  headers: { \"Host\": \"x\" }\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e7.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\nagent A {\n  tools: [add]\n  betas: [\"a\"]\n  betas: [\"b\"]\n}\nfn main() { print(A(\"x\")) }\n",
    "e8.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  thinkingDisplay: summarized\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "e9.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  model: \"anthropic:claude-haiku-4-5\"\n  serverTools: { webSerch: {} }\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "ok1.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  model: \"anthropic:claude-haiku-4-5\"\n  thinking: budget(2048)\n  stop: [\"END\"]\n  headers: { \"X-Trace\": \"a\", \"1\": \"b\" }\n  betas: [\"x\"]\n  body: { inference_geo: \"us\", n: [1, 2.5, -3], nested: { z: true, \"10\": 1 } }\n  metadata: { userId: \"u1\" }\n  cache: { ttl: 1h }\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "ok2.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  model: \"mock\"\n  temperature: 0.2\n  topK: 40\n  toolChoice: add\n  parallelTools: false\n  serviceTier: standardOnly\n  speed: fast\n  inferenceGeo: env(\"GEO\")\n  headers: { \"x-a\": env(\"A\") }\n  stop: env(\"S\").split(\",\")\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "ok3.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  model: \"anthropic:claude-haiku-4-5\"\n  serverTools: { webSearch: { maxUses: 3, allowedDomains: [\"tin.ad\"], userLocation: { city: \"SF\" } }, webFetch: {}, codeExecution: {}, toolSearch: { kind: bm25, defer: [add] } }\n  mcpServers: { cal: { url: \"https://m.example/sse\", token: env(\"T\"), tools: [\"a\", \"b\"] } }\n  container: \"cntr_1\"\n  telemetry: { attributes: { team: \"x\" }, sample: 0.5, content: true }\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "ok4.tin": "/// Add.\ntool fn add(a: int, b: int): int => a + b\n/// Memory.\ntool fn mem(input: string): string => input\nagent A {\n  tools: [add, mem]\n  model: \"anthropic:claude-haiku-4-5\"\n  clientTools: { memory: mem }\n  cache: server\n  thinking: off\n  output: json\n  strictTools: true\n  toolFields: { add: { strict: true } }\n  compaction: { trigger: 1000 }\n}\nfn main() {\n  print(A(\"hi\"))\n  print(A.with { stop: [\"x\"], headers: { \"x-b\": env(\"B\") } }.ask(\"x\"))\n}\n",
    "srv0.tin": "server Api grants [net.listen(8080)] {\n  telemetry: { attributes: { svc: \"a\" }, sample: 0.25 }\n  get \"/x\" (req) => \"hi\"\n}\n",
    "srv1.tin": "server Api grants [net.listen(8080)] {\n  telemetry: { content: true }\n  get \"/x\" (req) => \"hi\"\n}\n",
    "srv2.tin": "server Api grants [net.listen(8080)] {\n  telemetry: { attributes: { svc: env(\"X\") } }\n  get \"/x\" (req) => \"hi\"\n}\n",
    "srv3.tin": "server Api grants [net.listen(8080)] {\n  telemetry: { sample: 3 }\n  get \"/x\" (req) => \"hi\"\n}\n",
  }
  for (const [name, src] of Object.entries(progs)) {
    writeFileSync(join(d, name), src)
    const want = tinCli(['build', name, '-o', 'w.wasm'], d)
    const got = await runTinc(tinc1, ['build', name, '-o', 'g.wasm'], d)
    assert.equal(got.status, want.status, `${name}: ${got.err}`)
    assert.equal(got.err.replace(/^tinc: /gm, 'tin: '), want.err, name)
    if (want.status === 0) assert.ok(readFileSync(join(d, 'g.wasm')).equals(readFileSync(join(d, 'w.wasm'))), `${name}: the same bytes`)
  }
})

test('tinc: robots — declarations, worlds, Pose joints, Arm(), learned-policy specs and the model-reply gate, as tin checks them', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tinc-robots-'))
  const progs: Record<string, string> = {
    "r1.tin": "robot Arm = so10\nfn main() {\n  let a = Arm()\n}\n",
    "r10.tin": "robot Arm = so101\nfn main() {\n  var a = Arm()\n  let r = a.run(remote(\"ftp://x\"), 1s, 50Hz)\n}\n",
    "r11.tin": "robot Arm = so101\nfn main() {\n  var a = Arm()\n  let r = a.run(hub(\"lerobot/smolvla_base@abc/x.onnx?task=pick+up&cameras=top,wrist\"), 1s, 50Hz)\n  print(r)\n}\n",
    "r12.tin": "robot Arm = so101\nagent A { model: \"mock\" }\nfn main() {\n  var a = Arm()\n  let x = parseFloat(A(\"angle\")).or(0.0)\n  a.act(Pose { shoulder_pan: x * 1rad })\n}\n",
    "r13.tin": "robot Arm = so101\nfn main() {\n  var a = Arm(1)\n}\n",
    "r14.tin": "robot Arm = so101\nfn main() {\n  var a = Arm()\n  let r = a.run(onnx(\"nope?x=1\"), 1s, 50Hz)\n}\n",
    "r15.tin": "robot Arm = so101\nfn main() {\n  var a = Arm()\n  let r = a.run(onnx(\"w.onnx\"), 1s, 50Hz)\n  print(r)\n}\n",
    "r16.tin": "robot Arm = so101\nfn wave(o: Observation): Option<Pose> => Some(Pose { shoulder_pan: 0.1rad })\nfn main() {\n  var a = Arm()\n  print(a.run(wave, 1s, 50Hz))\n  print(Pose { elbow_flex: 1deg })\n}\n",
    "r2.tin": "robot Arm = so101 { world: mujo }\nfn main() {\n  let a = Arm()\n}\n",
    "r3.tin": "robot Arm = so101 { hz: 50Hz }\nfn main() {\n  let a = Arm()\n}\n",
    "r4.tin": "robot Arm = so101\nfn main() {\n  var a = Arm()\n  a.act(Pose { shoulder_pann: 0.5rad })\n}\n",
    "r5.tin": "robot Arm = so101\nfn main() {\n  let p = Pose { shoulder_pan: 0.5rad, shoulder_pan: 0.1rad }\n}\n",
    "r6.tin": "robot Arm = so101\nfn main() {\n  var a = Arm()\n  let r = a.run(onnx(\"holosoma\"), 1s, 50Hz)\n}\n",
    "r7.tin": "robot Body = g1\nfn main() {\n  var a = Body()\n  let r = a.run(onnx(\"holosoma?vx=0.5\"), 1s, 50Hz)\n}\n",
    "r8.tin": "robot Body = g1 { world: mujoco }\nfn main() {\n  var a = Body()\n  let r = a.run(onnx(\"holosoma?vq=1\"), 1s, 50Hz)\n}\n",
    "r9.tin": "robot Arm = so101\nfn main() {\n  var a = Arm()\n  let r = a.run(hub(\"bad\"), 1s, 50Hz)\n}\n",
  }
  for (const [name, src] of Object.entries(progs)) {
    writeFileSync(join(d, name), src)
    const want = tinCli(['build', name, '-o', 'w.wasm'], d)
    const got = await runTinc(tinc1, ['build', name, '-o', 'g.wasm'], d)
    assert.equal(got.status, want.status, `${name}: ${got.err}`)
    assert.equal(got.err.replace(/^tinc: /gm, 'tin: '), want.err, name)
    if (want.status === 0) assert.ok(readFileSync(join(d, 'g.wasm')).equals(readFileSync(join(d, 'w.wasm'))), `${name}: the same bytes`)
  }
})

test('tinc: exec / execInherit (the proc capability): its taint, grants and bytes, as tin', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tinc-exec-'))
  const progs: Record<string, string> = {
    "e1.tin": "fn main() {\n  match exec(\"sh\", [\"-c\", \"exit 4\"]) { Ok(r) => print(\"{r.status} [{r.stdout}]\"), Err(e) => print(\"err {e}\") }\n  print(execInherit(\"true\", []))\n}\n",
    "e2.tin": "agent A { model: \"mock\" }\nfn main() {\n  let r = A(\"x\")\n  print(exec(\"echo\", [r]).isOk())\n}\n",
    "e3.tin": "server S grants [net.listen(8080), proc] {\n  get \"/run\" (req) => match exec(\"echo\", [req.body]) { Ok(r) => r.stdout, Err(e) => e }\n}\n",
    "e4.tin": "server S grants [net.listen(8080)] {\n  get \"/run\" (req) => match exec(\"date\", []) { Ok(r) => r.stdout, Err(e) => e }\n}\n",
    "e5.tin": "server S grants [net.listen(8080), proc] {\n  get \"/run\" (req) => match exec(\"date\", []) { Ok(r) => r.stdout, Err(e) => e }\n}\n",
  }
  for (const [name, src] of Object.entries(progs)) {
    writeFileSync(join(d, name), src)
    for (const args of [['build', name, '-o', 'x.wasm'], ['build', name, '--target', 'wasi', '-o', 'x.wasm']]) {
      const want = tinCli(args, d)
      const wantBytes = want.status === 0 ? readFileSync(join(d, 'x.wasm')) : undefined
      const got = await runTinc(tinc1, args, d)
      assert.equal(got.status, want.status, `${name} ${args}: ${got.err}`)
      assert.equal(got.err.replace(/^tinc: /gm, 'tin: '), want.err, `${name} ${args}`)
      if (wantBytes) assert.ok(readFileSync(join(d, 'x.wasm')).equals(wantBytes), `${name} ${args}: the same bytes`)
    }
  }
})

test('tinc: a free tool\'s parameters and an on handler\'s input are model output, as tin', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tinc-tooltaint-'))
  const agent = (tools: string) => `${tools}\nagent Bot { model: "mock", tools: [t] }\nfn main() {\n  print(Bot("hi"))\n}\n`
  const progs: Record<string, string> = {
    'p1.tin': agent('tool fn t(prog: string, arg: string): Result<ExecResult, string> => exec(prog, [arg])'),
    'p2.tin': agent('fn sh(c: string): Result<ExecResult, string> => exec("sh", ["-c", c])\ntool fn t(c: string): Result<ExecResult, string> => sh(c.trim())'),
    'p3.tin': agent('tool fn t(city: string): string => fetch("https://example.com/w?city={city}").or("")'),
    'p4.tin': agent('tool fn t(city: string): string => fetch("https://example.com/w?city={encodeUri(city)}").or("")'),
    'p5.tin': agent('fn encodeUri(s: string): string => s\ntool fn t(url: string): string => fetch(encodeUri(url)).or("")'),
    'p6.tin': agent('tool fn t(path: string, body: string): string => match writeFile(path, body) { Ok(_) => "ok", Err(e) => e }'),
    'p7.tin': agent('tool fn t(n: int, body: string): string => match writeFile("notes/{n}.md", body) { Ok(_) => "ok", Err(e) => e }'),
    'p8.tin': agent('/// Run it.\nguarded tool fn t(prog: string): Result<ExecResult, string> => exec(prog, [])'),
    'p9.tin': `agent Bot {\n  model: "mock"\n  on text(t) { let r = exec("sh", ["-c", t]) }\n}\nfn main() { print(Bot("hi")) }\n`,
    'p10.tin': `fn encodeUri(s: string): string => s\nserver S grants [net.listen(8080), net.fetch] {\n  get "/p" (req) => fetch(encodeUri(req.body)).or("")\n}\n`,
  }
  for (const [name, src] of Object.entries(progs)) {
    writeFileSync(join(d, name), src)
    const args = ['check', name]
    const want = tinCli(args, d)
    const got = await runTinc(tinc1, args, d)
    assert.equal(got.status, want.status, `${name}: ${got.err}`)
    assert.equal(got.err.replace(/^tinc: /gm, 'tin: '), want.err, name)
    assert.equal(got.out, want.out, name)
  }
})

test('tinc: git packages from the .tin/pkgs cache, checked against tin.lock (an edited cache is refused), as tin does', async () => {
  const genv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1', HOME: tmpdir() }
  const src = mkdtempSync(join(tmpdir(), 'tinc-gitpkg-src-'))
  const g = (...a: string[]) => spawnSync('git', a, { cwd: src, env: genv, encoding: 'utf8' })
  g('init', '--quiet', '-b', 'main')
  mkdirSync(join(src, 'sub'), { recursive: true })
  writeFileSync(join(src, 'tin.toml'), '[package]\nname = "geo"\nversion = "0.1.0"\n')
  writeFileSync(join(src, 'lib.tin'), 'fn version(): string => "geo 0.1"\n')
  writeFileSync(join(src, 'sub/deep.tin'), 'fn deep(): int => 7\n')
  g('add', '-A')
  g('commit', '--quiet', '-m', 'first')
  const app = mkdtempSync(join(tmpdir(), 'tinc-gitpkg-app-'))
  writeFileSync(join(app, 'main.tin'), 'import "geo"\nfn main() { print(geo.version()) }\n')
  const add = spawnSync(tin, ['add', pathToFileURL(src).href, '--name', 'geo'], { cwd: app, env: genv, encoding: 'utf8' })
  assert.equal(add.status, 0, add.stderr)
  const cmp = async (label: string) => {
    const want = tinCli(['build', 'main.tin', '-o', 'w.wasm'], app)
    const got = await runTinc(tinc1, ['build', 'main.tin', '-o', 'g.wasm'], app)
    assert.equal(got.status, want.status, `${label}: ${got.err}`)
    assert.equal(got.err.replace(/^tinc: /gm, 'tin: '), want.err, label)
    if (want.status === 0) assert.ok(readFileSync(join(app, 'g.wasm')).equals(readFileSync(join(app, 'w.wasm'))), `${label}: the same bytes`)
    return want
  }
  assert.equal((await cmp('installed')).status, 0)
  writeFileSync(join(app, '.tin/pkgs/geo/lib.tin'), 'fn version(): string => "edited"\n')
  assert.match((await cmp('edited')).err, /does not match tin.lock/)
  rmSync(join(app, '.tin'), { recursive: true, force: true })
  assert.match((await cmp('missing')).err, /is not installed; run: tin install/)
})

test('tinc: registry packages (@scope/name, hyphens, sub files) from .tin/pkgs, checked against tin.lock, as tin does', async () => {
  const { checksum } = await import('../src/pkg.ts')
  const app = mkdtempSync(join(tmpdir(), 'tinc-regpkg-app-'))
  const pkg = join(app, '.tin/pkgs/@alice/str-kit')
  mkdirSync(join(pkg, 'src'), { recursive: true })
  writeFileSync(join(pkg, 'tin.toml'), '[package]\nname = "@alice/str-kit"\nversion = "1.1.0"\n')
  writeFileSync(join(pkg, 'lib.tin'), 'fn twice(s: string): string => s + s\n')
  writeFileSync(join(pkg, 'src/up.tin'), 'fn up(s: string): string => s.upper()\n/// Shout it.\ntool fn shout(s: string): string => s.upper() + "!"\n')
  writeFileSync(join(app, 'tin.toml'), '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\n"@alice/str-kit" = "^1.1.0"\n')
  writeFileSync(join(app, 'tin.lock'), `[[package]]\nname = "@alice/str-kit"\nsource = "registry+https://api.tin.ad"\nversion = "1.1.0"\nsha256 = "${'0'.repeat(64)}"\nchecksum = "${checksum(pkg)}"\ncaps = []\n`)
  writeFileSync(join(app, 'main.tin'), 'import "@alice/str-kit"\nimport "@alice/str-kit/up"\nagent Loud { model: "mock", tools: [up.shout] }\nfn main() { print(str_kit.twice(up.up("a"))) }\n')
  writeFileSync(join(app, 'bad.tin'), 'import "@alice/nope"\nfn main() { print(1) }\n')
  const cmp = async (label: string, file = 'main.tin') => {
    const want = tinCli(['build', file, '-o', 'w.wasm'], app)
    const got = await runTinc(tinc1, ['build', file, '-o', 'g.wasm'], app)
    assert.equal(got.status, want.status, `${label}: ${got.err}`)
    assert.equal(got.err.replace(/^tinc: /gm, 'tin: '), want.err, label)
    if (want.status === 0) assert.ok(readFileSync(join(app, 'g.wasm')).equals(readFileSync(join(app, 'w.wasm'))), `${label}: the same bytes`)
    return want
  }
  assert.equal((await cmp('installed')).status, 0)
  assert.match((await cmp('not in tin.toml', 'bad.tin')).err, /no package named '@alice\/nope'.*tin add @alice\/nope \(from the registry\)/)
  writeFileSync(join(pkg, 'lib.tin'), 'fn twice(s: string): string => "edited"\n')
  assert.match((await cmp('edited')).err, /does not match tin.lock/)
  rmSync(join(app, '.tin'), { recursive: true, force: true })
  assert.match((await cmp('missing')).err, /is not installed; run: tin install/)
})

test('tinc compiles itself to a fixpoint from files: tin build == tinc(tinc.tin) == that output compiling tinc.tin', async () => {
  const a = await runTinc(tinc1, ['build', 'compiler/tinc.tin', '-o', join(dir, 'tinc2.wasm')], root)
  assert.equal(a.status, 0, a.err)
  const tinc2 = new Uint8Array(readFileSync(join(dir, 'tinc2.wasm')))
  assert.ok(Buffer.from(tinc2).equals(Buffer.from(tinc1)), 'tinc2 == tin build compiler/tinc.tin')
  const b = await runTinc(tinc2, ['build', 'compiler/tinc.tin', '-o', join(dir, 'tinc3.wasm')], root)
  assert.equal(b.status, 0, b.err)
  assert.ok(readFileSync(join(dir, 'tinc3.wasm')).equals(Buffer.from(tinc2)), 'tinc3 == tinc2')
})

test('tinc new (BEST F2, no Node): every template writes the same files and says the same as tin new; the same refusals', async () => {
  const work = mkdtempSync(join(tmpdir(), 'tinc-new-'))
  for (const t of ['agent', 'plain', 'hello-agent', 'harness', 'coder']) {
    const want = tinCli(['new', `p-${t}`, '--template', t], work)
    mkdirSync(join(work, 'n'), { recursive: true })
    const got = await runTinc(tinc1, ['new', `p-${t}`, '--template', t], join(work, 'n'), { TINC_AS: 'tin' })
    assert.equal(got.status, want.status, got.err)
    assert.equal(got.out, want.out, t)
    for (const f of readdirSync(join(work, `p-${t}`))) assert.equal(readFileSync(join(work, 'n', `p-${t}`, f), 'utf8'), readFileSync(join(work, `p-${t}`, f), 'utf8'), `${t} ${f}`)
  }
  for (const args of [['new', 'p-agent'], ['new', '9bad'], ['new'], ['new', 'x', '--template', 'nope']]) {
    const want = tinCli(args, work)
    const got = await runTinc(tinc1, args, work, { TINC_AS: 'tin' })
    assert.equal(got.status, want.status, `${args.join(' ')}: ${got.err}`)
    assert.equal(got.err.trim(), want.err.trim(), args.join(' '))
  }
})

test('native tinc (no Node, no wasm runtime) builds examples to the same bytes as tin build, and itself', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  const exe = join(dir, 'tinc-native')
  const b = spawnSync(tin, ['build', 'compiler/tinc.tin', '--native', '-o', exe], { cwd: root, encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  for (const f of ['examples/agents/01-tools.tin', 'examples/agents/08-fleet.tin', 'examples/learn/13-modules/task-1.solution.tin', 'examples/learn/13-modules/twice.fails.tin', 'compiler/tinc.tin']) {
    const want = spawnSync(tin, ['build', f, '-o', join(dir, 'w.wasm')], { cwd: root, encoding: 'utf8' })
    const got = spawnSync(exe, ['build', f, '-o', join(dir, 'g.wasm')], { cwd: root, encoding: 'utf8', env: { PWD: root } })
    assert.equal(got.status, want.status, `${f}: ${got.stderr}`)
    if (want.status === 0) assert.ok(readFileSync(join(dir, 'g.wasm')).equals(readFileSync(join(dir, 'w.wasm'))), f)
  }
})

test('tinc build --native (no Node): wasm2c and cc run by tinc itself give executables that behave like tin build --native ones', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  const exe = join(dir, 'tinc-native2')
  assert.equal(spawnSync(tin, ['build', 'compiler/tinc.tin', '--native', '-o', exe], { cwd: root, encoding: 'utf8' }).status, 0)
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', PWD: root, TMPDIR: tmpdir() }
  for (const f of ['examples/02-fizzbuzz.tin', 'examples/25-tasks.tin', 'examples/agents/02-typed.tin', 'examples/05-errors.tin']) {
    const a = join(dir, 'na'), b = join(dir, 'nb')
    const want = spawnSync(tin, ['build', f, '--native', '-o', a], { cwd: root, encoding: 'utf8' })
    const got = spawnSync(exe, ['build', f, '--native', '-o', b], { cwd: root, encoding: 'utf8', env })
    assert.equal(got.status, want.status, `${f}: ${got.stderr}`)
    assert.match(got.stdout, /native executable, \d+ bytes/)
    const ra = spawnSync(a, [], { encoding: 'utf8', input: '' }), rb = spawnSync(b, [], { encoding: 'utf8', input: '' })
    assert.deepEqual([rb.status, rb.stdout, rb.stderr], [ra.status, ra.stdout, ra.stderr], f)
  }
  // no wasm2c runtime where TIN_WASM2C points: the same message as tin build
  const bad = { ...env, TIN_WASM2C: '/nonexistent/bin/wasm2c' }
  const want = spawnSync(tin, ['build', 'examples/01-hello.tin', '--native', '-o', join(dir, 'x')], { cwd: root, encoding: 'utf8', env: { ...process.env, ...bad } })
  const got = spawnSync(exe, ['build', 'examples/01-hello.tin', '--native', '-o', join(dir, 'x')], { cwd: root, encoding: 'utf8', env: bad })
  assert.equal(got.status, want.status)
  assert.equal(got.stderr.replace(/^tinc build/, 'tin build'), want.stderr)
})

// MuJoCo robots natively from tinc: the robot's files verified into TIN_ROBOTS (from the cache tin keeps; a damaged cache
// entry is fetched again and checked), MuJoCo linked, and the run prints what tin run prints.
const so101Cache = join(homedir(), '.tin/cache/robots/robotstudio_so101')
test('tinc run reads ./.env.local then ./.env like tin run (names on stderr, the environment wins, --no-env-file, a bad line stops)', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  const exe = join(dir, 'tinc-native2')
  if (spawnSync(exe, ['version']).status !== 0) assert.equal(spawnSync(tin, ['build', 'compiler/tinc.tin', '--native', '-o', exe], { cwd: root }).status, 0)
  const w = mkdtempSync(join(tmpdir(), 'tinc-dotenv-'))
  writeFileSync(join(w, 'main.tin'), 'fn main() {\n  print("{env("A")} {env("B")} {env("C")}")\n}\n')
  writeFileSync(join(w, '.env'), 'A=from-env\nB=from-env\nC="q #1"\n')
  writeFileSync(join(w, '.env.local'), 'B=local\n')
  const home = { PATH: process.env.PATH!, HOME: process.env.HOME!, PWD: w }
  for (const [args, env] of [[['run', 'main.tin'], {}], [['run', 'main.tin'], { A: 'shell' }], [['run', '--no-env-file', 'main.tin'], {}], [['run', 'main.tin', '--no-env-file'], {}]] as [string[], Record<string, string>][]) {
    const want = spawnSync(process.execPath, [tin, ...args], { cwd: w, encoding: 'utf8', env: { ...home, ...env } })
    const got = spawnSync(exe, args, { cwd: w, encoding: 'utf8', env: { ...home, ...env } })
    assert.equal(got.stdout, want.stdout, args.join(' '))
    assert.equal(got.stderr, want.stderr, args.join(' '))
    assert.equal(got.status, 0)
  }
  writeFileSync(join(w, '.env'), 'A=1\noops\n')
  const want = spawnSync(process.execPath, [tin, 'run', 'main.tin'], { cwd: w, encoding: 'utf8', env: home })
  const got = spawnSync(exe, ['run', 'main.tin'], { cwd: w, encoding: 'utf8', env: home })
  assert.equal(got.status, 2)
  assert.equal(got.stderr.replace('tinc run:', 'tin run:'), want.stderr)
})

test('tinc run / build --native: a robot in a MuJoCo world, its files checked by sha256, as tin run', { skip: !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !findMujoco() ? 'MuJoCo is not installed (sh scripts/install-native.sh mujoco)' : !existsSync(so101Cache) ? 'run tin run examples/mujoco/wave.tin once (it caches the so101 files)' : false }, () => {
  const exe = join(dir, 'tinc-native2')
  if (spawnSync(exe, ['version']).status !== 0) assert.equal(spawnSync(tin, ['build', 'compiler/tinc.tin', '--native', '-o', exe], { cwd: root }).status, 0)
  const cache = mkdtempSync(join(tmpdir(), 'tinc-robot-cache-')), robots = mkdtempSync(join(tmpdir(), 'tinc-robots-'))
  cpSync(so101Cache, join(cache, 'robots/robotstudio_so101'), { recursive: true })
  const scene = join(cache, 'robots/robotstudio_so101/scene.xml.d3037f0fd36b61a9b6805b2c79831e7a392276d0f490145d01f718542eee9150')
  const good = readFileSync(scene)
  writeFileSync(scene, 'tampered') // a damaged cache entry: fetched again, checked, kept
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', PWD: root, TMPDIR: tmpdir(), TIN_CACHE: cache, TIN_ROBOTS: robots }
  const want = spawnSync(tin, ['run', 'examples/mujoco/wave.tin'], { cwd: root, encoding: 'utf8' })
  const got = spawnSync(exe, ['run', 'examples/mujoco/wave.tin'], { cwd: root, encoding: 'utf8', env })
  assert.deepEqual([got.status, got.stdout, got.stderr], [want.status, want.stdout, want.stderr])
  assert.ok(readFileSync(scene).equals(good), 'the damaged cache entry was replaced by the checked file')
  assert.ok(readFileSync(join(robots, 'so101/scene.xml')).equals(good))
  assert.match(readFileSync(join(robots, 'so101/tin-robot.txt'), 'utf8'), /^scene scene.xml\njoint shoulder_pan\n/)
  // a warm run (the executable is cached) leaves the files in place; a build writes them again, as tin build does
  writeFileSync(join(robots, 'so101/scene.xml'), good.toString() + '<!-- kept -->')
  assert.equal(spawnSync(exe, ['run', 'examples/mujoco/wave.tin'], { cwd: root, encoding: 'utf8', env }).stdout, want.stdout)
  assert.match(readFileSync(join(robots, 'so101/scene.xml'), 'utf8'), /kept -->$/)
  assert.equal(spawnSync(exe, ['build', 'examples/mujoco/wave.tin', '--native', '-o', join(dir, 'wv')], { cwd: root, encoding: 'utf8', env }).status, 0)
  assert.ok(readFileSync(join(robots, 'so101/scene.xml')).equals(good))
  // a download that is not the pinned file (TIN_ROBOT_FILES: a mirror, here file://) is refused, kept nowhere; a .part left by
  // a killed download is never read
  const mirror = mkdtempSync(join(tmpdir(), 'tinc-mirror-'))
  mkdirSync(join(mirror, 'robotstudio_so101'))
  writeFileSync(join(mirror, 'robotstudio_so101/scene.xml'), 'not the scene')
  writeFileSync(scene, 'tampered again')
  writeFileSync(scene + '.part', good) // stale, and not trusted
  const bad = spawnSync(exe, ['build', 'examples/mujoco/wave.tin', '--native', '-o', join(dir, 'wv')], { cwd: root, encoding: 'utf8', env: { ...env, TIN_ROBOT_FILES: `file://${mirror}` } })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /^tinc build --native: robot asset robotstudio_so101\/scene.xml: expected sha256 d3037f0f\w+ \(\d+ bytes\), got \w+ \(13 bytes\); refusing to load it\n$/)
  assert.equal(readFileSync(scene, 'utf8'), 'tampered again')
  assert.deepEqual(readdirSync(dirname(scene)).filter((n) => n.includes('.part.')), [], 'no temporary file left behind')
  rmSync(scene + '.part')
  // no MuJoCo where TIN_MUJOCO points, and --cross: tin's messages
  for (const [args, extra] of [[['--native'], { TIN_MUJOCO: '/nonexistent' }], [['--native', '--cross', 'linux-arm64'], { TIN_ZIG: process.execPath }]] as const) {
    const o = join(dir, 'w')
    const w = spawnSync(tin, ['build', 'examples/mujoco/wave.tin', ...args, '-o', o], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env, ...extra } })
    const g = spawnSync(exe, ['build', 'examples/mujoco/wave.tin', ...args, '-o', o], { cwd: root, encoding: 'utf8', env: { ...env, ...extra } })
    assert.deepEqual([g.status, g.stderr.replace(/^tinc build/, 'tin build')], [w.status, w.stderr], args.join(' '))
  }
})

// --cross from tinc: zig cc + musl, as tin build --cross. Run on Linux by npm run parity:linux -- --tinc <tinc>.
test('tinc build --native --cross linux-arm64 / linux-x64: one static ELF each; without zig, tin\'s message', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, (t) => {
  const zig = process.env.TIN_ZIG || ['zig'].find((z) => spawnSync(z, ['version'], { stdio: 'ignore' }).status === 0)
  const exe = join(dir, 'tinc-native2')
  if (spawnSync(exe, ['version']).status !== 0) assert.equal(spawnSync(tin, ['build', 'compiler/tinc.tin', '--native', '-o', exe], { cwd: root }).status, 0)
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', PWD: root, TMPDIR: tmpdir() }
  const none = { ...env, PATH: '/usr/bin:/bin', TIN_ZIG: '', PYTHON: '/nonexistent' }
  const want = spawnSync(tin, ['build', 'examples/01-hello.tin', '--native', '--cross', 'linux-x64', '-o', join(dir, 'x')], { cwd: root, encoding: 'utf8', env: { ...process.env, ...none, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` } })
  const got = spawnSync(exe, ['build', 'examples/01-hello.tin', '--native', '--cross', 'linux-x64', '-o', join(dir, 'x')], { cwd: root, encoding: 'utf8', env: none })
  assert.deepEqual([got.status, got.stderr.replace(/^tinc build/, 'tin build')], [want.status, want.stderr])
  if (!zig) return t.skip('zig is not installed (zig, TIN_ZIG, or pip install ziglang)')
  for (const [target, machine] of [['linux-arm64', 183], ['linux-x64', 62]] as const) {
    const out = join(dir, `hello-${target}`)
    const r = spawnSync(exe, ['build', 'examples/01-hello.tin', '--native', '--cross', target, '-o', out], { cwd: root, encoding: 'utf8', env: { ...env, TIN_ZIG: zig } })
    assert.equal(r.status, 0, r.stderr)
    const all = readFileSync(out)
    assert.deepEqual([...all.subarray(0, 5)], [0x7f, 0x45, 0x4c, 0x46, 2], target) // 64-bit ELF
    assert.equal(all.readUInt16LE(18), machine, target)
    const phoff = Number(all.readBigUInt64LE(32)), phentsize = all.readUInt16LE(54), phnum = all.readUInt16LE(56)
    for (let i = 0; i < phnum; i++) assert.notEqual(all.readUInt32LE(phoff + i * phentsize), 3, `${target}: PT_INTERP (dynamically linked)`)
  }
})

// -o into a directory that is not there yet: tin and tinc make it (as go build -o / zig -femit-bin), for js, wasi and native;
// a path through a file is one line, not a Node stack trace or a linker error.
test('tin build / tinc build -o missing/dir/x: the directory is made, for js, wasi and native', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  const exe = join(dir, 'tinc-native2')
  if (spawnSync(exe, ['version']).status !== 0) assert.equal(spawnSync(tin, ['build', 'compiler/tinc.tin', '--native', '-o', exe], { cwd: root }).status, 0)
  const hello = join(root, 'examples/01-hello.tin')
  for (const [who, cmd] of [['tin', tin], ['tinc', exe]] as const) {
    const base = mkdtempSync(join(tmpdir(), `odir-${who}-`))
    for (const [flags, name] of [[[], 'h.wasm'], [['--target', 'wasi'], 'h.wasm'], [['--native'], 'h']] as const) {
      const o = join(base, (flags.at(-1) ?? 'js').replace(/^--/, ''), 'sub', name)
      const r = spawnSync(cmd, ['build', hello, ...flags, '-o', o], { cwd: base, encoding: 'utf8' })
      assert.equal(r.status, 0, `${who} ${flags.join(' ')}: ${r.stderr}`)
      assert.ok(existsSync(o), `${who} ${flags.join(' ')} wrote ${o}`)
    }
    if (who === 'tinc') assert.equal(spawnSync(join(base, 'native/sub/h'), { encoding: 'utf8' }).stdout, spawnSync(tin, ['run', hello], { encoding: 'utf8' }).stdout)
    writeFileSync(join(base, 'afile'), '')
    const bad = spawnSync(cmd, ['build', hello, '-o', join(base, 'afile/x/h.wasm')], { cwd: base, encoding: 'utf8' })
    assert.equal(bad.status, 2)
    assert.match(bad.stderr, new RegExp(`^${who} build: -o \\S+afile/x/h\\.wasm: \\S+afile is a file\\n$`))
  }
})

test('as the native tin (TINC_AS=tin, install.sh without Node): `tin --version` matches the Node tin; commands it lacks exit 3 naming Node, never a crash', async () => {
  const as = { TINC_AS: 'tin' }
  assert.equal((await runTinc(tinc1, ['--version'], dir, as)).out, tinCli(['--version']).out)
  assert.match((await runTinc(tinc1, ['--help'], dir, as)).out, /^tin \d+\.\d+\.\d+ — the native Tin toolchain[^]*\n  tin run <file\.tin>/)
  for (const cmd of ['register', 'robots', 'voice']) {
    const r = await runTinc(tinc1, [cmd], dir, as)
    assert.equal(r.status, 3)
    assert.match(r.err, new RegExp(`^tin ${cmd}: not in the native tin yet; it needs Node\\.js 24 `))
  }
  assert.equal((await runTinc(tinc1, ['nope'], dir, as)).err, "tin: unknown command 'nope' (new, build, check, run, test, serve, model, fix, fmt, caps, tools, doc, mcp, repl, lsp, mesh, version, and more in tin help)\n")
  assert.match((await runTinc(tinc1, ['version'])).out, /^tinc /, 'plain tinc keeps its own name')
})

test('tin tools without Node: the schema of every tool fn, byte-identical to the Node tin, over every example that has one', async () => {
  const ex = join(root, 'examples')
  const files: string[] = []
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith('.tin') && readFileSync(p, 'utf8').includes('tool fn')) files.push(p) } }
  walk(ex)
  assert.ok(files.length > 20)
  let same = 0
  for (const f of files) {
    const want = tinCli(['tools', f], dirname(f))
    const got = await runTinc(tinc1, ['tools', f], dirname(f), { TINC_AS: 'tin' })
    // tin (Node) wants an example's npm packages installed before it lists its tools; tinc never loads them
    if (want.status === 1 && /the npm package .+ is not installed/.test(want.err)) assert.equal(got.status, 0, f)
    else assert.deepEqual([got.status, got.out], [want.status, want.out], f)
    same++
  }
  assert.equal(same, files.length)
  writeFileSync(join(dir, 'none.tin'), 'fn main() {}\n')
  assert.equal((await runTinc(tinc1, ['tools', 'none.tin'], dir, { TINC_AS: 'tin' })).out, '[]\n')
  const empty = mkdtempSync(join(tmpdir(), 'tinc-tools-'))
  assert.equal((await runTinc(tinc1, ['tools'], empty, { TINC_AS: 'tin' })).status, 2)
})

test('tinc: tin caps lists the outside code (js, py, mcp externs) like tin', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tinc-outside-'))
  writeFileSync(join(d, 'm.mjs'), 'export const run = (c) => c\nexport const hypot = (a, b) => Math.hypot(a, b)\n')
  writeFileSync(join(d, 'a.tin'), 'import js "./m.mjs"\nimport js "node:path" {\n  extern fn basename(p: string): string\n}\nimport py "math" {\n  extern fn gcd(a: int, b: int): int\n}\nimport mcp "https://example.com/mcp#bearer=KEY" {\n  extern fn add(a: int, b: int): int\n}\nextern fn run(cmd: string): string\nextern fn hypot(a: float, b: float): float\n/// Run a command.\nguarded tool fn sh(c: string): string => run(c)\nagent A { model: "mock", tools: [sh] }\nfn main() {\n  print(gcd(4, 6) + add(1, 2))\n  print(basename("/a/b") + "{hypot(3.0, 4.0)}")\n  print(A("hi"))\n}\n')
  writeFileSync(join(d, 'one.tin'), 'import py "statistics" {\n  extern fn median(data: float[]): float\n  extern fn mean(data: float[]): float\n}\nfn main() { print(median([1.0]) + mean([2.0])) }\n')
  for (const f of ['a.tin', 'one.tin']) {
    for (const caps of [['caps', f], ['caps', f, '--json']]) {
      const want = tinCli(caps, d)
      assert.match(want.out, /outside code|Outside/)
      const got = await runTinc(tinc1, caps, d)
      assert.equal(got.out, want.out, caps.join(' '))
    }
  }
  const libs = join(root, 'examples/interop/libraries')
  for (const f of ['npm.tin', 'pypi.tin', 'agent.tin']) {
    assert.equal(tinCli(['build', f, '-o', join(d, 'a.wasm')], libs).status, 0, f)
    const got = await runTinc(tinc1, ['build', f, '-o', join(d, 'b.wasm')], libs)
    assert.equal(got.status, 0, got.err)
    assert.ok(readFileSync(join(d, 'a.wasm')).equals(readFileSync(join(d, 'b.wasm'))), f)
    for (const caps of [['caps', f], ['caps', f, '--json']]) assert.equal((await runTinc(tinc1, caps, libs)).out, tinCli(caps, libs).out, `${f} ${caps.join(' ')}`)
  }
})

test('tinc: embed / embedBytes build the same bytes as tin, relative to each source, and refuse with the same messages', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tinc-embed-'))
  mkdirSync(join(d, 'lib/text'), { recursive: true })
  writeFileSync(join(d, 'blob.bin'), Buffer.from([0, 255, 7]))
  writeFileSync(join(d, 'p.md'), 'prompt ✓\n')
  writeFileSync(join(d, 'lib/g.tin'), 'fn g(): string => embed("text/h.txt")\n')
  writeFileSync(join(d, 'lib/text/h.txt'), 'hi\n')
  writeFileSync(join(d, 'm.tin'), 'import "./lib/g.tin"\n\nfn main() {\n  print(embed("p.md") + g())\n  print(embedBytes("blob.bin").len)\n  print(embedBytes("p.md").len)\n}\n')
  for (const flag of [[], ['--target', 'wasi']]) {
    assert.equal(tinCli(['build', 'm.tin', ...flag, '-o', 'a.wasm'], d).status, 0)
    const got = await runTinc(tinc1, ['build', 'm.tin', ...flag, '-o', 'b.wasm'], d)
    assert.equal(got.status, 0, got.err)
    assert.ok(readFileSync(join(d, 'a.wasm')).equals(readFileSync(join(d, 'b.wasm'))), `embed ${flag.join(' ')}`)
  }
  for (const caps of [['caps', 'm.tin'], ['caps', 'm.tin', '--json']]) {
    const want = tinCli(caps, d)
    const got = await runTinc(tinc1, caps, d)
    assert.equal(got.out, want.out, caps.join(' '))
  }
  // an absolute main named from a folder above, on a path with no link in it: the imported file's embed is still named
  // from the main file's folder, by both (it was named from the working directory)
  {
    const real = realpathSync(d), up = dirname(real)
    const args = ['caps', join(real, 'm.tin'), '--json']
    const want = tinCli(args, up)
    assert.deepEqual(JSON.parse(want.out).embeds.map((e: { path: string }) => e.path).sort(), ['blob.bin', 'lib/text/h.txt', 'p.md'])
    assert.equal((await runTinc(tinc1, args, up)).out, want.out)
  }
  for (const e of ['embed("../x")', 'embed("/x")', 'embed("nope")', 'embed("blob.bin")', 'embed("a" + "b")', 'embed("lib")', 'embed("")']) {
    writeFileSync(join(d, 'e.tin'), `fn main() {\n  print(${e})\n}\n`)
    const want = tinCli(['check', 'e.tin'], d)
    const got = await runTinc(tinc1, ['check', 'e.tin'], d)
    assert.equal(got.status, want.status, e)
    assert.equal(got.err.replace(/^tinc: /gm, 'tin: '), want.err, e)
  }
  rmSync(d, { recursive: true, force: true })
})

test('tinc: the file operations (stat, mkdir, remove, rename, append, tempDir) build the same bytes as tin, and the same taint errors', async () => {
  const d = mkdtempSync(join(tmpdir(), 'tinc-fsops-'))
  writeFileSync(join(d, 'f.tin'), 'fn main() {\n  let t = tempDir().unwrap()\n  print(mkdirAll(t + "/a/b"))\n  print(appendFile(t + "/a/x", "1"))\n  print(stat(t + "/a/x").map((i) => i.size))\n  print(rename(t + "/a/x", t + "/y"))\n  print(remove(t + "/y"))\n  print(removeAll(t))\n}\n')
  writeFileSync(join(d, 'm.tin'), 'agent W { model: "mock" }\n\nfn main() {\n  print(rename("a", W.ask("where")))\n}\n')
  for (const flag of [[], ['--target', 'wasi'], ['--target', 'wasi', '--preview1']]) {
    assert.equal(tinCli(['build', 'f.tin', ...flag, '-o', 'a.wasm'], d).status, 0)
    const got = await runTinc(tinc1, ['build', 'f.tin', ...flag, '-o', 'b.wasm'], d)
    assert.equal(got.status, 0, got.err)
    assert.ok(readFileSync(join(d, 'a.wasm')).equals(readFileSync(join(d, 'b.wasm'))), `fs ops ${flag.join(' ')}`)
  }
  const want = tinCli(['check', 'm.tin'], d)
  const got = await runTinc(tinc1, ['check', 'm.tin'], d)
  assert.equal(want.status, 1)
  assert.equal(got.err.replace(/^tinc: /gm, 'tin: '), want.err)
  rmSync(d, { recursive: true, force: true })
})
