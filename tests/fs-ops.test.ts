// More file operations: stat, mkdir, mkdirAll, remove, removeAll, rename, appendFile, appendBytes,
// tempDir. One program prints the same thing, errors included, under tin run, wasmtime (0.2 and preview 1), the Host
// ABI reference (tests/tinhost.mjs) and a native executable; caps and taint treat every path like readFile/writeFile's.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { compile, CompileError } from '../src/compiler.ts'
import { nodeFs } from '../src/fs-node.ts'
import { formatReport } from '../src/caps.ts'
import { linkWasi, shimDataEnd, unsupportedOnWasi } from '../src/wasi.ts'
import { nativeAvailable } from '../src/native.ts'
import { runTin } from './helpers.ts'
import { runTinhost } from './tinhost.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)

const OPS = (d: string) => `fn show(label: string, r: Result<string, string>) {
  match r {
    Ok(v) => print("{label}: ok {v}")
    Err(e) => print("{label}: err {e}")
  }
}

fn info(p: string) {
  match stat(p) {
    Ok(i) => print("{p}: file={i.isFile} dir={i.isDir} size={i.size} dated={i.modified > 1600000000000.0}")
    Err(e) => print(e)
  }
}

fn main() {
  let d = "${d}"
  show("mkdirAll", mkdirAll(d + "/a/b/c/"))
  show("mkdirAll again", mkdirAll(d + "/a/b"))
  show("mkdir taken", mkdir(d + "/a"))
  show("mkdir no parent", mkdir(d + "/x/y"))
  show("mkdir over a file", mkdirAll(d + "/file.txt/z"))
  print(writeFile(d + "/a/b/f.txt", "one\\n"))
  print(appendFile(d + "/a/b/f.txt", "twö\\n"))
  print(appendBytes(d + "/a/new.bin", bytesOf([0, 255, 7])))
  print(appendFile(d + "/a", "x"))
  print(appendFile(d + "/nope/x", "x"))
  print(readFile(d + "/a/b/f.txt"))
  info(d + "/a/b/f.txt")
  info(d + "/a")
  info(d + "/a/new.bin")
  info(d + "/none")
  info(d + "/link")
  show("remove non-empty", remove(d + "/a"))
  show("remove missing", remove(d + "/none"))
  show("rename", rename(d + "/a/b/f.txt", d + "/g.txt"))
  show("rename missing", rename(d + "/zzz", d + "/q"))
  show("rename into nothing", rename(d + "/g.txt", d + "/no/where"))
  show("rename dir", rename(d + "/a/b", d + "/bb"))
  print(listDir(d))
  show("remove file", remove(d + "/g.txt"))
  show("remove link", remove(d + "/link"))
  info(d + "/file.txt")
  show("removeAll", removeAll(d + "/a"))
  show("removeAll missing", removeAll(d + "/a"))
  show("removeAll file", removeAll(d + "/file.txt"))
  show("removeAll bb", removeAll(d + "/bb/"))
  print(listDir(d))
  show("empty path", mkdir(""))
}`

const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-fsops-'))
  writeFileSync(join(d, 'file.txt'), 'abc')
  symlinkSync('file.txt', join(d, 'link'))
  return d
}
const want = async () => {
  const d = fresh()
  const r = await runTin(OPS(d), { fs: nodeFs })
  assert.equal(r.error, undefined)
  return r.out.replaceAll(d, '<d>')
}

