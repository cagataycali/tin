// command(cmd, args) with options: cwd, env (set and clear), stdin (text and bytes), timeout. The same
// answers under tin run, the Host ABI reference (tests/tinhost.mjs) and a native executable; WASI says it can't run
// programs, as exec does. Everything in a Command is a proc sink: a model's reply or a request's input may not reach it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { compile, CompileError } from '../src/compiler.ts'
import { nodeFs } from '../src/fs-node.ts'
import { linkWasi, shimDataEnd } from '../src/wasi.ts'
import { nativeAvailable } from '../src/native.ts'
import { runTin } from './helpers.ts'
import { runTinhost } from './tinhost.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tin-cmd-')))
writeFileSync(join(dir, 'here.txt'), 'x')

const PROG = `fn main() {
  print(command("ls", []).cwd("${dir}").run().map((r) => r.stdout))
  print(command("sh", ["-c", "printf %s-%s \\"$A\\" \\"$B\\""]).env("A", "1").env("B", "two words").run().map((r) => r.stdout))
  print(command("env", []).clearEnv().env("ONLY", "x").run().map((r) => r.stdout))
  print(command("sh", ["-c", "printf %s \\"$TIN_CMD_TEST\\""]).env("TIN_CMD_TEST", "over").run().map((r) => r.stdout))
  print(command("wc", ["-c"]).stdin("hello").run().map((r) => r.stdout.trim()))
  print(command("od", ["-An", "-tx1"]).stdinBytes(bytesOf([0, 255, 10])).run().map((r) => r.stdout.trim()))
  print(command("cat", []).run().map((r) => r.stdout.len))
  print(command("head", ["-c", "3"]).stdin("x".repeat(500000)).run().map((r) => r.stdout))
  print(command("sh", ["-c", "cat; echo err >&2; exit 3"]).stdin("in").run())
  print(command("sh", ["-c", "sleep 3; echo late"]).timeout(250ms).run())
  print(command("pwd", []).cwd("${dir}/none").run())
  print(command("pwd", []).cwd("${dir}/here.txt").run())
  print(command("x", []).env("A=B", "1").run())
  print(command("no-such-program-tin", []).run())
  print(command("true", []).runInherit())
}`
const WANT = `Ok("here.txt\\n")
Ok("1-two words")
Ok("ONLY=x\\n")
Ok("over")
Ok("5")
Ok("00 ff 0a")
Ok(0)
Ok("xxx")
Ok(ExecResult { status: 3, stdout: "in", stderr: "err\\n" })
Err("sh: timed out after 250 ms (killed)")
Err("pwd: cannot run in ${dir}/none: no such directory")
Err("pwd: cannot run in ${dir}/here.txt: not a directory")
Err("x: 'A=B' is not an environment variable name")
Err("no-such-program-tin: no such program")
Ok(0)
`
const norm = (s: string) => s.replace(/Ok\("00 +ff +0a"\)/, 'Ok("00 ff 0a")')

test('command() options under tin run', async () => {
  const r = await runTin(PROG, { fs: nodeFs, env: (n) => process.env[n] })
  assert.equal(r.error, undefined)
  assert.equal(norm(r.out), WANT)
})

test('command() over the Host ABI (tests/tinhost.mjs) prints what tin run prints', async () => {
  const wasm = compile(PROG, 'cmd.tin', { dataStart: shimDataEnd('abi') }).wasm
  const r = await runTinhost(linkWasi(wasm, 'abi'))
  assert.equal(norm(r.stdout), WANT)
})

