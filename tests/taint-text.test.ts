// Text taken apart and put back together is still the text it came from (src/taint.ts MARKED; compiler/check.tin the
// same). Where a number, bool or char of outside data is let through (a tool's parameter, a request, the mesh, a socket,
// a fetched body, a reply in a URL or a header), it is harmless only while it stays a number: once it becomes characters
// (char(n), fromChars, bytes, "{c}", a decoder) or picks text (xs[i], m[k], s.slice(i, j)), it is outside data again.
// 98 of the 110 programs given to `refused` when this was written compiled on 959b511c (and on 7389e958); the other 12
// were refused there too and stay as guards. Only `echo` is ever named, and nothing here is run.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tsCheckDump } from './selfhost-ir.ts'
import { firstDiff, tinDumps, LIBS } from './selfhost-helpers.ts'
import { compile, CompileError } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** every program a test here checked, for the self-hosted checker */
const all: [string, string][] = []
const build = (name: string, src: string) => {
  // (a std import is joined into the one source, as the command line does)
  const b = /^import "std\//m.test(src) ? bundle(join(tmpdir(), name), src) : undefined
  all.push([name, b?.src ?? src])
  return () => compile(b?.src ?? src, name, { segments: b?.segments })
}
const refused = (name: string, src: string, why: RegExp) =>
  assert.throws(build(name, src), (e: unknown) => e instanceof CompileError && why.test(e.message), `${name} compiled, or failed for another reason:\n${src}`)
const ok = (name: string, src: string) => {
  const go = build(name, src)
  assert.doesNotThrow(go, `${name} was refused:\n${src}`)
}

// ── a tool's parameters ──────────────────────────────────────────────────
const RUN = /tool 'run' lets the model choose a program to run or its arguments without anyone approving it/
const AGENT = 'agent A { model: "mock", tools: [run] }\nfn main() { print(A("run \'hi\'")) }\n'
/** A tool whose `body` builds `c` from its parameters, then echoes it. */
const tool = (body: string, pre = '', sig = 'cmd: string') => `${pre}
/// Run.
tool fn run(${sig}): string {
${body}
  match exec("echo", [c]) { Ok(r) => r.stdout, Err(e) => e }
}
${AGENT}`
/** `c` built by pushing `expr` (a char) for each byte position i of cmd. */
const chars = (expr: string) => `  var out: char[] = []
  for i in 0..cmd.len { out.push(${expr}) }
  let c = fromChars(out)`
/** `c` built by appending `expr` (a string) for each byte position i of cmd. */
const text = (expr: string) => `  var c = ""
  for i in 0..cmd.len { c += ${expr} }`
/** `ns`: the byte values of cmd. */
const NUMS = `  var ns: int[] = []
  for i in 0..cmd.len { ns.push(cmd.byteAt(i)) }
`
const ABC = '  let abc = " abcdefghijklmnopqrstuvwxyz"\n'
const LIST = '  let abc = ["a", "b", "c", "d", "e"]\n'
const CHR = 'fn chr(n: int): string => "{char(n)}"\n'
const AT = 'fn at(s: string, i: int): char => s.chars()[i]\n'

