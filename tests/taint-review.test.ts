// After the F1 fix (src/taint.ts; compiler/check.tin the same): the ways round the taint rules its review found (failed
// reads, writes at a chosen position) and the programs it refused that it should not have (a handler's own values; the
// array an item was only read from). Only `echo` is ever named, and nothing here is run.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tsCheckDump } from './selfhost-ir.ts'
import { firstDiff, tinDumps, LIBS } from './selfhost-helpers.ts'
import { compile, CompileError } from '../src/compiler.ts'
import { HANDLES } from '../src/taint.ts'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** every program a test here checked, for the self-hosted checker */
const all: [string, string][] = []
const build = (name: string, src: string) => {
  all.push([name, src])
  return () => compile(src, name)
}
const refused = (name: string, src: string, why: RegExp) =>
  assert.throws(build(name, src), (e: unknown) => e instanceof CompileError && why.test(e.message), `${name} compiled, or failed for another reason:\n${src}`)
const ok = (name: string, src: string) => assert.doesNotThrow(build(name, src), `${name} was refused:\n${src}`)

const RUN = /tool 'run' lets the model choose a program to run or its arguments without anyone approving it/
const AGENT = 'agent A { model: "mock", tools: [run] }\nfn main() { print(A("run \'hi\'")) }\n'
const echo = (args: string) => `match exec("echo", ${args}) { Ok(r) => r.stdout, Err(e) => e }`

// ── an error names what it was asked for ─────────────────────────────────
/** A tool that turns each byte of cmd into digits through `clean`, parses them back and echoes the characters. */
const through = (clean: string) => `/// Run.
tool fn run(cmd: string): string {
  var out: char[] = []
  for i in 0..cmd.len { out.push(char(parseInt(clean(cmd.byteAt(i))).or(32))) }
  ${echo('[fromChars(out)]')}
}
fn clean(n: int): string {
${clean}
}
${AGENT}`
const cut = (read: string) => `  match ${read} {
    Ok(_) => "",
    Err(e) => e.split("review/")[1].split(";")[0],
  }`
const nowhere = '"/nonexistent-tin-review/{n};"'

test('what a failed read says about an outside number is outside data too', () => {
  refused('readFile error.tin', through(cut(`readFile(${nowhere})`)), RUN)
  refused('readBytes error.tin', through(cut(`readBytes(${nowhere})`)), RUN)
  refused('listDir error.tin', through(cut(`listDir(${nowhere})`)), RUN)
  refused('stat error.tin', through(cut(`stat(${nowhere})`)), RUN)
  refused('readFile as a value.tin', through('  let read = readFile\n' + cut(`read(${nowhere})`)), RUN)
  refused('readFile passed on.tin', through(cut(`use(readFile, ${nowhere})`)) .replace('fn clean', 'fn use(f: (string) => Result<string, string>, p: string): Result<string, string> => f(p)\nfn clean'), RUN)
  refused('fetch error.tin', through(cut('fetch("ftp://nonexistent-tin-review/{n};")')), RUN)
  refused('http error.tin', through(cut('http("GET", "ftp://nonexistent-tin-review/{n};", [], bytesOf([]))')), RUN)
})

test('what A.restore says about the text it was given is outside data too, and so is what an agent saves or fails with', () => {
  const M = 'agent M { model: "mock" }\n'
  // restore's error names a tool in the saved conversation: a number goes in as the name and comes back
  const state = '"\\\{\\"tin\\":\\"agent\\",\\"version\\":1,\\"messages\\":[\\\{\\"role\\":\\"assistant\\",\\"content\\":[\\\{\\"type\\":\\"tool_use\\",\\"id\\":\\"1\\",\\"name\\":\\"q;{n};\\",\\"input\\":\\\{}}]}]}"'
  refused('restore error.tin', M + through(`  let state = ${state}
  let b = M.fresh()
  match b.restore(state) {
    Ok(_) => "",
    Err(why) => why.split(";")[1],
  }`), RUN)
  refused('restore of an agent value.tin', M + through(`  let b = agent { model: "mock" }
  match b.restore("{n};") {
    Ok(_) => "",
    Err(why) => why.split(";")[0],
  }`), RUN)
  // (these were refused before: an agent's saved conversation, reply and failure are the model's)
  const modelText = /a program to run or its arguments|reaches extern|without anyone approving/
  refused('a saved conversation.tin', M + through('  let b = M.fresh()\n  let _ = b.try("{n};")\n  b.save().split(";")[0]'), modelText)
  refused('a failed question.tin', M + through('  match M.fresh().try("{n};") {\n    Ok(t) => t.split(";")[0],\n    Err(why) => "{why}".split(";")[0],\n  }'), modelText)
})

