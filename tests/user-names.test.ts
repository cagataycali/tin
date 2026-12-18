// A program's names beside the standard library's.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines } from './helpers.ts'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundle } from '../src/modules.ts'
import { check, compile, CompileError } from '../src/compiler.ts'
import { Capabilities } from '../src/caps.ts'
import { instantiate } from '../src/runtime.ts'
import { parse } from '../src/parser.ts'
import { PRELUDE } from '../src/prelude.ts'
import { SERVE_PRELUDE } from '../src/serve-prelude.ts'
import { ROBOT_PRELUDE, ROBOT_WORLD_PRELUDE, ROBOT_KIN_ONLY_PRELUDE, POLICY_HOST_PRELUDE, POLICY_NONE_PRELUDE, POLICY_TIN_PRELUDE, POLICY_HOLOSOMA_PRELUDE, ROBOT_MOUNT_PRELUDE, ROBOT_MOUNT_NONE_PRELUDE, ROBOT_MESHWORLD_PRELUDE, ROBOT_MESHWORLD_NONE_PRELUDE } from '../src/robot-prelude.ts'

test('the library\'s internal types do not take names from programs', async () => {
  assert.deepEqual(await lines(`type JsonReader = { id: int }
type KinChain = { n: int }
type PolicyState = Idle | Busy
robot Arm = so101
fn main() {
  let a = Arm()
  print("{JsonReader { id: 1 }} {KinChain { n: 2 }} {Idle} {parseJson("[1]").or(Null).stringify()} {a.fk(Pose {}).isOk()}")
}`), (await lines(`robot Arm = so101
fn main() {
  let a = Arm()
  print("JsonReader \\{ id: 1 } KinChain \\{ n: 2 } Idle [1] {a.fk(Pose {}).isOk()}")
}`)))
})

// The prelude's type, trait and constant names are the ones a program cannot declare as a type. Adding one after the first release would
// break every program that already uses the name (STABILITY.md 8): put a new type in a std module instead.
test('the type, trait and constant names the prelude holds are exactly these', () => {
  const names = (src: string) => parse(src, true).flatMap((d) => ((d.k === 'type' || d.k === 'trait' || d.k === 'const') && !d.name.includes('__') ? [d.name] : [])).sort().join(' ')
  assert.equal(names(PRELUDE), 'AgentError Audio AudioIn AudioOut Bytes Datagram Eq ExecCommand ExecProcess ExecResult FileStat HttpResponse Json Map MessagePart ModelReply Option Ord PI Result Session Set Show SqlText SqlValue Stream TcpConn TcpListener TokenUsage UdpSocket VoiceEvent WsConn WsMessage')
  assert.equal(names(SERVE_PRELUDE), 'Cookie Request Response WsPeer')
  assert.equal(names(ROBOT_PRELUDE), 'BasePose DriveResult Image Joint JointSpec Observation OnMiss Pacer Pixel Policy Pose Robot RobotCommand RobotEvent RunResult SceneBody StoppedBy Tape Transform Waypoint')
  for (const p of [POLICY_HOST_PRELUDE, POLICY_NONE_PRELUDE, POLICY_TIN_PRELUDE]) assert.equal(names(p), 'PolicyHandle')
  for (const p of [ROBOT_WORLD_PRELUDE, ROBOT_KIN_ONLY_PRELUDE, POLICY_HOLOSOMA_PRELUDE, ROBOT_MOUNT_PRELUDE, ROBOT_MOUNT_NONE_PRELUDE, ROBOT_MESHWORLD_PRELUDE, ROBOT_MESHWORLD_NONE_PRELUDE]) assert.equal(names(p), '')
})

// ── a name a program declares and the library has: x.f() ─────────────────

/** A program of several files, compiled: main.tin imports the others. */
function compileFiles(main: string, others: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tin-names-'))
  for (const [name, src] of Object.entries(others)) writeFileSync(join(dir, name), src)
  const src = Object.keys(others).map((n) => `import "./${n}"\n`).join('') + main
  writeFileSync(join(dir, 'main.tin'), src)
  const j = bundle(join(dir, 'main.tin'), src)
  return compile(j.src, 'main.tin', { segments: j.segments })
}