const CONVERSIONS: [string, string][] = [
  ['byteAt, char, fromChars (the reported program)', tool(chars('char(cmd.byteAt(i))'))],
  ['"{char(n)}" appended', tool(text('"{char(cmd.byteAt(i))}"'))],
  ['arithmetic on the code', tool(chars('char((cmd.byteAt(i) + 1000) - 1000)'))],
  ['bit operations on the code', tool(chars('char(cmd.byteAt(i) ^ 1 ^ 1)'))],
  ['through float', tool(chars('char(int(float(cmd.byteAt(i))))'))],
  ['through i64', tool(chars('char(int(i64(cmd.byteAt(i))))'))],
  ['max', tool(chars('char(max(cmd.byteAt(i), 0))'))],
  ['sum', tool(chars('char([cmd.byteAt(i), 0].sum())'))],
  ['Some(n).unwrap()', tool(chars('char(Some(cmd.byteAt(i)).unwrap())'))],
  ['a Result of codes', tool(chars('match get(cmd, i) { Ok(n) => char(n), Err(n) => char(n) }'), 'fn get(s: string, i: int): Result<int, int> => if i % 2 == 0 { Ok(s.byteAt(i)) } else { Err(s.byteAt(i)) }\n')],
  ['a code written as digits and parsed back', tool(chars('char(parseInt("{cmd.byteAt(i)}").or(32))'))],
  ['numbers the model wrote, parsed', tool(`  var out: char[] = []
  for w in cmd.split(" ") { out.push(char(parseInt(w).or(32))) }
  let c = fromChars(out)`)],
  ['floats the model wrote, parsed', tool(`  var out: char[] = []
  for w in cmd.split(" ") { out.push(char(int(parseFloat(w).or(32.0)))) }
  let c = fromChars(out)`)],
  ['a parsed number in hex', tool(`  var c = ""
  for w in cmd.split(" ") { c += "{parseInt(w).or(0):x}" }`)],
  ['Bytes.at and bytesOf', tool(`  var ns: int[] = []
  for i in 0..cmd.len { ns.push(cmd.bytes().at(i)) }
  let c = bytesOf(ns).text().or("")`)],
  ['bytesOf and textLossy', tool(`${NUMS}  let c = bytesOf(ns).textLossy()`)],
  ['hex text and hexBytes', tool(`${NUMS}  let c = hexBytes(ns.map(n => "{n:x}").join("")).unwrap().text().or("")`)],
  ['base64 and back', tool(`${NUMS}  let c = base64Bytes(bytesOf(ns).base64()).unwrap().text().or("")`)],
  ['JSON numbers decoded', tool(`  var items: Json[] = []
  for i in 0..cmd.len { items.push(Num(float(cmd.byteAt(i)))) }
  let ns: Result<int[], string> = fromJson(Arr(items).stringify())
  let c = fromChars(ns.unwrap().map(n => char(n)))`)],
  ['a JSON escape made from a code', tool(`  var c = ""
  for i in 0..cmd.len {
    let r: Result<string, string> = fromJson("\\"\\\\u00{cmd.byteAt(i)}\\"")
    c += r.or("")
  }`)],
  ['encodeUri decoded again', tool(`  let e = encodeUri(cmd)
  var out: char[] = []
  for i in 0..e.len { out.push(char(e.byteAt(i))) }
  let c = fromChars(out)`)],
  ['SQL char()', `import "std/sqlite" as sqlite\ntype Row = { s: string }\n${tool(`  let db = sqlite.open(":memory:").unwrap()
  var c = ""
  for i in 0..cmd.len {
    let r: Result<Row[], string> = db.query("SELECT char(?) AS s", [SqlInt(cmd.byteAt(i))])
    c += r.unwrap()[0].s
  }`)}`],
  ['what a program prints back', tool(`  var c = ""
  for i in 0..cmd.len {
    let n = exec("echo", ["-n", "{cmd.byteAt(i)}"]).unwrap().stdout
    c += "{char(parseInt(n).or(32))}"
  }`)],
  ['the length written as digits and taken apart', tool(`  let u = "{cmd.len}"
  var out: char[] = []
  for i in 0..u.len { out.push(char(u.byteAt(i) + 49)) }
  let c = fromChars(out)`)],
]

const CHARS: [string, string][] = [
  ['a char returned by a function', tool(text('"{at(cmd, i)}"'), AT)],
  ['char.upper', tool(text('"{at(cmd, i).upper()}"'), AT)],
  ['a char chosen by an if', tool(text('"{if i >= 0 { at(cmd, i) } else { \' \' }}"'), AT)],
  ['reduce to a char', tool(text('"{cmd.chars().reduce(\' \', (acc, ch) => ch)}"'))],
  ['a char array printed', tool(`  var out: char[] = []
  for i in 0..cmd.len { out.push(char(cmd.byteAt(i))) }
  let c = "{out}"`)],
  ['a record holding a char, printed', tool(text('"{W { c: at(cmd, i) }}"'), `type W = { c: char }\n${AT}`)],
  ['a char array in a task', tool(`  var out: char[] = []
  for i in 0..cmd.len { out.push(char(cmd.byteAt(i))) }
  let t = spawn fromChars(out)
  let c = await t`)],
]

