// Programs: std exec / execInherit behind the `proc` capability — the same output on tin run, the Host ABI
// reference (tests/tinhost.mjs) and a native executable; WASI says it cannot; model and request taint on what runs;
// tin caps and server grants.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { compile, CompileError } from '../src/compiler.ts'
import { nodeFs } from '../src/fs-node.ts'
import { EXEC_UNAVAILABLE } from '../src/fs-host.ts'
import { formatReport } from '../src/caps.ts'
import { linkWasi, shimDataEnd } from '../src/wasi.ts'
import { nativeAvailable } from '../src/native.ts'
import { runTin } from './helpers.ts'
import { runTinhost } from './tinhost.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
const dir = mkdtempSync(join(tmpdir(), 'tin-exec-'))

const PROGRAM = `fn main() {
  match exec("sh", ["-c", "printf 'out\\\\n'; printf 'err' >&2; exit 4"]) {
    Ok(r) => print("{r.status} [{r.stdout}] [{r.stderr}]"),
    Err(e) => print("err {e}"),
  }
  match exec("printf", ["%s|", "a b", "", "ü"]) { Ok(r) => print(r.stdout), Err(e) => print("err {e}") }
  match exec("sh", ["-c", "kill -TERM $$"]) { Ok(r) => print(r.status), Err(e) => print("err {e}") }
  match exec("no-such-program-tin", []) { Ok(r) => print(r.status), Err(e) => print("err {e}") }
  match execInherit("sh", ["-c", "exit 7"]) { Ok(n) => print("inherit {n}"), Err(e) => print("err {e}") }
}`
const WANT = ['4 [out', '] [err]', 'a b||ü|', '143', 'err no-such-program-tin: no such program', 'inherit 7', '']

const errorOf = (src: string) => {
  try {
    compile(src, 'app.tin')
  } catch (e) {
    if (e instanceof CompileError) return e.message
    throw e
  }
  throw new Error('compiled')
}

test('exec / execInherit on tin run: status, stdout, stderr, arguments as given, a signal, a missing program', async () => {
  const r = await runTin(PROGRAM, { fs: nodeFs })
  assert.equal(r.error, undefined)
  assert.deepEqual(r.out.split('\n'), WANT)
})

test('exec over the Host ABI (tests/tinhost.mjs, the reference for native) prints what tin run prints', async () => {
  const wasm = compile(PROGRAM, 'exec.tin', { dataStart: shimDataEnd('abi') }).wasm
  const r = await runTinhost(linkWasi(wasm, 'abi'))
  assert.deepEqual(r.stdout.split('\n'), WANT)
})

test('exec in a native executable prints what tin run prints', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  const src = join(dir, 'exec.tin')
  writeFileSync(src, PROGRAM)
  const exe = join(dir, 'exec')
  const b = spawnSync(tin, ['build', src, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const r = spawnSync(exe, [], { encoding: 'utf8' })
  assert.deepEqual(r.stdout.split('\n'), WANT)
})

test('exec on WASI is an Err that says so; without a host (a browser) too', { skip: wasmtime ? false : 'wasmtime is not installed' }, async () => {
  const src = join(dir, 'w.tin')
  writeFileSync(src, 'fn main() {\n  match exec("echo", []) { Ok(_) => print("ran"), Err(e) => print(e) }\n}\n')
  for (const flags of [[], ['--preview1']]) {
    const out = join(dir, `w${flags.length}.wasm`)
    assert.equal(spawnSync(tin, ['build', src, '--target', 'wasi', ...flags, '-o', out]).status, 0)
    assert.equal(spawnSync(wasmtime!, ['run', out], { encoding: 'utf8' }).stdout, EXEC_UNAVAILABLE + '\n')
  }
  const r = await runTin('fn main() {\n  match exec("echo", []) { Ok(_) => print("ran"), Err(e) => print(e) }\n}\n', {})
  assert.equal(r.out, EXEC_UNAVAILABLE + '\n')
})

test('tin caps shows proc; a model reply may not choose what runs; request input neither; servers grant proc', () => {
  const caps = compile('fn main() { print(exec("ls", []).isOk()) }\n').capabilities.report()
  assert.match(formatReport(caps), /proc/)
  assert.match(errorOf('agent A { model: "mock" }\nfn main() {\n  let r = A("x")\n  print(exec("echo", [r]).isOk())\n}\n'), /a value from a model's reply chooses a program to run or its arguments without anyone approving it/)
  assert.match(errorOf('agent A { model: "mock" }\nfn main() {\n  print(exec(A("which program"), []).isOk())\n}\n'), /chooses a program to run/)
  // the reply as data the program reads is fine: it chose the program and the arguments
  compile('agent A { model: "mock" }\nfn main() {\n  let r = A("x")\n  print(exec("echo", ["fixed"]).isOk())\n  print(r)\n}\n')
  assert.match(errorOf('server S grants [net.listen(8080), proc] {\n  get "/run" (req) => match exec("echo", [req.body]) { Ok(r) => r.stdout, Err(e) => e }\n}\n'), /the request's input reaches a program to run or its arguments/)
  assert.match(errorOf('server S grants [net.listen(8080)] {\n  get "/run" (req) => match exec("date", []) { Ok(r) => r.stdout, Err(e) => e }\n}\n'), /needs 'proc', which server 'S' does not grant/)
  compile('server S grants [net.listen(8080), proc] {\n  get "/run" (req) => match exec("date", []) { Ok(r) => r.stdout, Err(e) => e }\n}\n')
})