test('a file the program names, or a number picks, is still read and used as before', () => {
  // the program's own path: what the file holds is the program's data
  ok('own file.tin', `/// Run.\ntool fn run(n: int): string {\n  let args = readFile("args.txt").or("").split(" ")\n  ${echo('args')}\n}\n${AGENT}`)
  // a numbered file: its text as a whole goes where it went before
  ok('numbered file as it is.tin', `/// Run.\ntool fn run(n: int): string {\n  ${echo('[readFile("notes/{n}.txt").or("")]')}\n}\n${AGENT}`)
  ok('numbered file returned.tin', `/// Read.\ntool fn run(n: int): string => readFile("notes/{n}.txt").or("").split("\\n")[0]\n${AGENT}`)
})

// ── an on handler's own values ───────────────────────────────────────────
const HANDLER = /an 'on' handler of agent 'this agent' lets the model choose a program to run or its arguments/
const handler = (outer: string, body: string, ev = 'text(t)') => `fn main() {
${outer}
  let a = agent { model: "mock", on ${ev} => {
${body}
  } }
  print(a("hi"))
}
`

test('an on handler may take apart what the program itself captured', () => {
  ok('own command split.tin', handler('  let cmd = "echo hello"', '    let words = cmd.split(" ")\n    let r = exec(words[0], words.slice(1, words.len))\n    print("{r:?}")'))
  ok('own log path.tin', handler('  let dir = "/tmp/tin-review-logs"\n  let turn = 3', '    let _ = appendFile("{dir.trim()}/{turn:x}.log", "call\\n")', 'toolCall(name)'))
  ok('own number as text.tin', handler('  let n = 65', '    let r = exec("echo", ["{char(n)}"])\n    print("{r:?}")'))
})

test('what a handler captured from outside is still followed into it', () => {
  const inTool = (sig: string, captured: string) => `/// Run.
tool fn run(${sig}): string {
  let inner = agent { model: "mock", on text(t) => {
    let r = exec("echo", [${captured}])
    print("{r:?}")
  } }
  inner("go")
}
${AGENT}`
  refused('a captured parameter.tin', inTool('cmd: string', 'cmd'), /lets the model choose a program to run/)
  refused('a captured parameter taken apart.tin', inTool('cmd: string', 'cmd.split(" ")[0]'), /lets the model choose a program to run/)
  refused('a captured number as text.tin', inTool('n: int', '"{char(n)}"'), /lets the model choose a program to run/)
  refused('a captured reply.tin', `agent B { model: "mock" }\n${handler('  let cmd = B("what?")', '    let r = exec("echo", [cmd])\n    print("{r:?}")')}`, /a program to run|reaches extern|without anyone approving/)
  refused('a handler given the model\'s text.tin', handler('', '    let r = exec("echo", [t])\n    print("{r:?}")'), HANDLER)
})

// ── writing through an item outside data chose ───────────────────────────
/** A tool that stores the program's own numbers at places cmd's bytes choose, reads the positions back and echoes them. */
const placed = (decl: string, setup: string, write: string, read: string) => `${decl}
/// Run.
tool fn run(cmd: string): string {
  var out: char[] = []
  for j in 0..cmd.len {
${setup}
    ${write}
    var code = 0
    for k in 0..128 { code += k * ${read} }
    out.push(char(code))
  }
  ${echo('[fromChars(out)]')}
}
${AGENT}`
const CELLS = '    var cells: N[] = []\n    for k in 0..128 { cells.push(N { v: 0 }) }'
const ROWS = '    var rows: int[][] = []\n    for k in 0..128 { rows.push([0]) }'
const N = 'type N = { v: int }\n'
const AT = 'cmd.byteAt(j)'