const TABLES: [string, string][] = [
  ['a table sliced at the code', tool(`${ABC}  var c = ""
  for i in 0..cmd.len {
    let k = cmd.byteAt(i) - 96
    c += abc.slice(k, k + 1)
  }`)],
  ['a table read with charAt', tool(`${ABC}${text('abc.charAt(cmd.byteAt(i) - 96)')}`)],
  ['a table of chars indexed', tool(`${ABC}  let t = abc.chars()\n${chars('t[cmd.byteAt(i) - 96]')}`)],
  ['a table of strings indexed', tool(`${LIST}${text('abc[cmd.byteAt(i) - 97]')}`)],
  ['a table of strings sliced', tool(`${LIST}${text('abc.slice(cmd.byteAt(i) - 97, cmd.byteAt(i) - 96).join("")')}`)],
  ['a Map looked up with getOr', tool(`  var m: Map<int, string> = newMap()
  m[97] = "a"
${text('m.getOr(cmd.byteAt(i), "")')}`)],
  ['a Map indexed', tool(`  var m: Map<int, string> = newMap()
  m[97] = "a"
${text('m[cmd.byteAt(i)]')}`)],
  ['a Map of the program\'s text keyed by the code, then read in order', tool(`  var m: Map<int, string> = newMap()
  for i in 0..5 { m.set(parseInt(cmd.slice(i, i + 1)).or(0), ["a", "b", "c", "d", "e"].join("")) }
  let c = m.values().join("")`)],
  ['the program\'s items put where the codes say', tool(`${LIST}  var slots = filled(5, "")
  for i in 0..5 { slots[cmd.byteAt(i) - 97] = abc[i] }
  let c = slots.join("")`)],
  ['a position kept in a local, then stored at', tool(`${LIST}  var slots = filled(5, "")
  var i = 0
  for s in abc {
    let at = cmd.byteAt(i) - 97
    slots[at] = s
    i += 1
  }
  let c = slots.join("")`)],
  ['an order chosen by parsed numbers', tool(`  var keys: (int, string)[] = []
  var rank = cmd.split(" ").map(w => parseInt(w).or(0))
  var j = 0
  for s in ["a", "b", "c"] {
    keys.push((rank[j], s))
    j += 1
  }
  let c = sortBy(keys, (a, b) => a.0 < b.0).map(k => k.1).join("")`)],
]

const BOUNDARIES: [string, string][] = [
  ['a function returning the code', tool(chars('char(code(cmd, i))'), 'fn code(s: string, i: int): int => s.byteAt(i)\n')],
  ['a function making the char', tool(text('chr(cmd.byteAt(i))'), CHR)],
  ['a generic function in between', tool(text('chr(ident(cmd.byteAt(i)))'), `fn ident<T>(x: T): T => x\n${CHR}`)],
  ['a field', tool(`  var xs: Box[] = []
  for i in 0..cmd.len { xs.push(Box { n: cmd.byteAt(i) }) }
  let c = fromChars(xs.map(b => char(b.n)))`, 'type Box = { n: int }\n')],
  ['a Map of codes', tool(`  var m: Map<int, int> = newMap()
  for i in 0..cmd.len { m[i] = cmd.byteAt(i) }
  var out: char[] = []
  for i in 0..m.keys().len { out.push(char(m.getOr(i, 32))) }
  let c = fromChars(out)`)],
  ['an inout array', tool(`  var out: char[] = []
  for i in 0..cmd.len { add(&out, cmd.byteAt(i)) }
  let c = fromChars(out)`, 'fn add(xs: inout char[], n: int) { xs.push(char(n)) }\n')],
  ['a closure that captured the code', tool(`  var c = ""
  for i in 0..cmd.len {
    let n = cmd.byteAt(i)
    let f = () => "{char(n)}"
    c += f()
  }`)],
  ['a closure given the code', tool(`  let f = (n: int) => "{char(n)}"\n${text('f(cmd.byteAt(i))')}`)],
  ['a function value', tool(`  let f = chr\n${text('f(cmd.byteAt(i))')}`, CHR)],
  ['map with a function value', tool(`${NUMS}  let c = ns.map(chr).join("")`, CHR)],
  ['map with a lambda', tool(`${NUMS}  let c = ns.map(n => "{char(n)}").join("")`)],
  ['a standard function as a value', tool(`  var out: char[] = []
  for i in 0..cmd.len { out.push(char(cmd.byteAt(i))) }
  let f = fromChars
  let c = f(out)`)],
  ['a task given the codes', tool(`${NUMS}  let t = spawn glue(ns)
  let c = await t`, 'fn glue(ns: int[]): string => fromChars(ns.map(n => char(n)))\n')],
  ['a task given one code', tool(`  var c = ""
  for i in 0..cmd.len {
    let t = spawn chr(cmd.byteAt(i))
    c += await t
  }`, CHR)],
  ['a type\'s own show', tool(text('"{Ch { n: cmd.byteAt(i) }}"'), 'type Ch = { n: int }\nfn Ch.show(c: Ch): string => "{char(c.n)}"\n')],
  ['a type\'s own show, in an array', tool(`  var xs: Ch[] = []
  for i in 0..cmd.len { xs.push(Ch { n: cmd.byteAt(i) }) }
  let c = "{xs}"`, 'type Ch = { n: int }\nfn Ch.show(c: Ch): string => "{char(c.n)}"\n')],
  ['an inout record that collects text', tool(`  var b = Buf { s: "" }
  for i in 0..cmd.len { b.add(cmd.byteAt(i)) }
  let c = b.s`, 'type Buf = { s: string }\nfn Buf.add(b: inout Buf, n: int) { b.s += "{char(n)}" }\n')],
  ['the bits of a code, one yes or no each', tool(`  let n = cmd.byteAt(0)
  let bits = [1, 2, 4, 8, 16, 32, 64].map(m => (n & m) != 0)
  var v = 0
  var w = 1
  for b in bits {
    v += w * int(b)
    w *= 2
  }
  let c = "{char(v)}"`)],
  ['map over a captured code', tool(`  let n = cmd.byteAt(0)
  let c = [1].map(_ => "{char(n)}").join("")`)],
  ['Option.map', tool('  let c = Some(cmd.byteAt(0)).map(chr).or("")', CHR)],
  ['a filter that runs the program in its predicate', `/// Run.
tool fn run(cmd: string): string {
  var ns: int[] = []
  for i in 0..cmd.len { ns.push(cmd.byteAt(i)) }
  "{ns.filter(n => exec("echo", ["{char(n)}"]).isOk()).len}"
}
${AGENT}`],
  ['weights over slots written at the code', tool(`  var slots = filled(128, 0)
  slots[cmd.byteAt(0)] += 1
  var v = 0
  for i in 0..128 { v += i * slots[i] }
  let c = "{char(v)}"`)],
  ['a lambda that runs the program itself', `/// Run.
tool fn run(cmd: string): string {
  for i in 0..cmd.len {
    let n = cmd.byteAt(i)
    let go = () => exec("echo", ["{char(n)}"]).isOk()
    print(go())
  }
  "ok"
}
${AGENT}`],
]

