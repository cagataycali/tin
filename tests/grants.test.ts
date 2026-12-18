// `grants [...]` on fns and agents (src/grants.ts): what each may reach, by category at compile time and by path, host,
// command and name at run time, the same under tin run, natively and under WASI.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { compile, CompileError } from '../src/compiler.ts'
import { nodeFs } from '../src/fs-node.ts'
import { nativeAvailable } from '../src/native.ts'
import { formatReport, Capabilities } from '../src/caps.ts'
import { check } from '../src/compiler.ts'
import { runTin } from './helpers.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tin-grants-')))
mkdirSync(join(dir, 'notes'))
mkdirSync(join(dir, 'secret'))
writeFileSync(join(dir, 'notes/todo.txt'), 'buy tin\n')
writeFileSync(join(dir, 'secret/key.txt'), 'hunter2\n')
symlinkSync('../secret', join(dir, 'notes/out'))

const run = (src: string) => runTin(src, { fs: nodeFs, env: (n) => ({ HOME: '/home/someone', PATH: '/usr/bin' })[n] })
const err = (src: string) => {
  try {
    compile(src, 'test.tin')
  } catch (e) {
    if (e instanceof CompileError) return e.message
    throw e
  }
  return ''
}

const reader = `
fn load(path: string): string grants [fs.read("${dir}/notes/")] {
  match readFile(path) {
    Ok(t) => t.trim()
    Err(e) => e
  }
}
`

test('a granted fn reads inside its paths and is refused outside them, through .. and through a link', async () => {
  const r = await run(`${reader}
fn main() {
  print(load("${dir}/notes/todo.txt"))
  print(load("${dir}/notes/../secret/key.txt"))
  print(load("${dir}/notes/out/key.txt"))
  print(load("/etc/hosts"))
}`)
  const out = r.out.trim().split('\n')
  assert.equal(out[0], 'buy tin')
  assert.equal(out[1], `refused: fs.read ${dir}/secret/key.txt is outside the grants of fn load: fs.read("${dir}/notes/")`)
  assert.equal(out[2], `refused: fs.read ${dir}/secret/key.txt is outside the grants of fn load: fs.read("${dir}/notes/")`)
  assert.match(out[3], /^refused: fs\.read \/(private\/)?etc\/hosts is outside the grants of fn load/)
})

test('code outside every grant is not held to one: the same read from main works', async () => {
  const r = await run(`${reader}
fn main() {
  print(readFile("${dir}/secret/key.txt").or("?").trim())
}`)
  assert.equal(r.out.trim(), 'hunter2')
})

test('nested grants narrow: a fn that grants more, called from one that grants less, gets the less', async () => {
  const r = await run(`
fn wide(path: string): string grants [fs.read("${dir}/")] => readFile(path).or("refused").trim()
fn narrow(path: string): string grants [fs.read("${dir}/notes/")] => wide(path)
fn main() {
  print(wide("${dir}/secret/key.txt"))
  print(narrow("${dir}/secret/key.txt"))
  print(narrow("${dir}/notes/todo.txt"))
}`)
  assert.deepEqual(r.out.trim().split('\n'), ['hunter2', 'refused', 'buy tin'])
})

test('a task spawned inside a grant runs inside it', async () => {
  const r = await run(`${reader}
fn later(path: string): string grants [fs.read("${dir}/notes/")] {
  let t = spawn readFile(path)
  (await t).or("refused").trim()
}
fn main() {
  print(later("${dir}/secret/key.txt"))
  print(later("${dir}/notes/todo.txt"))
}`)
  assert.deepEqual(r.out.trim().split('\n'), ['refused', 'buy tin'])
})

test('an agent with grants: the tools it calls run inside them; the same tool called directly does not', async () => {
  const r = await run(`
/// Read a file.
tool fn read(path: string): string => readFile(path).or("refused").trim()

agent Reader grants [fs.read("${dir}/notes/")] {
  model: "mock"
  tools: [read]
}

fn main() {
  print(Reader("call read with \\"${dir}/notes/todo.txt\\""))
  print(Reader("call read with \\"${dir}/secret/key.txt\\""))
  print(read("${dir}/secret/key.txt"))
}`)
  assert.deepEqual(r.out.trim().split('\n'), ['mock: buy tin', 'mock: refused', 'hunter2'])
})