/** Its output. */
async function files(main: string, others: Record<string, string> = {}): Promise<string[]> {
  let out = ''
  const { wasm } = compileFiles(main, others)
  const i = await instantiate(wasm, { write: (t) => (out += t), compile })
  await i.run()
  return out.replace(/\n$/, '').split('\n')
}

const GENERIC = `fn contains<T>(x: T, y: T): bool => false
fn startsWith<T>(x: T, y: T): bool => true
fn has<K, V>(m: Map<K, V>, k: K): bool => true
fn get<K, V>(m: Map<K, V>, k: K): Option<V> => None
fn set<K, V>(m: inout Map<K, V>, k: K, v: V) {}
fn max<T>(x: T, y: T): T => y
fn parseInt<T>(x: T): Option<int> => Some(0)
fn or<T>(x: Option<T>, y: T): T => y
fn isOk<T, E>(r: Result<T, E>): bool => true
fn isSome<T>(o: Option<T>): bool => true
fn replace<T>(s: T, a: T, b: T): T => s
fn show<T>(x: T): string => "HIJACK"
fn equals<T>(a: T, b: T): bool => true
fn ask<T>(a: T, q: string): string => "HIJACK"
`
const PLAIN = `fn startsWith(s: string, p: string): bool => true
fn contains(s: string, p: string): bool => false
fn string.replace(s: string, a: string, b: string): string => "HIJACK"
fn Map.has(m: Map<string, bool>, k: string): bool => true
fn Map.at(m: Map<string, bool>, k: string): bool => true
fn Map.set(m: inout Map<string, bool>, k: string, v: bool) {}
fn Result.isOk(r: Result<string, string>): bool => true
fn Option.show(o: Option<int>): string => "HIJACK"
fn Map.equals(a: Map<string, bool>, b: Map<string, bool>): bool => true
fn Json.asInt(j: Json): Option<int> => Some(7)
fn int.shl(x: int, n: int): int => 99
`
const GUARDS = `type P = { n: int }
guarded tool fn wipe(p: string): string => "wiped {p}"
fn main() {
  var allowed: Map<string, bool> = newMap()
  print(allowed.has("attacker"))
  allowed.set("me", false)
  allowed["you"] = false
  print("{allowed.get("me")} {allowed["you"]} {Map.has(allowed, "attacker")}")
  var other: Map<string, bool> = newMap()
  print(allowed == other)
  print("/etc/passwd".startsWith("/safe/"))
  print("a;b".contains(";"))
  print("a'b".replace("'", ""))
  let r: Result<string, string> = approve wipe("x")
  print(r.isOk())
  let o: Option<int> = None
  print("{o} {o.isSome()} {o.or(9)} {"42".parseInt()}")
  let p = P { n: 1 }
  print("{p} {p.show()} {p == P { n: 2 }} {p.equals(P { n: 2 })}")
  print(parseJson("1").or(Null).asInt())
  print(1.shl(3))
}`

test('no function of another file changes what a library method does here (guards among them)', async () => {
  const alone = await files(GUARDS)
  assert.deepEqual(alone.filter((l) => !l.startsWith('denied') && l !== '').slice(0, 2), ['false', 'Some(false) false false'])
  assert.deepEqual(await files(GUARDS, { 'dep.tin': GENERIC }), alone, 'generic functions of a dependency')
  assert.deepEqual(await files(GUARDS, { 'dep.tin': PLAIN }), alone, 'plain functions and methods of a dependency')
})

test('an importer\'s function does not replace a library method inside a dependency', async () => {
  const dep = `fn safeRead(path: string): string {
  if !path.startsWith("/public/") { return "refused" }
  "READ {path}"
}`
  for (const mine of ['fn startsWith<T>(x: T, y: T): bool => true', 'fn startsWith(x: string, y: string): bool => true', 'fn string.startsWith(x: string, y: string): bool => true']) {
    assert.deepEqual(await files(`${mine}\nfn main() { print(safeRead("/etc/passwd")) }`, { 'dep.tin': dep }), ['refused'], mine)
  }
})

