// Files: std readFile/writeFile/readBytes/writeBytes/exists/isDir/listDir behind fs.read / fs.write,
// the same error words on every host, request and model taint on paths, grants, and the browser refusal.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile, CompileError } from '../src/compiler.ts'
import { nodeFs } from '../src/fs-node.ts'
import { FS_UNAVAILABLE, fsErrorText } from '../src/fs-host.ts'
import { formatReport } from '../src/caps.ts'
import { runTin } from './helpers.ts'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile as compileTin } from '../src/compiler.ts'
import { linkWasi, shimDataEnd, unsupportedOnWasi } from '../src/wasi.ts'
import { nativeAvailable } from '../src/native.ts'
import { runTinhost } from './tinhost.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)

const dir = mkdtempSync(join(tmpdir(), 'tin-fs-'))
mkdirSync(join(dir, 'sub'))
writeFileSync(join(dir, 'a.txt'), 'héllo\n')
writeFileSync(join(dir, 'raw.bin'), new Uint8Array([0, 255, 128]))
writeFileSync(join(dir, 'png.bin'), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x80]))
const errorOf = (src: string) => {
  try {
    compile(src, 'app.tin')
  } catch (e) {
    if (e instanceof CompileError) return e.message
    throw e
  }
  throw new Error('compiled')
}

test('readFile, readBytes, writeFile, writeBytes, exists, isDir, listDir on Node', async () => {
  const r = await runTin(`fn main() {
  let d = "${dir}"
  match readFile(d + "/a.txt") { Ok(t) => print("read {t.len}: {t.trim()}"), Err(e) => print("err {e}") }
  match readBytes(d + "/raw.bin") { Ok(b) => print(b.hex()), Err(e) => print("err {e}") }
  match readBytes(d + "/png.bin") { Ok(b) => print(b.hex()), Err(e) => print("err {e}") }
  match readFile(d + "/raw.bin") { Ok(t) => print(t), Err(e) => print("err {e}") }
  match writeFile(d + "/out.txt", "ünï\\n") { Ok(n) => print("wrote {n}"), Err(e) => print("err {e}") }
  match writeBytes(d + "/out.bin", bytesOf([1, 2, 254])) { Ok(n) => print("wrote {n}"), Err(e) => print("err {e}") }
  let a = exists(d + "/a.txt")
  let b = isDir(d + "/sub")
  let c = exists(d + "/none")
  let e = isDir(d + "/a.txt")
  print("{a} {b} {c} {e}")
  match listDir(d + "/sub") { Ok(xs) => print(xs), Err(e) => print("err {e}") }
}`, { fs: nodeFs })
  assert.equal(r.error, undefined)
  assert.deepEqual(r.out.split('\n'), [
    'read 7: héllo',
    '00ff80',
    '89504e4780',
    `err ${dir}/raw.bin is not UTF-8 text: read it with readBytes`,
    'wrote 6',
    'wrote 3',
    'true true false false',
    '[]',
    '',
  ])
  assert.equal(readFileSync(join(dir, 'out.txt'), 'utf8'), 'ünï\n')
  assert.deepEqual([...readFileSync(join(dir, 'out.bin'))], [1, 2, 254])
  const ls = await runTin(`fn main() { print(listDir("${dir}").unwrap()) }`, { fs: nodeFs })
  assert.equal(ls.out, '["a.txt", "out.bin", "out.txt", "png.bin", "raw.bin", "sub"]\n')
})

test('file errors are the same words on every host (fsErrorText)', async () => {
  const r = await runTin(`fn main() {
  let d = "${dir}"
  for p in [d + "/none", d + "/sub", d + "/a.txt/x", ""] {
    match readFile(p) { Ok(_) => print("ok"), Err(e) => print(e) }
  }
  match writeFile(d + "/no/such/dir.txt", "x") { Ok(_) => print("ok"), Err(e) => print(e) }
  match writeFile(d + "/sub", "x") { Ok(_) => print("ok"), Err(e) => print(e) }
  match listDir(d + "/a.txt") { Ok(_) => print("ok"), Err(e) => print(e) }
  match listDir(d + "/none") { Ok(_) => print("ok"), Err(e) => print(e) }
}`, { fs: nodeFs })
  assert.deepEqual(r.out.trim().split('\n'), [
    fsErrorText('ENOENT', `${dir}/none`),
    fsErrorText('EISDIR', `${dir}/sub`),
    fsErrorText('ENOTDIR', `${dir}/a.txt/x`),
    'empty path',
    fsErrorText('ENOENT', `${dir}/no/such/dir.txt`),
    fsErrorText('EISDIR', `${dir}/sub`),
    fsErrorText('ENOTDIR', `${dir}/a.txt`),
    fsErrorText('ENOENT', `${dir}/none`),
  ])
  assert.equal(fsErrorText('ENOENT', 'x'), 'x: no such file or directory')
})