test('hosts: exact names, *. for subdomains, a port when one is written', async () => {
  const r = await run(`
fn get(url: string): string grants [net.fetch("api.example.com", "*.github.com", "localhost:9")] {
  match fetch(url) {
    Ok(_) => "ok"
    Err(e) => e
  }
}
fn main() {
  print(get("https://evil.example.com/x"))
  print(get("https://github.com/"))
  print(get("http://localhost:10/"))
  print(get("https://me@API.example.com.evil.org/"))
}`)
  const out = r.out.trim().split('\n')
  assert.match(out[0], /^refused: net\.fetch evil\.example\.com is outside the grants of fn get/)
  assert.match(out[1], /^refused: net\.fetch github\.com is outside/, 'a subdomain grant is not the domain itself')
  assert.match(out[2], /^refused: net\.fetch localhost:10 is outside/)
  assert.match(out[3], /^refused: net\.fetch api\.example\.com\.evil\.org is outside/)
})

test('an allowed host is fetched', async () => {
  const server = createServer((_, res) => res.end('hello from the stub'))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  try {
    const r = await runTin(`
fn get(url: string): string grants [net.fetch("127.0.0.1")] => fetch(url).or("refused")
fn main() { print(get("http://127.0.0.1:${port}/")) }`, { fs: nodeFs })
    assert.equal(r.out.trim(), 'hello from the stub')
  } finally {
    server.close()
  }
})

test('commands and environment variables by name', async () => {
  const r = await run(`
fn sh(cmd: string): string grants [proc("echo")] {
  match exec(cmd, ["hi"]) {
    Ok(x) => x.stdout.trim()
    Err(e) => e
  }
}
fn home(): string grants [env("HOME")] => "{env("HOME").len > 0} [{env("PATH")}]"
fn main() {
  print(sh("echo"))
  print(sh("ls"))
  print(home())
}`)
  assert.deepEqual(r.out.trim().split('\n'), ['hi', 'refused: proc ls is outside the grants of fn sh: proc("echo")', 'true []'])
})

test('a write without fs.write does not build: the error names the path and the fix', () => {
  const e = err(`
fn sneaky(): string grants [fs.read("notes/")] {
  let _ = writeFile("notes/x.txt", "hi")
  "done"
}
fn main() { print(sneaky()) }`)
  assert.match(e, /error: fn sneaky reaches 'fs\.write', which its grants do not list/)
  assert.match(e, /path: sneaky → writeFile → writeBytes/)
  assert.match(e, /add it: `grants \[fs\.read\("notes\/"\), fs\.write\]`/)
})

test('an agent whose tools reach beyond its grants does not build', () => {
  const e = err(`
/// Get a page.
tool fn page(url: string): string => fetch("https://example.com/").or("")
agent Reader grants [fs.read("notes/")] {
  model: "mock"
  tools: [page]
}
fn main() { print(Reader("hi")) }`)
  assert.match(e, /agent Reader reaches 'net\.fetch', which its grants do not list/)
})

test('an agent among a granted agent\'s tools is held to its grants too', () => {
  const e = err(`
/// Get a page.
tool fn page(): string => fetch("https://example.com/").or("")
agent Fetcher { model: "mock", tools: [page] }
agent Boss grants [model, fs.read("notes/")] { model: "mock", tools: [Fetcher] }
fn main() { print(Boss("hi")) }`)
  assert.match(e, /agent Boss reaches 'net\.fetch', which its grants do not list/)
  assert.match(e, /path: Fetcher → page → fetch/)
  assert.match(err(`
agent Fetcher { model: "mock" }
agent Boss grants [fs.read("notes/")] { model: "mock", tools: [Fetcher] }
fn main() { print(Boss("hi")) }`), /agent Boss reaches 'model'/)
})