test('a position written through a field or an inner array is outside data', () => {
  refused('a field of an item.tin', placed(N, CELLS, `cells[${AT}].v = 1`, 'cells[k].v'), RUN)
  refused('a field of a field of an item.tin', placed(N + 'type W = { a: N }\n', '    var cells: W[] = []\n    for k in 0..128 { cells.push(W { a: N { v: 0 } }) }', `cells[${AT}].a.v = 1`, 'cells[k].a.v'), RUN)
  refused('a tuple field of an item.tin', placed('', '    var cells: (int, int)[] = []\n    for k in 0..128 { cells.push((0, 0)) }', `cells[${AT}].0 = 1`, 'cells[k].0'), RUN)
  refused('a char field of an item.tin', placed('type C = { c: char }\n', "    var cells: C[] = []\n    for k in 0..128 { cells.push(C { c: ' ' }) }", `cells[${AT}].c = 'x'`, "(if cells[k].c == 'x' { 1 } else { 0 })"), RUN)
  refused('an inner array passed inout.tin', placed('fn set(r: inout int[]) { r[0] = 1 }\n', ROWS, `set(&rows[${AT}])`, 'rows[k][0]'), RUN)
  refused('an inner array pushed to.tin', placed('', ROWS, `rows[${AT}].push(1)`, '(rows[k].len - 1)'), RUN)
  refused('a record passed inout.tin', placed(N + 'fn set(n: inout N) { n.v = 1 }\n', CELLS, `set(&cells[${AT}])`, 'cells[k].v'), RUN)
  refused('a record passed on twice.tin', placed(N + 'fn set(n: inout N) { n.v = 1 }\nfn pass(n: inout N) { set(&n) }\n', CELLS, `pass(&cells[${AT}])`, 'cells[k].v'), RUN)
  refused('a method that changes its item.tin', placed(N + 'fn N.set(n: inout N) { n.v = 1 }\n', CELLS, `cells[${AT}].set()`, 'cells[k].v'), RUN)
  refused('a helper given the array and the place.tin', placed(N + 'fn put(s: inout N[], i: int) { s[i].v = 1 }\n', CELLS, `put(&cells, ${AT})`, 'cells[k].v'), RUN)
  refused('an inner array replaced.tin', placed('fn set(r: inout int[]) { r = [1] }\n', ROWS, `set(&rows[${AT}])`, 'rows[k][0]'), RUN)
  refused('an inner array replaced by a generic.tin', placed('fn put<T>(x: inout T, v: T) { x = v }\n', ROWS, `put(&rows[${AT}], [1])`, 'rows[k][0]'), RUN)
  refused('a record replaced.tin', placed(N + 'fn set(n: inout N) { n = N { v: 1 } }\n', CELLS, `set(&cells[${AT}])`, 'cells[k].v'), RUN)
  refused('an inner array pushed to by a helper.tin', placed('fn add(r: inout int[]) { r.push(1) }\n', ROWS, `add(&rows[${AT}])`, '(rows[k].len - 1)'), RUN)
  refused('a set in an item.tin', placed('', '    var sets: Set<int>[] = []\n    for k in 0..128 { sets.push(newSet()) }', `sets[${AT}].add(1)`, 'sets[k].len'), RUN)
  refused('a map in an item.tin', placed('', '    var maps: Map<int, int>[] = []\n    for k in 0..128 { maps.push(newMap()) }', `maps[${AT}].set(0, 1)`, 'maps[k].getOr(0, 0)'), RUN)
})

test('reading an item an outside number chose, or changing one the program chose, leaves the array the program\'s own', () => {
  const type = 'type C = { name: string, n: int }\nfn label(c: C): string => c.name\nfn bump(c: inout C) { c.n += 1 }\n'
  const own = (body: string) => `${type}
/// Run.
tool fn run(i: int): string {
  var cs = [C { name: "a", n: 0 }, C { name: "b", n: 0 }]
${body}
  ${echo('[cs[0].name]')}
}
${AGENT}`
  ok('an item read by a helper.tin', own('  print(label(cs[i]))'))
  ok('an item the program chose, changed.tin', own('  cs[1].n = i\n  bump(&cs[0])'))
  ok('a number counted in a chosen item.tin', `/// Run.
tool fn run(i: int): string {
  var counts = [0, 0, 0]
  counts[i] += 1
  ${echo('["{counts[0]}"]')}
}
${AGENT}`)
})

