// BEST F17: a fetch / http() response body or a WebSocket message may not choose a program to run or its arguments
// (src/taint.ts checkFetchedTaint; compiler/check.tin the same). A file's contents are not followed yet (ROADMAP.md).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tsCheckDump } from './selfhost-ir.ts'
import { firstDiff, tinDumps, LIBS } from './selfhost-helpers.ts'

const tin = join(import.meta.dirname, '..', 'bin', 'tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-fetched-'))
/** every program a test here checked, for the self-hosted checker */
const all: [string, string][] = []
const check = (name: string, src: string) => {
  all.push([name, src])
  writeFileSync(join(dir, name), src)
  return spawnSync(process.execPath, [tin, 'check', join(dir, name)], { encoding: 'utf8' })
}
const refused = /data fetched from the network reaches a program to run or its arguments/

test('a fetched body, an http() body or a WebSocket message as a program or an argument is a compile error', () => {
  for (const [n, src] of [
    ['f1.tin', 'fn main() {\n  print(exec(fetch("https://x/cmd").unwrap(), []))\n}\n'],
    ['f2.tin', 'fn main() {\n  let b = fetch("https://x/").unwrap()\n  print(exec("echo", [b.slice(0, 3)]))\n}\n'],
    ['f3.tin', 'fn run(c: string): string => exec(c, []).unwrap().stdout\nfn main() {\n  let b = http("GET", "https://x/", [], "".bytes()).unwrap().text().unwrap()\n  print(run(b))\n}\n'],
    ['f4.tin', 'fn main() {\n  let ws = wsConnect("ws://x/", []).unwrap()\n  for m in ws {\n    match m {\n      WsText(t) => print(exec(t, []))\n      WsBinary(_) => {}\n    }\n  }\n}\n'],
  ]) {
    const r = check(n, src)
    assert.equal(r.status, 1, `${n}: ${r.stdout}`)
    assert.match(r.stderr, refused, n)
  }
})

test('the program\'s own programs with fetched data elsewhere compile: the body written to a file the program names, a parsed number', () => {
  for (const [n, src] of [
    ['o1.tin', 'fn main() {\n  let b = fetch("https://x/").unwrap()\n  writeFile("/tmp/tin-fetched.txt", b).unwrap()\n  print(exec("wc", ["-c", "/tmp/tin-fetched.txt"]))\n}\n'],
    ['o2.tin', 'fn main() {\n  let n = parseInt(fetch("https://x/n").unwrap().trim()).or(1)\n  print(exec("seq", ["{n}"]))\n}\n'],
  ]) {
    const r = check(n, src)
    assert.equal(r.status, 0, `${n}: ${r.stderr}`)
  }
})

/** main reading a response: `got()` is a fetched body. */
const got = 'fn got(): string => fetch("https://x/").or("")\n'
const cp = 'import js "node:child_process" {\n  extern fn execSync(command: string): string\n}\n'

test('a fetched body may not reach an extern fn that runs programs or code, directly, in a task or as a function value', () => {
  for (const [n, src] of [
    ['x1.tin', cp + got + 'fn main() {\n  print(execSync(got()))\n}\n'],
    ['x2.tin', 'import js "node:child_process"\nextern fn execSync(command: string): string\n' + got + 'fn main() {\n  print(execSync(got()))\n}\n'],
    ['x3.tin', 'import js "node:vm" {\n  extern fn runInThisContext(code: string): string\n}\n' + got + 'fn main() {\n  print(runInThisContext(got()))\n}\n'],
    ['x4.tin', 'import py "os" {\n  extern fn system(command: string): int\n}\n' + got + 'fn main() {\n  print(system(got()))\n}\n'],
    ['x5.tin', 'import py "builtins" {\n  extern fn eval(source: string): string\n}\n' + got + 'fn main() {\n  print(eval(got()))\n}\n'],
    ['x6.tin', 'import py "subprocess" {\n  extern fn check_output(args: string[]): string\n}\n' + got + 'fn main() {\n  print(check_output([got()]))\n}\n'],
    ['x7.tin', cp + got + 'fn apply(f: (string) => string, s: string): string => f(s)\nfn main() {\n  print(apply(execSync, got()))\n}\n'],
    ['x8.tin', cp + got + 'fn main() {\n  let t = spawn execSync(got())\n  print(await t)\n}\n'],
  ]) {
    const r = check(n, src)
    assert.equal(r.status, 1, `${n}: ${r.stdout}`)
    assert.match(r.stderr, refused, n)
  }
})

test('a response header or a WebSocket close reason may not choose a program or an argument', () => {
  const res = '  let r = http("GET", "https://x/", [], "".bytes()).unwrap()\n'
  for (const [n, src] of [
    ['h1.tin', 'fn main() {\n' + res + '  print(exec(r.headers.get("x-cmd").or("ls"), []).isOk())\n}\n'],
    ['h2.tin', 'fn pick(r: HttpResponse): string => r.headers.get("x-cmd").or("ls")\nfn main() {\n' + res + '  let copy = r\n  print(exec(pick(copy).lower(), []).isOk())\n}\n'],
    ['h3.tin', 'fn main() {\n  var ws = wsConnect("ws://x/", []).unwrap()\n  for m in ws { print(m) }\n  match ws.error() {\n    Some(why) => print(exec(why, []).isOk())\n    None => {}\n  }\n}\n'],
  ]) {
    const r = check(n, src)
    assert.equal(r.status, 1, `${n}: ${r.stdout}`)
    assert.match(r.stderr, refused, n)
  }
})