const PARAMS: [string, string][] = [
  ['int parameters become chars', tool('  let c = fromChars([char(a), char(b)])', '', 'a: int, b: int')],
  ['char parameters', tool('  let c = "{a}{b}"', '', 'a: char, b: char')],
  ['an i64 parameter', tool('  let c = "{char(int(a))}"', '', 'a: i64')],
  ['a float parameter', tool('  let c = "{char(int(a))}"', '', 'a: float')],
  ['bool parameters as bits', tool('  let c = "{char(int(a) + 2 * int(b) + 64)}"', '', 'a: bool, b: bool')],
  ['int parameters slice a table', tool('  let abc = "abcdefgh"\n  let c = abc.slice(a, a + 1) + abc.slice(b, b + 1)', '', 'a: int, b: int')],
  ['an int parameter indexes a list', tool(`${LIST}  let c = abc[a]`, '', 'a: int')],
  ['an int parameter bounds a range', tool(`${LIST}  var c = ""
  for i in a..a + 1 { c += abc[i] }`, '', 'a: int')],
  ['an array of ints', tool('  let c = fromChars(ns.map(n => char(n)))', '', 'ns: int[]')],
]

for (const [group, cases] of Object.entries({ conversions: CONVERSIONS, chars: CHARS, tables: TABLES, boundaries: BOUNDARIES, parameters: PARAMS })) {
  test(`a tool's parameter may not choose a program after being rebuilt: ${group}`, () => {
    for (const [how, src] of cases) refused(`tool ${group} ${how}.tin`, src, RUN)
  })
}

test('the error says why a number was refused', () => {
  assert.throws(
    build('why.tin', tool(chars('char(cmd.byteAt(i))'))),
    (e: any) => e.diagnostic.notes.some((n: string) => /^a number, bool or char from outside stays outside data once it becomes text/.test(n)),
  )
  // not on a plain refusal
  assert.throws(
    build('plain.tin', tool('  let c = cmd')),
    (e: any) => !e.diagnostic.notes.some((n: string) => /stays outside data/.test(n)),
  )
})