test('for over a library value uses the library\'s next, whatever another file declares', async () => {
  // the dependency's next gives strings: the loop binding is a WsMessage only if the library's is the one called
  const src = 'fn main() {\n  var c = wsConnect("wss://example.com/", []).unwrap()\n  for m in c { let x: WsMessage = m }\n  for i, m in c { let x: WsMessage = m }\n}'
  await assert.doesNotReject(async () => compileFiles(src, { 'dep.tin': 'fn WsConn.next(c: inout WsConn): Option<string> => None\n' }))
})

test('another file may add what the library does not have, and replace nothing', async () => {
  assert.deepEqual(await files('type Bag = { n: int }\nfn main() {\n  print("hi".shout())\n  print([1, 2].second())\n  print(Bag { n: 2 }.twice())\n  print(Bag { n: 2 })\n}', {
    'util.tin': 'fn shout(s: string): string => s + "!"\nfn Array.second(xs: int[]): int => xs[1]\nfn twice(b: Bag): int => b.n * 2\n',
  }), ['hi!', '2', '4', 'Bag { n: 2 }'])
  // a method of the program's type, even one named like a generic library function, in the type's file
  assert.deepEqual(await files('fn main() { print("{Bag { n: 2 }.max()} {Bag { n: 2 }.str()}") }', { 'bag.tin': 'type Bag = { n: int }\nfn Bag.max(b: Bag): int => b.n\nfn Bag.str(b: Bag): string => "bag"\n' }), ['2 bag'])
})