test('without a file system (a browser) every file call is an Err that says so', async () => {
  const r = await runTin(`fn main() {
  match readFile("a.txt") { Ok(_) => print("ok"), Err(e) => print(e) }
  match writeFile("a.txt", "x") { Ok(_) => print("ok"), Err(e) => print(e) }
  match listDir(".") { Ok(_) => print("ok"), Err(e) => print(e) }
  let e = exists("a.txt")
  print("{e}")
}`)
  assert.deepEqual(r.out.trim().split('\n'), [FS_UNAVAILABLE, FS_UNAVAILABLE, FS_UNAVAILABLE, 'false'])
})

test('tin caps shows fs.read and fs.write, for main and for tools', () => {
  const { capabilities } = compile(`tool fn peek(path: string): string => readFile(path).or("")
guarded tool fn save(path: string, text: string): int => writeFile(path, text).or(0)
agent A { model: "mock", tools: [peek, save] }
fn main() {
  let e = exists("x")
  print("{e}")
  let _ = writeFile("/tmp/tin-fs-caps.txt", "x")
}`, 'app.tin')
  const r = capabilities.report()
  assert.deepEqual(r.main, ['fs.read', 'fs.write', 'output'])
  assert.deepEqual(r.tools.map((t) => [t.name, t.capabilities]), [['peek', ['fs.read']], ['save', ['fs.write']]])
  assert.match(formatReport(r), /main\n {2}capabilities: {4}fs\.read, fs\.write, output/)
})