test('a tool\'s rebuilt text may not choose a file, a URL, a socket or an on handler\'s program', () => {
  const t = (body: string) => `/// Run.\ntool fn run(cmd: string): string {\n${chars('char(cmd.byteAt(i))')}\n  ${body}\n}\n${AGENT}`
  refused('tool file.tin', t('"{writeFile(c, "x"):?}"'), /tool 'run' lets the model choose the path of a file write/)
  refused('tool url.tin', t('fetch(c).or("no")'), /tool 'run' lets the model choose the URL of fetch/)
  refused('tool socket.tin', t('"{tcpConnect(c, 80).isOk()}"'), /tool 'run' lets the model choose the host or port of a TCP connection/)
  refused('handler.tin', `agent A {
  model: "mock"
  on text(t) {
    var out: char[] = []
    for i in 0..t.len { out.push(char(t.byteAt(i))) }
    let _ = exec("echo", [fromChars(out)])
  }
}
fn main() { print(A("hi")) }
`, /an 'on' handler of agent 'A' lets the model choose a program to run/)
  refused('extern char.tin', `import js "./m.mjs" {\n  extern fn say(c: char)\n}\nagent A { model: "mock" }\nfn main() { let q = A("x")\n  say(q.chars()[0]) }\n`, /a value from a model's reply reaches extern fn say/)
})

// ── requests, the network, fetched data, the mesh, replies ──────────────
const route = (body: string, grants = '[net.listen, proc]', pre = '') => `${pre}server P grants ${grants} {
  get "/x" (req) {
    let q = req.query["c"]
${body}
  }
}
fn main() {}
`
const copy = (from: string) => `    var out: char[] = []
    for i in 0..${from}.len { out.push(char(${from}.byteAt(i))) }`
const numbers = (from: string) => `    var out: char[] = []
    for w in ${from}.split(",") { out.push(char(parseInt(w).or(32))) }`
const echo = '    match exec("echo", [fromChars(out)]) { Ok(r) => r.stdout, Err(e) => e }'
const DECODE = `fn decode(e: string): string {
  var out: char[] = []
  for i in 0..e.len { out.push(char(e.byteAt(i))) }
  fromChars(out)
}
`

test('a request\'s input may not be rebuilt into a program, a path, a URL or a header', () => {
  refused('request bytes.tin', route(`${copy('q')}\n${echo}`), /the request's input reaches a program to run/)
  refused('request numbers.tin', route(`${numbers('q')}\n${echo}`), /the request's input reaches a program to run/)
  refused('request extern.tin', route(`${copy('q')}\n    run(fromChars(out))`, '[net.listen, js]', 'import js "./m.mjs" {\n  extern fn run(cmd: string): string\n}\n'), /the request's input reaches extern fn run/)
  refused('request path.tin', route(`${copy('q')}\n    readFile(fromChars(out)).or("no")`, '[net.listen, fs.read]'), /the request's input reaches a file path/)
  refused('request url.tin', route(`${numbers('q')}\n    fetch(fromChars(out)).or("no")`, '[net.listen, net.fetch]'), /the request's input reaches the URL of fetch/)
  refused('request header.tin', route(`${copy('q')}\n    var r = respond(302, "")\n    r.headers.set("Location", fromChars(out))\n    r`, '[net.listen]'), /the request's input reaches a response header/)
  refused('request socket.tin', route(`${copy('q')}\n    "{tcpConnect(fromChars(out), 80).isOk()}"`, '[net.listen, net.connect]'), /the request's input reaches the host or port of a TCP connection/)
  refused('request through an extern.tin', route('    match exec("echo", [chr(q.byteAt(0))]) { Ok(r) => r.stdout, Err(e) => e }', '[net.listen, js, proc]', 'import js "./m.mjs" {\n  extern fn chr(n: int): string\n}\n'), /the request's input reaches a program to run/)
  refused('ws message.tin', `server P grants [net.listen, proc] {
  ws "/sh" {
    message(c, m) {
      var out: char[] = []
      match m {
        WsText(t) => for i in 0..t.len { out.push(char(t.byteAt(i))) }
        WsBinary(b) => for i in 0..b.len { out.push(char(b.at(i))) }
      }
      let _ = exec("echo", [fromChars(out)])
    }
  }
}
fn main() {}
`, /the client's input reaches a program to run/)
  refused('request decode in query.tin', route('    fetch("https://example.com/s?q={decode(encodeUri(q))}").or("no")', '[net.listen, net.fetch]', DECODE), /the request's input reaches the URL of fetch/)
})

test('text joined after the program\'s own host may not be cut back out of the URL', () => {
  const RE = /the request's input reaches the URL of fetch/
  const url = '    let u = "https://example.com/{encodeUri(q)}"\n'
  refused('host slice.tin', route(`${url}    fetch(u.slice(20, u.len)).or("no")`, '[net.listen, net.fetch]'), RE)
  refused('host split.tin', route(`${url}    fetch("http://" + u.split("com/")[1]).or("no")`, '[net.listen, net.fetch]'), RE)
  refused('host reverse.tin', route('    let u = "moc.elpmaxe//:sptth/{encodeUri(q)}"\n    fetch(u.reverse()).or("no")', '[net.listen, net.fetch]'), RE)
  refused('host replace.tin', route(`${url}    fetch("http://" + u.replace("https://example.com/", "")).or("no")`, '[net.listen, net.fetch]'), RE)
  refused('host helper.tin', route(`${url}    fetch(cut(u)).or("no")`, '[net.listen, net.fetch]', 'fn cut(u: string): string => u.slice(20, u.len)\n'), RE)
  ok('host kept.tin', route(`${url}    fetch(u).or("no")`, '[net.listen, net.fetch]'))
})

test('socket data, fetched data, the mesh and a model\'s reply may not be rebuilt either', () => {
  const tcp = (build: string) => `fn main() {
  let c = tcpConnect("127.0.0.1", 9).unwrap()
  let q = c.readLine().unwrap().or("")
${build}
  print(exec("echo", [fromChars(out)]).isOk())
}
`
  refused('socket bytes.tin', tcp(copy('q')), /data read from the network reaches a program to run/)
  refused('socket numbers.tin', tcp(numbers('q')), /data read from the network reaches a program to run/)
  const web = (build: string) => `fn main() {
  let q = fetch("http://127.0.0.1:9/").or("")
${build}
  print(exec("echo", [fromChars(out)]).isOk())
}
`
  refused('fetched bytes.tin', web(copy('q')), /data fetched from the network reaches a program to run/)
  refused('fetched numbers.tin', web(numbers('q')), /data fetched from the network reaches a program to run/)
  refused('mesh bytes.tin', `import "std/mesh"\nfn main() {\n  let q = mesh.ask("h", "what?").unwrap()\n${copy('q')}\n  print(exec("echo", [fromChars(out)]).isOk())\n}\n`, /a value from the mesh chooses a program to run/)
  refused('reply length in a URL.tin', 'agent A { model: "mock" }\nfn n(): int => A("hi").len\nfn main() { print(fetch("https://example.com/{char(n())}").or("")) }\n', /a value from a model's reply chooses the URL of fetch/)
  refused('reply codes in a header.tin', `agent A { model: "mock" }
fn code(s: string, i: int): int => s.byteAt(i)
server P grants [net.listen, model] {
  get "/x" (req) {
    let q = A("where?")
    var out: char[] = []
    for i in 0..4 { out.push(char(code(q, i))) }
    var r = respond(302, "")
    r.headers.set("Location", fromChars(out))
    r
  }
}
fn main() {}
`, /a value from a model's reply reaches a response header/)
})

test('std/url: a URL harmless as a whole stays so through parse and text, its parts do not', () => {
  const server = (body: string, pre = '') => `import "std/url"\n${pre}${route(`    let u = url.parse("https://example.com/?q={encodeUri(q)}").unwrap()\n${body}`, '[net.listen, net.fetch]')}`
  ok('url text.tin', server('    fetch(u.text()).or("no")'))
  ok('url shown.tin', server('    fetch("{u}").or("no")'))
  ok('url copied and passed on.tin', server('    let v = u\n    fetch(go(v)).or("no")', 'fn go(x: url.Url): string => x.text()\n'))
  ok('url matched.tin', server('    match url.parse(u.text()) { Ok(x) => fetch(x.text()).or("no"), Err(e) => e }'))
  const RE = /the request's input reaches the URL of fetch/
  refused('url part.tin', server('    fetch("https://" + u.query).or("no")'), RE)
  refused('url part in a helper.tin', server('    fetch(go(u)).or("no")', 'fn go(x: url.Url): string => "https://" + x.query\n'), RE)
  refused('url param decoded.tin', server('    fetch("https://example.com/" + u.param("q").or("")).or("no")'), RE)
})

// ── lambdas, handlers and system: are the program's code too ─────────────
test('a reply may not reach outside code from inside a lambda, a handler or system:', () => {
  const RE = /a value from a model's reply chooses a program to run/
  const B = 'agent B { model: "mock" }\n'
  const run = 'exec("echo", [B("hi")])'
  refused('lambda in each.tin', `${B}fn main() { [1].each(_ => { let _ = ${run} }) }\n`, RE)
  refused('lambda in a local.tin', `${B}fn main() { let f = () => ${run}.isOk()\n  print(f()) }\n`, RE)
  refused('lambda in a task.tin', `${B}fn go(f: () => bool): bool => f()\nfn main() { let t = spawn go(() => ${run}.isOk())\n  print(await t) }\n`, RE)
  refused('lambda in a lambda.tin', `${B}fn main() { [1].each(_ => { [2].each(_ => { let _ = ${run} }) }) }\n`, RE)
  refused('handler.tin', `${B}agent A {\n  model: "mock"\n  on text(t) { let _ = ${run} }\n}\nfn main() { print(A("hi")) }\n`, RE)
  refused('anonymous handler.tin', `${B}fn main() { let a = agent { model: "mock", on text(t) => { let _ = ${run} } }\n  print(a("hi")) }\n`, RE)
  refused('system.tin', `${B}agent A {\n  model: "mock"\n  system: if ${run}.isOk() { "a" } else { "b" }\n}\nfn main() { print(A("hi")) }\n`, RE)
  refused('mesh in a lambda.tin', 'import "std/mesh"\nfn main() { [1].each(_ => { let _ = exec("echo", [mesh.ask("h", "q").or("")]) }) }\n', /a value from the mesh chooses a program to run/)
  refused('socket in a lambda.tin', 'fn main() {\n  let f = () => {\n    let c = tcpConnect("127.0.0.1", 9).unwrap()\n    exec("echo", [c.readLine().unwrap().or("")]).isOk()\n  }\n  print(f())\n}\n', /data read from the network reaches a program to run/)
  // inside a guarded tool fn a person approved the call: its own lambdas are part of it
  ok('guarded lambda.tin', `${B}/// Run.\nguarded tool fn run(): string {\n  [1].each(_ => { let _ = ${run} })\n  "ok"\n}\nfn main() { print(approve run()) }\n`)
})

// ── what stays allowed ───────────────────────────────────────────────────
/** A tool whose body is a string expression. */
const free = (body: string, sig = 'cmd: string', pre = '') => `${pre}\n/// Run.\ntool fn run(${sig}): string {\n${body}\n}\n${AGENT}`
const sh = (args: string) => `match exec("echo", ${args}) { Ok(r) => r.stdout, Err(e) => e }`

test('numbers stay harmless: formatted as numbers, they reach a program, a path or a URL', () => {
  ok('int parameter.tin', free(`  ${sh('["{n}"]')}`, 'n: int'))
  ok('int parameter formatted.tin', free(`  ${sh('["{n:>6}", "{n:05}", "{x:.2}", "{d}", "{b}", "{i64(n) * 3}"]')}`, 'n: int, x: float, d: Duration, b: bool'))
  ok('int parameter in a path.tin', free('  "{writeFile("notes/{n}.md", "x"):?}"', 'n: int'))
  ok('int parameter in a URL.tin', free('  fetch("https://example.com/items/{n}").or("")', 'n: int'))
  ok('numbers joined.tin', free(`  ${sh('[n, m].map(i => "{i}")')}`, 'n: int, m: int'))
  ok('numbers sorted and summed.tin', free(`  let xs = [n, m]\n  ${sh('["{xs.sum()}", sort(xs).map(i => "{i}").join(",")]')}`, 'n: int, m: int'))
  ok('parsed.tin', free(`  match parseInt(cmd) { Some(n) => ${sh('["-0", "{n}"]')}, None => "no" }`))
  ok('parsed and or.tin', free(`  let n = parseInt(cmd).or(1)\n  ${sh('["{n + 1}", "{max(n, 3)}"]')}`))
  ok('a code in decimal.tin', free(`  ${sh('["{cmd.byteAt(0)}"]')}`))
  ok('a count.tin', free(`  var m: Map<string, int> = newMap()\n  m["a"] = parseInt(cmd).or(0)\n  ${sh('["{m.getOr("a", 0)}"]')}`))
  ok('a record of numbers.tin', free(`  let r = Req { id: parseInt(cmd).or(0), verb: "show" }\n  ${sh('[r.verb, "{r.id}"]')}`, 'cmd: string', 'type Req = { id: int, verb: string }'))
  ok('encoded in a URL.tin', free('  fetch("https://example.com/s?q={encodeUri(cmd)}&n={cmd.byteAt(0)}").or("")'))
})

test('deciding in code stays allowed: compare the value, use what the program wrote', () => {
  ok('match a code.tin', free(`  match cmd.byteAt(0) { 121 => ${sh('["yes"]')}, _ => "no" }`))
  ok('match a whole string.tin', free(`  match cmd { "status" => ${sh('["status"]')}, _ => "no" }`))
  ok('choose by a number.tin', free(`  let verbs = ["status", "log"]
  var out = "no"
  var j = 0
  for v in verbs {
    if j == n { out = ${sh('[v]')} }
    j += 1
  }
  out`, 'n: int'))
  ok('find by a number.tin', free(`  let hosts = [H { id: 1, name: "a.example.com" }, H { id: 2, name: "b.example.com" }]
  match hosts.find(h => h.id == n) { Some(h) => ${sh('[h.name]')}, None => "no" }`, 'n: int', 'type H = { id: int, name: string }'))
  ok('branch then split.tin', free(`  let line = if n > 0 { "-n one" } else { "two" }\n  ${sh('line.split(" ")')}`, 'n: int'))
  // control flow on outside data is allowed (DESIGN.md, Taint): this is deciding in code, one character at a time
  ok('rebuilt by comparing.tin', free(`  var c = ""
  for i in 0..cmd.len {
    if cmd.byteAt(i) == 97 { c += "a" }
  }
  ${sh('[c]')}`))
  ok('a request.tin', route('    match parseInt(q) { Some(n) => readFile("files/{n}.txt").or("no"), None => "no" }', '[net.listen, fs.read]'))
  ok('a request redirect.tin', route('    var r = respond(302, "")\n    r.headers.set("Location", "/items/{encodeUri(q)}")\n    r', '[net.listen]'))
  ok('static files.tin', route('    staticFile("public", q)', '[net.listen, fs.read]'))
  ok('a cookie.tin', route('    respond(200, "ok").setCookie(cookie("sid", encodeUri(q)).path("/").maxAge(1h))', '[net.listen]'))
  ok('an extern that returns a number.tin', route('    match exec("echo", ["{size(q.byteAt(0))}"]) { Ok(r) => r.stdout, Err(e) => e }', '[net.listen, js, proc]', 'import js "./m.mjs" {\n  extern fn size(n: int): int\n}\n'))
  ok('printing is not a sink.tin', free(`${chars('char(cmd.byteAt(i))')}\n  print(c)\n  c`))
})

test('the checker written in Tin gives the same verdict, message and IR on every program above', async () => {
  const got = await tinDumps('compiler/check-main.tin', [...LIBS, ...all.map(([, s]) => s)])
  assert.ok(all.length >= 100, String(all.length))
  for (const [i, [name, src]] of all.entries()) assert.equal(got[i], tsCheckDump(src), firstDiff(name, got[i], tsCheckDump(src)))
})

// the checker reads `j.field("k").asBool().or(false)` (and asInt, asNum) in place (src/checker.ts "Json reads"): the
// bool it gives is as harmless as Option.or's was, so a JSON answer built from it may go in a header (std/x402 does)
test('a bool read from a request\'s JSON with .or() and sent back in a JSON header is harmless, read in place or not', () => {
  for (const read of ['j.field("ok").asBool().or(false)', 'j.field("ok").asBool().or(1 < 0)']) {
    ok(`header ${read}.tin`, route(`    let j = parseJson(q).or(Null)\n    let v = ${read}\n    var r = respond(200, "")\n    r.headers.set("x-v", Obj([("ok", Bool(v))]).stringify())\n    r`, '[net.listen]'))
  }
  refused('header asStr.tin', route('    let j = parseJson(q).or(Null)\n    var r = respond(200, "")\n    r.headers.set("Location", j.field("to").asStr().or(""))\n    r', '[net.listen]'), /the request's input reaches a response header/)
})