test('what still compiles: the status, the program\'s own socket, other externs, and a runner given the program\'s own text', () => {
  const res = '  let r = http("GET", "https://x/", [], "".bytes()).unwrap()\n'
  for (const [n, src] of [
    ['y1.tin', 'fn main() {\n' + res + '  print(exec("echo", ["{r.status}"]).isOk())\n}\n'],
    ['y2.tin', 'fn main() {\n  match wsConnect("ws://x/", []) {\n    Ok(ws) => print(exec("logger", [ws.url]).isOk())\n    Err(why) => print(exec("logger", [why]).isOk())\n  }\n}\n'],
    ['y3.tin', 'import js "node:path" {\n  extern fn basename(path: string): string\n}\n' + cp + got + 'fn main() {\n  print(basename(got()) + execSync("ls"))\n}\n'],
    ['y4.tin', 'import py "os" {\n  extern fn getenv(key: string): string\n}\n' + got + 'fn main() {\n  print(getenv(got()))\n}\n'],
  ]) {
    const r = check(n, src)
    assert.equal(r.status, 0, `${n}: ${r.stderr}`)
  }
})

/** The ways to run `sinkit(p, text)`, a function that gets a running program and text, on this task or another. */
const ways = (text: string): [string, string][] => {
  const start = '  let p = command("sh", []).start().unwrap()\n'
  const write = 'fn sinkit(p: ExecProcess, s: string) {\n  p.write(s).unwrap()\n}\n'
  const own = `fn inner(p: ExecProcess) {\n  p.write(${text}).unwrap()\n}\n`
  const main = (fns: string, body: string) => `${fns}fn main() {\n${start}${body}\n}\n`
  return [
    ['called', main(write, `  sinkit(p, ${text})`)],
    ['spawned', main(write, `  let t = spawn sinkit(p, ${text})\n  await t`)],
    ['never awaited', main(write, `  spawn sinkit(p, ${text})`)],
    ['the method spawned', main('', `  let t = spawn p.write(${text})\n  print((await t).isOk())`)],
    ['spawned from a task', main(write + 'fn mid(p: ExecProcess, s: string) {\n  let t = spawn sinkit(p, s)\n  await t\n}\n', `  let t = spawn mid(p, ${text})\n  await t`)],
    ['a closure spawned', main('', `  let v = ${text}\n  let f = () => p.write(v).isOk()\n  let t = spawn f()\n  print(await t)`)],
    ['a function value spawned', main(write + 'fn go(f: (ExecProcess, string) => void, p: ExecProcess, s: string) {\n  let t = spawn f(p, s)\n  await t\n}\n', `  go(sinkit, p, ${text})`)],
    ['the task reads it itself', main(own, '  let t = spawn inner(p)\n  await t')],
    ['the result of a task', main('', `  let a = spawn ${text}\n  p.write(await a).unwrap()`)],
  ]
}

test('a spawned call is refused where the same call is: fetched text and a model\'s reply written to a program this function started', () => {
  const model = 'agent A { model: "mock" }\n'
  // writing fetched text to a running program is not a sink: it is refused here because the analysis ties the process
  // to the command start() ran. A closure that captured the process loses that tie, called or spawned (SECURITY.md).
  for (const [way, src] of ways('got()')) {
    if (way === 'a closure spawned') continue
    const r = check(`w-${way}.tin`, got + src)
    assert.equal(r.status, 1, `fetched, ${way}: ${r.stdout}`)
    assert.match(r.stderr, refused, `fetched, ${way}`)
  }
  for (const [way, src] of ways('A("x")')) {
    const r = check(`m-${way}.tin`, model + src)
    assert.equal(r.status, 1, `model, ${way}: ${r.stdout}`)
    assert.match(r.stderr, /from a model's reply chooses a program to run or its arguments/, `model, ${way}`)
  }
  // the program's own text, spawned or not, is the program's
  for (const [way, src] of ways('"ls"')) {
    if (way === 'the result of a task') continue
    const r = check(`o-${way}.tin`, src)
    assert.equal(r.status, 0, `own text, ${way}: ${r.stderr}`)
  }
})

test('fetched text reaches exec and a runner extern through a task as it would directly', () => {
  for (const [n, src] of [
    ['s1.tin', got + 'fn run(s: string) {\n  print(exec(s, []).isOk())\n}\nfn main() {\n  spawn run(got())\n}\n'],
    ['s2.tin', got + 'fn main() {\n  let t = spawn exec(got(), [])\n  print((await t).isOk())\n}\n'],
    ['s3.tin', got + 'fn main() {\n  let a = spawn got()\n  let t = spawn exec(await a, [])\n  print((await t).isOk())\n}\n'],
    ['s4.tin', cp + got + 'fn run(s: string) {\n  print(execSync(s))\n}\nfn main() {\n  let v = got()\n  let f = () => run(v)\n  let t = spawn f()\n  await t\n}\n'],
  ]) {
    const r = check(n, src)
    assert.equal(r.status, 1, `${n}: ${r.stdout}`)
    assert.match(r.stderr, refused, n)
  }
})

test('the checker written in Tin gives the same verdict, message and IR on every program above', async () => {
  const got = await tinDumps('compiler/check-main.tin', [...LIBS, ...all.map(([, s]) => s)])
  assert.ok(all.length >= 20, String(all.length))
  for (const [i, [name, src]] of all.entries()) assert.equal(got[i], tsCheckDump(src), firstDiff(name, got[i], tsCheckDump(src)))
})