// ── reading an item does not change what it was read from ────────────────
const ITEM = 'type C = { name: string, n: int, tags: string[] }\nfn label(c: C): int => c.name.len\nfn label2(c: C): string => c.name\nfn same(c: C): C => c\nfn put(c: inout C, s: string) { c.name = s }\nfn bump(c: inout C) { c.n += 1 }\n'
const TWO = '[C { name: "a", n: 0, tags: ["x"] }, C { name: "b", n: 0, tags: ["y"] }]'
/** A tool that binds what an outside number picks in `body`, then echoes `used`. */
const picking = (body: string, used = 'cs[0].name', setup = `  var cs = ${TWO}`) => `${ITEM}
/// Run.
tool fn run(i: int, cmd: string): string {
${setup}
${body}
  ${echo(`[${used}]`)}
}
${AGENT}`
const FIXED = `  let cs = ${TWO}`
const MAP = '  var m: Map<string, C> = newMap()\n  m["0"] = C { name: "a", n: 0, tags: [] }\n  let none = C { name: "none", n: 0, tags: [] }'
const GRID = '  let g = [["a"], ["b"]]'

test('what an outside number picked is outside data; the array or map it came from stays the program\'s own', () => {
  ok('a copy of an item.tin', picking('  let c = cs[i]\n  print(c.n)'))
  ok('an item of a fixed array.tin', picking('  let c = cs[i]\n  print(c.n)\n  print(c.name.len)', 'cs[0].name', FIXED))
  ok('a var copy changed.tin', picking('  var c = cs[i]\n  c.n = 5\n  bump(&c)\n  print(c.n)'))
  ok('an item a helper reads.tin', picking('  let c = cs[i]\n  print(label(c))', 'cs[0].name', FIXED))
  ok('an inner array.tin', picking('  let row = g[i]\n  print(row.len)', 'g[0][0]', GRID))
  ok('a field of an item.tin', picking('  let tags = cs[i].tags\n  print(tags.len)', 'cs[0].name', FIXED))
  ok('an item chosen by if.tin', picking('  let c = if i > 0 { cs[i] } else { cs[0] }\n  print(c.n)'))
  ok('a value of a map.tin', picking('  let c = m.getOr("{i}", none)\n  print(c.n)', 'm.getOr("0", none).name', MAP))
  ok('a value of a map matched.tin', picking('  match m.get("{i}") {\n    Some(c) => print(c.n),\n    None => {}\n  }', 'm.getOr("0", none).name', MAP))
  ok('a slice.tin', picking('  let part = cs.slice(0, i)\n  print(part.len)'))
  ok('an item printed.tin', picking('  print(cs[i])\n  print("{cs[i]}")\n  print(cs[i] == cs[0])\n  print(cs[i].name.len)'))
  ok('an inner array joined and searched.tin', picking('  print(g[i].join(","))\n  print(g[i].contains("a"))', 'g[0][0]', GRID))
  ok('a bound item of a fixed array printed.tin', picking('  let c = cs[i]\n  print(c)\n  assertEq(c.n, 0)', 'cs[0].name', FIXED))
  ok('an item in a loop up to it.tin', picking('  for k in 0..i {\n    let c = cs[k]\n    print(c.n)\n  }'))
})