test('file operations under tin run: results and the error words', async () => {
  const out = await want()
  assert.equal(out, `mkdirAll: ok <d>/a/b/c/
mkdirAll again: ok <d>/a/b
mkdir taken: err <d>/a: already exists
mkdir no parent: err <d>/x/y: no such file or directory
mkdir over a file: err <d>/file.txt: not a directory
Ok(4)
Ok(5)
Ok(3)
Err("<d>/a: is a directory")
Err("<d>/nope/x: no such file or directory")
Ok("one\\ntwö\\n")
<d>/a/b/f.txt: file=true dir=false size=9 dated=true
<d>/a: file=false dir=true size=${out.match(/<d>\/a: file=false dir=true size=(\d+)/)?.[1]} dated=true
<d>/a/new.bin: file=true dir=false size=3 dated=true
<d>/none: no such file or directory
<d>/link: file=true dir=false size=3 dated=true
remove non-empty: err <d>/a: directory not empty
remove missing: err <d>/none: no such file or directory
rename: ok <d>/g.txt
rename missing: err <d>/zzz: no such file or directory
rename into nothing: err <d>/g.txt: no such file or directory
rename dir: ok <d>/bb
Ok(["a", "bb", "file.txt", "g.txt", "link"])
remove file: ok <d>/g.txt
remove link: ok <d>/link
<d>/file.txt: file=true dir=false size=3 dated=true
removeAll: ok <d>/a
removeAll missing: ok <d>/a
removeAll file: ok <d>/file.txt
removeAll bb: ok <d>/bb/
Ok([])
empty path: err empty path
`)
})

test('removeAll removes a link to a directory, never what it names', async () => {
  const d = fresh()
  mkdirSync(join(d, 'keep'))
  writeFileSync(join(d, 'keep', 'precious'), 'x')
  mkdirSync(join(d, 'tree'))
  symlinkSync(join(d, 'keep'), join(d, 'tree', 'to-keep'))
  const r = await runTin(`fn main() {\n  print(removeAll("${d}/tree"))\n}`, { fs: nodeFs })
  assert.equal(r.out, `Ok("${d}/tree")\n`)
  assert.ok(!existsSync(join(d, 'tree')))
  assert.equal(readFileSync(join(d, 'keep', 'precious'), 'utf8'), 'x')
})

// stat of a directory: its size is the OS's, so compare everything else and that line by shape
const norm = (s: string) => s.replace(/(<d>\/a: file=false dir=true size=)\d+/, '$1N')