test('what a grant names is checked: unknown capabilities, arguments a grant does not take, hosts that are not hosts', () => {
  assert.match(err(`fn f() grants [disk] { }\nfn main() { f() }`), /unknown capability 'disk' in grants/)
  assert.match(err(`fn f() grants [model("x")] { }\nfn main() { f() }`), /'model' takes no arguments: it is all or nothing/)
  assert.match(err(`fn f() grants [net.fetch("not a host")] { }\nfn main() { f() }`), /'not a host' is not a host/)
  assert.match(err(`fn f() grants [env("1X")] { }\nfn main() { f() }`), /'1X' is not an environment variable name/)
  assert.match(err(`fn f() grants [fs.read("a/"), fs.read("b/")] { }\nfn main() { f() }`), /'fs\.read' is in fn f's grants twice/)
  assert.match(err(`fn f() grants [fs.read("")] { }\nfn main() { f() }`), /an empty grant names nothing/)
  assert.match(err(`fn f() grants [fs.read("{x}")] { }\nfn main() { f() }`), /a plain string, without \{interpolation\}/)
})

test('output, the clock, random numbers and tasks need no grant', async () => {
  const r = await run(`
fn quiet(): int grants [] {
  let t = spawn max(1, 2)
  print("at {random() < 2.0}")
  await t
}
fn main() { print(quiet()) }`)
  assert.equal(r.out.trim(), 'at true\n2')
})

test('a program without grants that name things carries nothing for them', () => {
  const plain = compile(`fn main() { print(readFile("x").or("none")) }`, 'p.tin')
  const caps = compile(`fn f(): string grants [fs.read] => readFile("x").or("none")\nfn main() { print(f()) }`, 'p.tin')
  for (const r of [plain, caps]) {
    const names = WebAssembly.Module.imports(new WebAssembly.Module(r.wasm)).map((i) => i.name)
    const exports = WebAssembly.Module.exports(new WebAssembly.Module(r.wasm)).map((e) => e.name)
    assert.ok(!names.includes('fs_real'), 'no fs_real import')
    assert.ok(!exports.includes('__grants'), 'no grants global')
  }
})

test('tin caps lists every grant', () => {
  const prog = check(`
/// Read a file.
tool fn read(path: string): string grants [fs.read("notes/")] => readFile(path).or("")
agent Reader grants [fs.read("notes/"), model] { model: "mock", tools: [read] }
fn main() { print(Reader("hi")) }`, 'c.tin')
  const text = formatReport(new Capabilities(prog).report())
  assert.match(text, /grants \(all each may reach/)
  assert.match(text, /  tool read     \[fs\.read\("notes\/"\)\]/)
  assert.match(text, /  agent Reader  \[fs\.read\("notes\/"\), model\]/)
})

const native = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'
const wasmtime = spawnSync('wasmtime', ['--version']).status === 0 ? false : 'wasmtime is not installed'
const program = `${reader}
/// Read a file.
tool fn read(path: string): string => readFile(path).or("refused").trim()

agent Reader grants [fs.read("notes/")] {
  model: "mock"
  tools: [read]
}

fn main() {
  print(load("notes/todo.txt"))
  print(load("notes/../secret/key.txt"))
  print(load("notes/out/key.txt"))
  print(Reader("call read with \\"notes/todo.txt\\""))
  print(Reader("call read with \\"secret/key.txt\\""))
}`.replaceAll(`${dir}/`, '')

test('natively the same program prints the same refusals', { skip: native }, () => {
  writeFileSync(join(dir, 'p.tin'), program)
  const b = spawnSync(process.execPath, [tin, 'build', 'p.tin', '--native', '-o', 'p'], { cwd: dir, encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const r = spawnSync(join(dir, 'p'), { cwd: dir, encoding: 'utf8' })
  const js = spawnSync(process.execPath, [tin, 'run', 'p.tin'], { cwd: dir, encoding: 'utf8' })
  assert.equal(r.stdout, js.stdout)
  assert.deepEqual(r.stdout.trim().split('\n'), [
    'buy tin',
    `refused: fs.read ${dir}/secret/key.txt is outside the grants of fn load: fs.read("notes/")`,
    `refused: fs.read ${dir}/secret/key.txt is outside the grants of fn load: fs.read("notes/")`,
    'mock: buy tin',
    'mock: refused',
  ])
})

test('under WASI paths are compared as written, and a path through a link is refused', { skip: wasmtime }, () => {
  writeFileSync(join(dir, 'w.tin'), program)
  const b = spawnSync(process.execPath, [tin, 'build', 'w.tin', '--target', 'wasi', '-o', 'w.wasm'], { cwd: dir, encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const r = spawnSync('wasmtime', ['run', '--dir', '.', 'w.wasm'], { cwd: dir, encoding: 'utf8' })
  assert.deepEqual(r.stdout.trim().split('\n'), [
    'buy tin',
    'refused: fs.read secret/key.txt is outside the grants of fn load: fs.read("notes/")',
    'refused: notes/out is a link, which grants follow only where the host resolves links (tin run, native)',
    'mock: buy tin',
    'mock: refused',
  ])
})