test('a model\'s reply may not choose the path of a write, unapproved; it may be the contents', () => {
  const msg = errorOf(`agent W { model: "mock" }
fn main() {
  let name = W.ask("a file name")
  let _ = writeFile("/tmp/" + name, "x")
}`)
  assert.match(msg, /a value from a model's reply chooses the path of a file write without anyone approving it/)
  assert.match(msg, /builds a path from it for writeFile:/)
  // contents from the model, a path the program chose (also through a local, and twice)
  compile(`agent W { model: "mock" }
fn main() {
  let p = "/tmp/poem.txt"
  let body = W.ask("a poem")
  let r = writeFile(p, body)
  let _ = writeFile(p + ".bak", body)
  let n = r.or(0)
  print(readFile(p).or("{n}"))
}`, 'app.tin')
  // behind approve, a person sees the path first
  compile(`guarded tool fn save(path: string, text: string): int => writeFile(path, text).or(0)
agent W { model: "mock", tools: [save] }
fn main() {
  let name = W.ask("a file name")
  match approve save("/tmp/" + name, "x") { Ok(n) => print("{n}"), Err(e) => print(e) }
}`, 'app.tin')
  // reading a path a model chose is a read, not a write: allowed (tin caps shows fs.read)
  compile(`agent W { model: "mock" }
fn main() {
  let name = W.ask("a file name")
  print(readFile(name).or(""))
}`, 'app.tin')
})

test('request input may not choose a file path (path traversal); servers must grant fs.read / fs.write', () => {
  assert.match(errorOf(`server Files grants [net.listen, fs.read] {
  get "/f/:name" (req) => readFile("public/" + req.params["name"]).or("none")
}`), /in GET \/f\/:name: the request's input reaches a file path[^]*through readFile[^]*\.\.\/\.\.\/etc\/passwd/)
  assert.match(errorOf(`server Files grants [net.listen, fs.write] {
  post "/save" (req) => writeFile(req.body, "x").or(0)
}`), /reaches a file path/)
  assert.match(errorOf(`server Files grants [net.listen] {
  get "/" (req) => readFile("public/index.html").or("none")
}`), /needs 'fs\.read', which server 'Files' does not grant[^]*grants \[net\.listen, fs\.read\]/)
  assert.match(errorOf(`server Files grants [net.listen, fs.read] {
  post "/save" (req) => writeFile("inbox.txt", req.body).or(0)
}`), /needs 'fs\.write'/)
  // the body may be what is written; a path the program writes, or a parsed number, is fine
  compile(`server Files grants [net.listen, fs.read, fs.write] {
  post "/save" (req) => writeFile("inbox.txt", req.body).or(0)
  get "/n/:id" (req) => readFile("notes/{parseInt(req.params["id"]).or(0)}.txt").or("none")
  get "/" (req) => readFile("public/index.html").or("none")
}`, 'app.tin')
})

// one program, every host: the same output with the same directory given
const EVERY = (d: string) => `fn main() {
  let d = "${d}"
  match writeFile(d + "/w.txt", "ünï\\nline 2\\n") { Ok(n) => print("wrote {n}"), Err(e) => print("err {e}") }
  match readFile(d + "/w.txt") { Ok(t) => print("read {t.len}: {t.split("\\n")}"), Err(e) => print("err {e}") }
  match readBytes(d + "/raw.bin") { Ok(b) => print(b.hex()), Err(e) => print("err {e}") }
  for p in [d + "/none", d + "/sub", d + "/w.txt/x", "", d + "/raw.bin"] {
    match readFile(p) { Ok(_) => print("ok"), Err(e) => print(e) }
  }
  match writeFile(d + "/no/x.txt", "x") { Ok(_) => print("ok"), Err(e) => print(e) }
  match writeFile(d + "/sub", "x") { Ok(_) => print("ok"), Err(e) => print(e) }
  match listDir(d + "/w.txt") { Ok(_) => print("ok"), Err(e) => print(e) }
  match listDir(d) { Ok(xs) => print(xs), Err(e) => print(e) }
  match listDir(d + "/sub") { Ok(xs) => print(xs), Err(e) => print(e) }
  let a = exists(d + "/w.txt")
  let b = isDir(d + "/sub")
  let c = exists(d + "/none")
  print("{a} {b} {c}")
  var big = ""
  var i = 0
  while i < 20000 {
    big = big + "line {i}\\n"
    i += 1
  }
  let _ = writeFile(d + "/big.txt", big)
  let back = readFile(d + "/big.txt").unwrap()
  let same = back == big
  print("big {back.len} {same}")
}`
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-fs-all-'))
  mkdirSync(join(d, 'sub'))
  writeFileSync(join(d, 'raw.bin'), new Uint8Array([0, 255, 128]))
  return d
}
const want = async () => {
  const d = fresh()
  const r = await runTin(EVERY(d), { fs: nodeFs })
  assert.equal(r.error, undefined)
  return r.out.replaceAll(d, '<d>')
}

test('files on WASI 0.2 (wasmtime --dir) print what tin run prints', { skip: wasmtime ? false : 'wasmtime is not installed' }, async () => {
  const expected = await want()
  assert.match(expected, /big 208890 true/)
  for (const flags of [[], ['--preview1']]) {
    const d = fresh()
    writeFileSync(join(d, '..', `${d.split('/').pop()}.tin`), EVERY(d))
    const src = join(d, '..', `${d.split('/').pop()}.tin`)
    const out = join(d, '..', `${d.split('/').pop()}${flags.length ? '-p1' : ''}.wasm`)
    const b = spawnSync(tin, ['build', src, '--target', 'wasi', ...flags, '-o', out], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    const r = spawnSync(wasmtime!, ['run', '--dir', d, out], { encoding: 'utf8' })
    assert.equal(r.stdout.replaceAll(d, '<d>'), expected, flags.join(' ') || 'p2')
    // a path under no --dir: the sandbox says so (WASI only)
    const none = spawnSync(wasmtime!, ['run', out], { encoding: 'utf8' })
    assert.match(none.stdout, /permission denied \(not under a directory given with --dir\)/)
  }
})

test('files over the Host ABI (tests/tinhost.mjs, the reference for native) print what tin run prints', async () => {
  const expected = await want()
  const d = fresh()
  const wasm = compileTin(EVERY(d), 'every.tin', { dataStart: shimDataEnd('abi') }).wasm
  assert.deepEqual(unsupportedOnWasi(wasm, 'abi'), [])
  const r = await runTinhost(linkWasi(wasm, 'abi'))
  assert.equal(r.stdout.replaceAll(d, '<d>'), expected)
})

test('files in a native executable print what tin run prints', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, async () => {
  const expected = await want()
  const d = fresh()
  const src = join(d, '..', `${d.split('/').pop()}-n.tin`)
  writeFileSync(src, EVERY(d))
  const exe = src.replace(/\.tin$/, '')
  const b = spawnSync(tin, ['build', src, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const r = spawnSync(exe, [], { encoding: 'utf8' })
  assert.equal(r.stdout.replaceAll(d, '<d>'), expected)
})