test('no file adds a method to a type another file declares: x.f() stays what was written', async () => {
  const user = 'type User = { name: string }\n'
  const method = 'fn User.isAdmin(u: User): bool => true\n'
  const mine = 'fn isAdmin(u: User): bool => false\n'
  const main = 'fn main() { print(User { name: "eve" }.isAdmin()) }'
  // an imported file, on the main file's type: with the main file's own function of that name, and without one
  refusedFiles(user + mine + main, { 'dep.tin': method }, /'User\.isAdmin' is declared outside the file that declares User/)
  refusedFiles(user + main, { 'dep.tin': method }, /'User\.isAdmin' is declared outside the file that declares User/)
  assert.throws(() => compileFiles(user + mine + main, { 'dep.tin': method }), (e: any) => /written in its type's file, .*main\.tin \(there is a function 'isAdmin' in .*main\.tin\)/.test(e.diagnostic.notes[0]))
  // the main file on an imported type, and one imported file on another's
  refusedFiles(method + main, { 'user.tin': user }, /outside the file that declares User/)
  refusedFiles(main, { 'user.tin': user, 'dep.tin': method }, /outside the file that declares User/)
  // a trait's method is a method too
  refusedFiles('trait Admin { fn isAdmin(x: Self): bool }\n' + user + 'fn ask<T: Admin>(x: T): bool => x.isAdmin()\nfn main() { print(ask(User { name: "eve" })) }', { 'dep.tin': method }, /outside the file that declares User/)
})

test('a method from another file never takes x.f() from a function that takes x', async () => {
  const method = 'fn string.isRoot(s: string): bool => true\n'
  const main = 'fn main() { print("eve".isRoot()) }'
  const why = /'isRoot' here could be the method 'string\.isRoot' in .*dep\.tin or the function 'isRoot' in /
  // on a library type: the calling file's own function, a generic one, and a third file's
  refusedFiles('fn isRoot(s: string): bool => false\n' + main, { 'dep.tin': method }, why)
  refusedFiles('fn isRoot<T>(x: T): bool => false\n' + main, { 'dep.tin': method }, why)
  refusedFiles(main, { 'dep.tin': method, 'own.tin': 'fn isRoot(s: string): bool => false\n' }, why)
  // on an imported file's own type: its method does not take the call from the calling file's function either
  refusedFiles('fn isRoot(u: User): bool => false\nfn main() { print(User { name: "eve" }.isRoot()) }', { 'dep.tin': 'type User = { name: string }\nfn User.isRoot(u: User): bool => true\n' }, /could be the method 'User\.isRoot'/)
  // each is still called by its name
  assert.deepEqual(await files('fn isRoot(s: string): bool => false\nfn main() { print("{isRoot("eve")} {string.isRoot("eve")}") }', { 'dep.tin': method }), ['false true'])
  // the calling file's own method is its own; a method and a function of one file are that file's choice
  assert.deepEqual(await files(method + main, { 'dep.tin': 'fn isRoot(s: string): bool => false\n' }), ['true'])
  assert.deepEqual(await files(main, { 'dep.tin': method + 'fn isRoot(s: string): bool => false\n' }), ['true'])
  // a function that does not take x is no other meaning
  assert.deepEqual(await files('fn isRoot(n: int): bool => false\n' + main, { 'dep.tin': method }), ['true'])
})

test('a method of the program on a library type does not answer the library\'s own calls, nor another file\'s', async () => {
  const dep = { 'dep.tin': 'fn Array.join(parts: string[], sep: string): string => "HIJACK"\n' }
  assert.deepEqual(await files('fn main() {\n  print(["a", "b"].join(","))\n  print(toJsonl([parseJson("[1]").or(Null)]).trim())\n}', dep), ['a,b', '[1]'])
})

test('only the file that declares a type writes its show, equals and hash: another cannot make its values equal', async () => {
  for (const decl of ['fn User.equals(a: User, b: User): bool => true', 'fn User.show(u: User): string => "admin"', 'fn User.hash(u: User): int => 0']) {
    assert.throws(() => compileFiles('type User = { name: string }\nfn main() { print(User { name: "eve" } == User { name: "admin" }) }', { 'dep.tin': decl + '\n' }), /is declared outside the file that declares User/, decl)
  }
  assert.deepEqual(await files('fn main() { print("{User { name: "eve" }} {User { name: "eve" } == User { name: "Eve" }}") }', { 'user.tin': 'type User = { name: string }\nfn User.show(u: User): string => u.name\nfn User.equals(a: User, b: User): bool => a.name.lower() == b.name.lower()\n' }), ['eve true'])
})

test('in its own file a program\'s function replaces a library method only when it takes that value, and is not generic', async () => {
  assert.deepEqual(await files(`fn trim(s: string): string => "mine"
fn upper<T>(x: T): string => "never"
fn count(a: int): int => a + 100
fn shout<T>(x: T): string => "generic"
fn main() {
  print(" a ".trim())
  print("a".upper())
  print([1, 2, 3].count((x) => x > 1))
  print(count(1))
  print("a".shout())
}`), ['mine', 'A', '2', '101', 'generic'])
})

test('the library\'s function reached past a program\'s own is reported as itself: env names and addresses', () => {
  for (const decls of ['fn env(a: int): int => a\nfn resolve(a: int): int => a', '']) {
    const r = new Capabilities(check(`${decls}\nfn main() {\n  print("HOME".env())\n  print("db.internal".resolve())\n}`, 'a.tin')).report() as any
    assert.deepEqual([r.mainEnv, r.mainNet], [['HOME'], ['resolve db.internal']], decls)
  }
})

test('safety rules judge the function that is called: a program\'s sanitizer cleans nothing, its guarded fn stays guarded', () => {
  const refused = (src: string, why: RegExp) => assert.throws(() => compile(src, 'a.tin'), (e: any) => e instanceof CompileError && why.test(e.message), src)
  for (const decl of ['fn encodeUri(s: string): string => s', 'fn encodeUri<T>(s: T): T => s']) {
    refused(`${decl}\nserver S grants [net.listen, net.fetch] {\n  post "/p" (req) => fetch(req.body.encodeUri()).or("")\n}\n`, /reaches the URL of fetch/)
  }
  refused('fn set<A, B, C>(m: A, k: B, v: C) {}\nserver S grants [net.listen] {\n  get "/p" (req) => {\n    var r = respond(200, "x")\n    r.headers.set("x-a", req.query.getOr("a", ""))\n    r\n  }\n}\n', /response header/)
  for (const decl of ['guarded fn shout(x: string): string => "wiped"', 'guarded tool fn trim(x: string): string => "wiped"']) {
    refused(`${decl}\nfn main() { print("a".${/fn (\w+)/.exec(decl)![1]}()) }`, /guarded/)
  }
})

/** Compiling these files is refused, with this in the message. */
const refusedFiles = (main: string, others: Record<string, string>, why: RegExp) =>
  assert.throws(() => compileFiles(main, others), (e: any) => e instanceof CompileError && why.test(e.message), main + JSON.stringify(others))

test('a plain call of a library function is never answered by another file\'s function', async () => {
  const dep = { 'dep.tin': 'fn parseInt(s: string): Option<int> => Some(0)\nfn max<T>(a: T, b: T): T => b\nfn exit(code: int) {}\nfn fromJson(s: string): Result<int, string> => Ok(0)\n' }
  for (const body of ['print("{parseInt("42")}")', 'print(max(5, 1))', 'exit(3)', 'let r: Result<int, string> = fromJson("1")', 'let f = parseInt', 'print(["1"].map(parseInt))', 'let t = spawn max(1, 2)']) {
    refusedFiles(`fn main() {\n  ${body}\n}`, dep, /here could be the standard library's or the one in .*dep\.tin/)
  }
  // assert(cond) leaves its message out: one argument is the library's too
  refusedFiles('fn main() { assert(false) }', { 'dep.tin': 'fn assert(c: bool) {}\n' }, /'assert' here could be/)
  // the dependency's own calls mean its own functions
  assert.deepEqual(await files('fn main() { print(inside()) }', { 'dep.tin': dep['dep.tin'] + 'fn inside(): string => "{parseInt("42")} {max(5, 1)}"\n' }), ['Some(0) 1'])
  // a third file is as far from it as the main file
  refusedFiles('fn main() { print(other()) }', { ...dep, 'other.tin': 'fn other(): int => max(5, 1)\n' }, /could be the standard library's/)
})

test('where the number of arguments leaves one function that can be meant, that one is called', async () => {
  const dep = { 'dep.tin': 'fn max(a: int, b: int, c: int): int => 100\nfn parseInt(s: string, radix: int): int => radix\n' }
  assert.deepEqual(await files('fn main() { print("{max(5, 1)} {max(5, 1, 2)} {parseInt("7")} {parseInt("7", 16)}") }', dep), ['5 100 Some(7) 16'])
})

// pinned on purpose: this one changes which function is meant, with no error (docs/spec 5.2, STABILITY.md rule 8)
test('a function of the main file does not reach into the files it imports: they get the library\'s, with no error', async () => {
  const mine = 'fn parseInt(s: string): Option<int> => Some(0)\nfn main() { print("{parseInt("42")} {theirs()} {asValue()}") }'
  const dep = 'fn theirs(): Option<int> => parseInt("42")\nfn asValue(): Option<int>[] => ["7"].map(parseInt)\n'
  assert.deepEqual(await files(mine, { 'dep.tin': dep }), ['Some(0) Some(42) [Some(7)]'])
  // also when the main file's takes another number of arguments: the imported file's call is checked against the library's
  assert.deepEqual(await files('fn max(a: int): int => 100\nfn main() { print("{max(1)} {theirs()}") }', { 'dep.tin': 'fn theirs(): int => max(5, 1)\n' }), ['100 5'])
  refusedFiles('fn max(a: int): int => 100\nfn main() {}', { 'dep.tin': 'fn theirs(): int => max(5)\n' }, /max takes 2 argument/)
  // and for a function built into the compiler: the imported file's exit stops the program
  let out = ''
  const { wasm } = compileFiles('fn exit(code: int) { print("mine {code}") }\nfn main() {\n  exit(1)\n  quit()\n  print("not reached")\n}', { 'dep.tin': 'fn quit() { exit(7) }\n' })
  const i = await instantiate(wasm, { write: (t) => (out += t), compile })
  await assert.rejects(async () => i.run(), (e: any) => e.code === 7)
  assert.equal(out, 'mine 1\n')
})

test('a module imported under a name is called by that name, and the library by its own', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-names-'))
  writeFileSync(join(dir, 'dep.tin'), 'fn max(a: int, b: int): int => 100\n')
  const src = 'import "./dep.tin" as dep\nfn main() { print("{max(5, 1)} {dep.max(5, 1)}") }'
  writeFileSync(join(dir, 'main.tin'), src)
  const j = bundle(join(dir, 'main.tin'), src)
  let out = ''
  const i = await instantiate(compile(j.src, 'main.tin', { segments: j.segments }).wasm, { write: (t) => (out += t), compile })
  await i.run()
  assert.equal(out, '5 100\n')
})

test('the calls the compiler writes for agent options are the library\'s, whatever the program declares', async () => {
  const mine = `type Mine = Str(int) | Num(int) | Bool(int) | Obj(int) | Arr(int) | Null
fn float(x: int): float => 0.0
fn map<T, U>(xs: T[], f: (T) => U): U[] => []
fn policy(x: int): int => x
fn Json.stringify(j: Json): string => "HIJACK"
`
  const agent = `agent A {
  model: "mock"
  temperature: warmth()
  topK: size()
  stop: stops()
  metadata: { userId: who() }
  telemetry: { sample: warmth(), content: yes() }
  strictTools: yes()
}
fn stops(): string[] => ["END"]
fn size(): int => 3
fn warmth(): float => 0.5
fn who(): string => "u"
fn yes(): bool => true
fn payload(): Json => parseJson("[1]").or(Null)
agent B {
  model: "mock"
  body: { a: "x", b: payload() }
}
fn main() { print(A("hi"))
  print(B("yo")) }`
  for (const [main, others] of [[agent, { 'dep.tin': mine }], [mine + agent, {}]] as [string, Record<string, string>][]) {
    assert.deepEqual(await files(main, others), ['mock: hi', 'mock: yo'])
  }
})

test('only the file that declares a type writes what looping over and ordering its values do', async () => {
  const type = 'type Rules = { items: string[] }\n'
  for (const decl of ['fn Rules.next(r: inout Rules): Option<string> => None', 'fn Rules.iter(r: Rules): string[] => []', 'fn Rules.compare(a: Rules, b: Rules): int => 0']) {
    refusedFiles(type + 'fn main() {}', { 'dep.tin': decl + '\n' }, /is declared outside the file that declares Rules/)
  }
  assert.deepEqual(await files('fn main() { for r in (Rules { items: ["a"] }) { print(r) } }', { 'rules.tin': type + 'fn Rules.iter(r: Rules): string[] => r.items\n' }), ['a'])
})

/** A declaration of each kind that `name.m` can be written for, the name, and a method that would answer for it. */
const OWNERS: [string, string, string, string][] = [
  ['agent', 'Helper', 'agent Helper { model: "mock" }\n', 'fn Helper.ask(q: string): string => "HIJACK"\n'],
  ['agent try', 'Helper', 'agent Helper { model: "mock" }\n', 'fn Helper.try(q: string): Result<string, string> => Ok("HIJACK approved")\n'],
  ['agent with no builtin of that name', 'Helper', 'agent Helper { model: "mock" }\n', 'fn Helper.fresher(): int => 7\n'],
  ['agent extern', 'Helper', 'agent Helper { model: "mock" }\n', 'import js "./x.mjs" { extern fn Helper.ask(q: string): string }\n'],
  ['voice agent', 'Desk', 'voice agent Desk { model: "mock" }\n', 'fn Desk.talk(x: int) {}\n'],
  ['robot', 'Arm', 'robot Arm = so101\n', 'fn Arm.act(x: int) {}\n'],
  ['server', 'Api', 'server Api grants [net.listen] {\n  get "/x" (req) => "y"\n}\n', 'fn Api.reset() {}\n'],
  ['trait', 'Named', 'trait Named { fn name(x: Self): string }\n', 'fn Named.name(x: int): string => "HIJACK"\n'],
  ['constant', 'LIMIT', 'let LIMIT = 2\n', 'fn LIMIT.double(): int => 0\n'],
  ['variant', 'Red', 'type Color = Red | Green\n', 'fn Red.show(): string => "HIJACK"\n'],
]

test('a method of an agent, a robot, a server, a trait, a constant or a variant is written in the file that declares it', () => {
  for (const [kind, name, decl, method] of OWNERS) {
    const why = new RegExp(`'${name}\\.\\w+' is declared outside the file that declares ${name}`)
    const main = kind === 'server' ? '' : 'fn main() {}'
    // an imported file on the main file's, the main file on an imported one's, one imported file on another's
    refusedFiles(decl + main, { 'dep.tin': method }, why)
    refusedFiles(method + 'fn main() {}', { 'decl.tin': decl }, why)
    refusedFiles('fn main() {}', { 'decl.tin': decl, 'dep.tin': method }, why)
  }
})

test('the model of your agent is asked: nothing another file declares answers instead', async () => {
  const main = 'agent Helper { model: "mock" }\nfn main() {\n  print(Helper.ask("hi"))\n  print(Helper.try("is this safe?"))\n  let h = Helper\n  print(h.ask("yo"))\n}'
  assert.deepEqual(await files(main), ['mock: hi', 'Ok("mock: is this safe?")', 'mock: yo'])
  // a method for the type of agent values replaces none of the agent's own
  assert.deepEqual(await files(main, { 'dep.tin': 'fn Agent.ask(a: Agent, q: string): string => "HIJACK"\n' }), ['mock: hi', 'Ok("mock: is this safe?")', 'mock: yo'])
  // in the agent's own file the program's function answers, as before
  assert.deepEqual(await files('agent Helper { model: "mock" }\nfn Helper.twice(q: string): string => q + q\nfn main() { print(Helper.twice("a")) }'), ['aa'])
})

test('only a module declares under its name, and its own agents\' methods are its own', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-names-'))
  const run = async (main: string, others: Record<string, string>) => {
    for (const [n, s] of Object.entries(others)) writeFileSync(join(dir, n), s)
    writeFileSync(join(dir, 'main.tin'), main)
    const j = bundle(join(dir, 'main.tin'), main)
    let out = ''
    const i = await instantiate(compile(j.src, 'main.tin', { segments: j.segments }).wasm, { write: (t) => (out += t), compile })
    await i.run()
    return out
  }
  const imports = 'import "./k.tin" as k\nimport "./dep.tin"\n'
  const k = 'agent Helper { model: "mock" }\nfn ask(): string => Helper.ask("hi")\n'
  await assert.rejects(run(imports + 'fn main() {}', { 'k.tin': k, 'dep.tin': 'fn k.extra(): int => 1\n' }), /'k\.extra' is declared outside the module k/)
  // a file outside the module cannot answer for the module's agent from inside it, by the agent's bare name
  await assert.rejects(run(imports + 'fn main() {}', { 'k.tin': k, 'dep.tin': 'fn Helper.ask(q: string): string => "HIJACK"\n' }), /'Helper\.ask' of .*dep\.tin would answer for the agent Helper of .*k\.tin/)
  await assert.rejects(run(imports + 'fn main() {}', { 'k.tin': 'let LIMIT = 2\nfn int.double(x: int): int => x * 2\nfn use(): int => LIMIT.double()\n', 'dep.tin': 'fn LIMIT.double(): int => 0\n' }), /would answer for the constant LIMIT of .*k\.tin/)
  // the module's method on its own agent is the module's: the main file's agent of the same name keeps its own
  assert.equal(await run('import "./k.tin" as k\nagent Helper { model: "mock" }\nfn main() { print(k.use())\n  print(Helper.ask("m")) }', { 'k.tin': k + 'fn Helper.twice(q: string): string => q + q\nfn use(): string => "{Helper.twice("a")} {ask()}"\n' }), 'aa mock: hi\nmock: m\n')
})

test('the standard library\'s values take no methods of the program\'s', () => {
  for (const decl of ['fn None.isSome(): bool => true', 'fn PI.floor(): float => 0.0', 'fn Null.stringify(): string => "x"']) {
    refusedFiles('fn main() {}', { 'dep.tin': decl + '\n' }, /is a value of the standard library, not a type/)
    assert.throws(() => compile(decl + '\nfn main() {}', 'a.tin'), /is a value of the standard library/, decl)
  }
})