test('file operations on WASI 0.2 and preview 1 (wasmtime --dir) print what tin run prints', { skip: wasmtime ? false : 'wasmtime is not installed' }, async () => {
  const expected = norm(await want())
  for (const flags of [[], ['--preview1']]) {
    const d = fresh()
    const src = `${d}.tin`
    writeFileSync(src, OPS(d))
    const out = `${d}${flags.length ? '-p1' : ''}.wasm`
    const b = spawnSync(tin, ['build', src, '--target', 'wasi', ...flags, '-o', out], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    const r = spawnSync(wasmtime!, ['run', '--dir', d, out], { encoding: 'utf8' })
    assert.equal(norm(r.stdout.replaceAll(d, '<d>')), expected, flags.join(' ') || 'p2')
    const none = spawnSync(wasmtime!, ['run', out], { encoding: 'utf8' })
    assert.match(none.stdout, /mkdirAll: err .*: permission denied \(not under a directory given with --dir\)/)
  }
})

test('file operations over the Host ABI (tests/tinhost.mjs) print what tin run prints', async () => {
  const expected = norm(await want())
  const d = fresh()
  const wasm = compile(OPS(d), 'ops.tin', { dataStart: shimDataEnd('abi') }).wasm
  assert.deepEqual(unsupportedOnWasi(wasm, 'abi'), [])
  const r = await runTinhost(linkWasi(wasm, 'abi'))
  assert.equal(norm(r.stdout.replaceAll(d, '<d>')), expected)
})

test('file operations in a native executable print what tin run prints', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, async () => {
  const expected = norm(await want())
  const d = fresh()
  const src = `${d}-n.tin`
  writeFileSync(src, OPS(d))
  const exe = src.replace(/\.tin$/, '')
  const b = spawnSync(tin, ['build', src, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const r = spawnSync(exe, [], { encoding: 'utf8' })
  assert.equal(norm(r.stdout.replaceAll(d, '<d>')), expected)
})

test('tempDir: a new private directory under $TMPDIR, every call a different one', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tin-tmpbase-'))
  const r = await runTin(`fn main() {
  let a = tempDir().unwrap()
  let b = tempDir().unwrap()
  print(a != b && isDir(a) && isDir(b) && a.startsWith(env("TMPDIR") + "/tin-"))
  print(removeAll(a).isOk() && removeAll(b).isOk() && !exists(a))
}`, { fs: nodeFs, env: (n) => (n === 'TMPDIR' ? base : undefined) })
  assert.equal(r.error, undefined)
  assert.equal(r.out, 'true\ntrue\n')
})

const errorOf = (src: string) => {
  try {
    compile(src, 'app.tin')
  } catch (e) {
    if (e instanceof CompileError) return e.message
    throw e
  }
  assert.fail('expected a compile error')
}

test('capabilities and taint: stat is fs.read, the rest fs.write; a model or a request may not choose their paths', () => {
  const c = compile(`tool fn look(p: string): bool => stat(p).isOk()

guarded tool fn tidy(p: string): string => removeAll(p).or("")

fn main() {
  print(look("a"))
}`, 'app.tin')
  assert.match(formatReport(c.capabilities.report()), /look {2}free {5}fs\.read\n {2}tidy {2}guarded {2}fs\.read, fs\.write/)
  for (const call of ['mkdir(name)', 'mkdirAll(name)', 'remove(name)', 'removeAll(name)', 'rename("a.txt", name)', 'rename(name, "b.txt")', 'appendFile(name, "x")']) {
    assert.match(errorOf(`agent W { model: "mock" }\nfn main() {\n  let name = W.ask("a name")\n  print(${call})\n}`), /a value from a model's reply chooses the path of a file (write|change) without anyone approving it/, call)
  }
  // the data appended may come from the model; stat of a path it chose is a read, as readFile is
  compile(`agent W { model: "mock" }\nfn main() {\n  print(appendFile("log.txt", W.ask("say")))\n  print(stat(W.ask("a name")).isOk())\n}`, 'app.tin')
  for (const call of ['stat(req.params["n"]).isOk()', 'mkdir(req.params["n"]).isOk()', 'rename("a", req.params["n"]).isOk()']) {
    assert.match(errorOf(`server S grants [net.listen, fs.read, fs.write] {\n  get "/f/:n" (req) => "{${call}}"\n}`), /the request's input reaches a file path/, call)
  }
})

// glob: one walk in Tin over listDir/stat, so every host matches the same names
const GLOB = `fn main() {
  for p in ["src/*.tin", "src/**/*.tin", "**/*.md", r#"{docs,src}/*"#, "src/a/?.tin", "src/[ax]*", "src/[!x]*", "*", ".*", r#"st\\*r"#, "src/a/b/z.tin", "nope/*.x", r#"src/{a,{b,c}}/*.tin"#, "src/[a", r#"{x"#, "", "src/**", "./src/*.tin", "src/a/*", "**/ü*"] {
    print("{p}: {glob(p)}")
  }
  match stat("src/a/loop") {
    Ok(i) => print("loop: dir={i.isDir} link={i.isLink}")
    Err(e) => print(e)
  }
  print(stat("src/x.tin").map((i) => i.isLink))
}`
const GLOB_WANT = `src/*.tin: Ok(["src/x.tin"])
src/**/*.tin: Ok(["src/a/b/z.tin", "src/a/y.tin", "src/x.tin"])
**/*.md: Ok(["README.md", "docs/r.md"])
{docs,src}/*: Ok(["docs/r.md", "src/a", "src/x.tin"])
src/a/?.tin: Ok(["src/a/y.tin"])
src/[ax]*: Ok(["src/a", "src/x.tin"])
src/[!x]*: Ok(["src/a"])
*: Ok(["README.md", "docs", "src", "st*r", "ünï.txt"])
.*: Ok([".hidden"])
st\\*r: Ok(["st*r"])
src/a/b/z.tin: Ok(["src/a/b/z.tin"])
nope/*.x: Ok([])
src/{a,{b,c}}/*.tin: Ok(["src/a/y.tin"])
src/[a: Err("glob: '[a' has a [ without a ]")
{x: Err("glob: '{x' has a { without a }")
: Err("glob: empty pattern")
src/**: Ok(["src/a", "src/a/b", "src/a/b/z.tin", "src/a/loop", "src/a/n.txt", "src/a/y.tin", "src/x.tin"])
./src/*.tin: Ok(["src/x.tin"])
src/a/*: Ok(["src/a/b", "src/a/loop", "src/a/n.txt", "src/a/y.tin"])
**/ü*: Ok(["ünï.txt"])
loop: dir=true link=true
Ok(false)
`
const globTree = () => {
  const d = mkdtempSync(join(tmpdir(), 'tin-glob-'))
  for (const x of ['src/a/b', 'src/.hid', 'docs']) mkdirSync(join(d, x), { recursive: true })
  for (const f of ['src/x.tin', 'src/a/y.tin', 'src/a/b/z.tin', 'src/.hid/h.tin', 'src/a/n.txt', 'docs/r.md', 'README.md', '.hidden', 'st*r', 'ünï.txt']) writeFileSync(join(d, f), '')
  // a link back up: ** must not walk into it (no loop), though src/** lists it
  symlinkSync('..', join(d, 'src/a/loop'))
  return d
}

test('glob under tin run: * ? [set] {a,b} ** \\\\x, hidden names, links not walked, sorted', async () => {
  const d = globTree()
  const was = process.cwd()
  process.chdir(d)
  try {
    const r = await runTin(GLOB, { fs: nodeFs })
    assert.equal(r.error, undefined)
    assert.equal(r.out, GLOB_WANT)
  } finally {
    process.chdir(was)
  }
})

test('glob on WASI 0.2, preview 1 and native prints what tin run prints', { skip: wasmtime && nativeAvailable() ? false : 'wasmtime or wasm2c is not installed' }, () => {
  const d = globTree()
  const out = mkdtempSync(join(tmpdir(), 'tin-glob-b-'))
  writeFileSync(join(out, 'g.tin'), GLOB)
  for (const flags of [['--target', 'wasi'], ['--target', 'wasi', '--preview1']]) {
    assert.equal(spawnSync(tin, ['build', join(out, 'g.tin'), ...flags, '-o', join(out, 'g.wasm')]).status, 0)
    const r = spawnSync(wasmtime!, ['run', '--dir', '.', join(out, 'g.wasm')], { encoding: 'utf8', cwd: d })
    assert.equal(r.stdout, GLOB_WANT, flags.join(' '))
  }
  assert.equal(spawnSync(tin, ['build', join(out, 'g.tin'), '--native', '-o', join(out, 'g')]).status, 0)
  assert.equal(spawnSync(join(out, 'g'), [], { encoding: 'utf8', cwd: d }).stdout, GLOB_WANT)
})

test('tool taint: a free tool may not let the model choose a changed path or anything in a Command', () => {
  for (const body of ['mkdirAll(p).or("")', 'removeAll(p).or("")', 'rename("a", p).or("")', 'appendFile(p, "x").map((n) => "{n}").or("")', 'command("ls", []).cwd(p).run().map((r) => r.stdout).or("")', 'command("cat", []).start().unwrap().write(p).map((n) => "{n}").or("")']) {
    assert.match(errorOf(`tool fn t(p: string): string => ${body}\n\nagent A { model: "mock", tools: [t] }\n\nfn main() {\n  print(A("go"))\n}`), /tool 't' lets the model choose (the path of a file change|a program to run or its arguments) without anyone approving it/, body)
  }
  // guarded: a person approves each call
  compile(`guarded tool fn t(p: string): string => removeAll(p).or("")\n\nagent A { model: "mock", tools: [t] }\n\nfn main() {\n  print(A("go"))\n}`, 'app.tin')
  // stat (a read) and the contents of an append may come from the model
  compile(`tool fn t(p: string): string => "{stat(p).isOk()} {appendFile("log.txt", p).isOk()}"\n\nagent A { model: "mock", tools: [t] }\n\nfn main() {\n  print(A("go"))\n}`, 'app.tin')
})