test('command() in a native executable prints what tin run prints', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  const out = mkdtempSync(join(tmpdir(), 'tin-cmd-build-'))
  const src = join(out, 'cmd.tin')
  writeFileSync(src, PROG)
  const b = spawnSync(tin, ['build', src, '--native', '-o', join(out, 'cmd')], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const t0 = Date.now()
  const r = spawnSync(join(out, 'cmd'), [], { encoding: 'utf8' })
  assert.equal(norm(r.stdout), WANT)
  // the timeout killed sh after 250 ms, not after its 3 s sleep
  assert.ok(Date.now() - t0 < 2500)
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

test('taint: nothing a model said or a client sent may go into a Command (its stdin included)', () => {
  for (const part of ['command(t, []).run()', 'command("ls", [t]).run()', 'command("ls", []).cwd(t).run()', 'command("ls", []).env("A", t).run()', 'command("sh", []).stdin(t).run()']) {
    assert.match(errorOf(`agent W { model: "mock" }\nfn main() {\n  let t = W.ask("x")\n  print(${part})\n}`), /a value from a model's reply chooses a program to run or its arguments without anyone approving it/, part)
    assert.match(errorOf(`server S grants [net.listen, proc] {\n  get "/r/:t" (req) => {\n    let t = req.params["t"]\n    "{${part}.isOk()}"\n  }\n}`), /the request's input reaches a program to run or its arguments/, part)
  }
  // the program's own command, with a model's text only in what the program prints: fine
  compile(`agent W { model: "mock" }\nfn main() {\n  print(command("date", []).timeout(1s).run().isOk())\n  print(W.ask("x"))\n}`, 'app.tin')
})

// Command.start: a running program, read and written as it goes
const START = `fn main() {
  let p = command("sh", ["-c", "while read l; do echo \\"got $l\\"; echo \\"e:$l\\" >&2; done; printf bye"]).start().unwrap()
  print(p.write("one\\n"))
  print(p.readLine())
  print(p.write("two\\nthree\\n"))
  print(p.readLine())
  print(p.readLine())
  p.closeStdin()
  print(p.readLine())
  print(p.readLine())
  var err = ""
  while true {
    match p.readErr() {
      Some(b) => err = err + b.textLossy()
      None => break
    }
  }
  print(err)
  print(p.wait())
  print(p.wait())
  let q = command("sleep", ["5"]).start().unwrap()
  q.kill()
  print(q.wait())
  print(command("nope-tin-x", []).start().map((x) => x.cmd))
  print(command("ls", []).cwd("/nope-tin").start().map((x) => x.cmd))
  let r = command("cat", []).start().unwrap()
  r.closeStdin()
  print(r.read())
  print(r.write("late"))
  print(r.wait())
  let big = command("sh", ["-c", "head -c 300000 /dev/zero | tr '\\\\\\\\0' a; echo; echo done >&2"]).start().unwrap()
  var n = 0
  while true {
    match big.read() {
      Some(b) => n += b.len
      None => break
    }
  }
  print(n)
  print(big.wait())
}`
const START_WANT = `Ok(4)
Some("got one")
Ok(10)
Some("got two")
Some("got three")
Some("bye")
None
e:one
e:two
e:three

Ok(0)
Err("sh: already waited for")
Ok(137)
Err("nope-tin-x: no such program")
Err("ls: cannot run in /nope-tin: no such directory")
None
Err("cat: its stdin is closed")
Ok(0)
300001
Ok(0)
`

test('Command.start under tin run: write, read lines and chunks as they come, stderr apart, kill, wait', async () => {
  const r = await runTin(START, { fs: nodeFs })
  assert.equal(r.error, undefined)
  assert.equal(r.out, START_WANT)
})

test('Command.start in a native executable prints what tin run prints; WASI says it cannot run programs', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, () => {
  const out = mkdtempSync(join(tmpdir(), 'tin-start-'))
  writeFileSync(join(out, 's.tin'), START)
  const b = spawnSync(tin, ['build', join(out, 's.tin'), '--native', '-o', join(out, 's')], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const r = spawnSync(join(out, 's'), [], { encoding: 'utf8', timeout: 30000 })
  assert.equal(r.stdout, START_WANT)
  writeFileSync(join(out, 'w.tin'), 'fn main() {\n  print(command("ls", []).start().map((p) => p.cmd))\n}\n')
  assert.equal(spawnSync(tin, ['build', join(out, 'w.tin'), '--target', 'wasi', '-o', join(out, 'w.wasm')]).status, 0)
  const wasmtime = [join(process.env.HOME ?? '', '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
  if (wasmtime) assert.equal(spawnSync(wasmtime, ['run', join(out, 'w.wasm')], { encoding: 'utf8' }).stdout, 'Err("running programs is not available here: run it with tin run or build it --native")\n')
})

test('taint: a model may not choose what a started program is, nor what it is sent', () => {
  for (const part of ['command(t, []).start()', 'command("cat", []).start().unwrap().write(t)']) {
    assert.match(errorOf(`agent W { model: "mock" }\nfn main() {\n  let t = W.ask("x")\n  print(${part})\n}`), /a value from a model's reply chooses a program to run or its arguments without anyone approving it/, part)
  }
  // what it prints may go to a model
  compile(`agent W { model: "mock" }\nfn main() {\n  let p = command("date", []).start().unwrap()\n  print(W.ask(p.readLine().or("")))\n  print(p.wait())\n}`, 'app.tin')
})