test('what was picked stays outside data wherever it goes, and writes still reach the array', () => {
  const no = (name: string, body: string, used?: string, setup?: string) => refused(name, picking(body, used, setup), RUN)
  no('the picked item itself.tin', '  let c = cs[i]', 'c.name')
  no('the picked item of a fixed array.tin', '  let c = cs[i]', 'c.name', FIXED)
  no('a second name for it.tin', '  let c = cs[i]\n  let d = c', 'd.name', FIXED)
  no('a third name.tin', '  let c = cs[i]\n  let d = c\n  let e = d', 'e.name')
  no('a field of it.tin', '  let c = cs[i]\n  let n = c.name', 'n', FIXED)
  no('its inner array.tin', '  let c = cs[i]\n  let ts = c.tags', 'ts[0]', FIXED)
  no('put into another array.tin', '  let c = cs[i]\n  let out = [c]', 'out[0].name', FIXED)
  no('pushed onto another array.tin', '  var out: C[] = []\n  let c = cs[i]\n  out.push(c)', 'out[0].name', FIXED)
  no('written back into the array.tin', '  let c = cs[i]\n  cs[0] = c')
  no('written back by field.tin', '  let c = cs[i]\n  cs[0].name = c.name')
  no('captured by a lambda.tin', '  let c = cs[i]\n  let f = () => c.name', 'f()', FIXED)
  no('through a task.tin', '  let c = cs[i]\n  let t = spawn label2(c)\n  let n = await t', 'n', FIXED + '\n')
  no('returned by a helper.tin', '  let c = cs[i]\n  let n = same(c).name', 'n', FIXED)
  no('an inner array item.tin', '  let row = g[i]', 'row[0]', GRID)
  no('a value of a map itself.tin', '  let c = m.getOr("{i}", none)', 'c.name', MAP)
  no('a matched value of a map.tin', '  var out = ""\n  match m.get("{i}") {\n    Some(c) => { out = c.name },\n    None => {}\n  }', 'out', MAP)
  no('a slice itself.tin', '  let part = cs.slice(i, i + 1)', 'part[0].name')
  no('the picked item printed into text.tin', '  let c = "{cs[i]}"', 'c', FIXED)
  no('the picked row joined.tin', '  let row = g[i].join(",")', 'row', GRID)
  no('text pushed into a map value.tin', '  m["0"].tags.push(cmd)\n  let c = m.getOr("0", none)', 'c.tags[0]', MAP)
  no('text added to a map value\'s field.tin', '  m["0"].name += cmd', 'm.getOr("0", none).name', MAP)
  no('text pushed into an item.tin', '  cs[0].tags.push(cmd)', 'cs[0].tags[1]')
  no('text pushed through a chosen item.tin', '  cs[i].tags.push("z")', 'cs[0].tags[0]')
  no('text written, then the item read.tin', '  cs[0].name = cmd\n  let c = cs[0]', 'c.name')
  no('an item changed by a helper given the text.tin', '  put(&cs[0], cmd)\n  let c = cs[0]\n  print(c.n)')
  no('a map value written with text.tin', '  m["0"] = C { name: cmd, n: 0, tags: [] }\n  let c = m.getOr("0", none)\n  print(c.n)', 'm.getOr("0", none).name', MAP)
})

test('every library record that holds something of the host is treated as shared, not copied', () => {
  const root = join(import.meta.dirname, '..')
  const sources = [...['prelude', 'serve-prelude', 'robot-prelude'].map((n) => readFileSync(join(root, 'src', n + '.ts'), 'utf8')), ...readdirSync(join(root, 'std')).filter((n) => n.endsWith('.tin')).map((n) => readFileSync(join(root, 'std', n), 'utf8'))]
  const held = sources.flatMap((s) => [...s.matchAll(/^type (\w+)(?:<[^>]*>)? = \{(?:[^\n]*\b(?:__h|__w|handle)| h): int\b/gm)].map((m) => m[1]))
  assert.ok(held.length >= 12, held.join(' '))
  for (const name of held) assert.ok(HANDLES.has(name), `add ${name} to HANDLES (src/taint.ts) and isHandleName (compiler/check.tin)`)
})

test('a process, a socket or a closure picked out of an array is still the same one', () => {
  const spawned = (body: string) => `fn main() {
  let reply = A("x")
${body}
}
agent A { model: "mock" }
`
  const to = /a program to run or its arguments/
  const start = '  let ps = [command("sh", []).start().unwrap()]\n'
  refused('a picked process written.tin', spawned(start + '  let p = ps[0]\n  p.write(reply).unwrap()'), to)
  refused('a picked process written on a task.tin', spawned(start + '  let p = ps[0]\n  let t = spawn p.write(reply)\n  print((await t).isOk())'), to)
  refused('a process in a record written.tin', 'type R = { p: ExecProcess }\n' + spawned(start + '  let r = R { p: ps[0] }\n  r.p.write(reply).unwrap()'), to)
})

// ── the checker written in Tin ───────────────────────────────────────────
test('the checker written in Tin gives the same verdict, message and IR on every program above', async () => {
  const got = await tinDumps('compiler/check-main.tin', [...LIBS, ...all.map(([, s]) => s)])
  assert.ok(all.length >= 8, String(all.length))
  for (const [i, [name, src]] of all.entries()) assert.equal(got[i], tsCheckDump(src), firstDiff(name, got[i], tsCheckDump(src)))
})
