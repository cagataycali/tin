// Shared by the SELFHOST tests: compile a compiler/*.tin entry point (with its imports) once.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { PRELUDE } from '../src/prelude.ts'
import { SERVE_PRELUDE } from '../src/serve-prelude.ts'
import { ROBOT_PRELUDE, ROBOT_WORLD_PRELUDE, ROBOT_KIN_ONLY_PRELUDE, POLICY_HOST_PRELUDE, POLICY_NONE_PRELUDE, ROBOT_MOUNT_PRELUDE, ROBOT_MOUNT_NONE_PRELUDE, ROBOT_MESHWORLD_PRELUDE, ROBOT_MESHWORLD_NONE_PRELUDE } from '../src/robot-prelude.ts'
import { corpus, mutate, rng } from '../scripts/fuzz.ts'
import { bundle } from '../src/modules.ts'
import { compile } from '../src/compiler.ts'
import { linkWasi, shimDataEnd } from '../src/wasi.ts'

/** The library files check-main / build-main read first: the standard library, then the serve prelude. */
export const LIBS = [PRELUDE, SERVE_PRELUDE, ROBOT_PRELUDE, ROBOT_WORLD_PRELUDE, ROBOT_KIN_ONLY_PRELUDE, POLICY_HOST_PRELUDE, POLICY_NONE_PRELUDE, ROBOT_MOUNT_PRELUDE, ROBOT_MOUNT_NONE_PRELUDE, ROBOT_MESHWORLD_PRELUDE, ROBOT_MESHWORLD_NONE_PRELUDE]

const cache = new Map<string, Uint8Array>()

/** The module for `tin run` (wasi=false) or the linked WASI module `tin build --target wasi` writes. */
export function compileFile(file: string, wasi = false): Uint8Array {
  const key = `${wasi}:${file}`
  let wasm = cache.get(key)
  if (!wasm) {
    const { src, segments } = bundle(file, readFileSync(file, 'utf8'))
    // a WASI build puts its data after the shim's, as the CLI does
    wasm = compile(src, file, { segments, dataStart: wasi ? shimDataEnd() : undefined }).wasm
    if (wasi) wasm = linkWasi(wasm)
    cache.set(key, wasm)
  }
  return wasm
}

export const root = join(import.meta.dirname, '..')
const quote = (s: string) => JSON.stringify(s)

/** Every .tin file in the repo outside node_modules and build output. */
export function tinFiles(dir = root): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    // Older bootstraps left copies of compiler/*.tin and smoke tests in the root build directory.
    if (dir === root && name === 'build') continue
    if (name === 'node_modules' || name === '.git' || name === 'dist' || name === 'target' || name.startsWith('.')) continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...tinFiles(p))
    // compiler/std.tin is the standard library again, as one generated raw string: <prelude> covers it;
    // compiler/shims.tin is megabytes of base64 (the prebuilt shims) in one raw string: nothing a corpus program adds
    else if (name.endsWith('.tin') && p !== join(root, 'compiler/std.tin') && p !== join(root, 'compiler/shims.tin') && p !== join(root, 'compiler/nojs-data.tin') && p !== join(root, 'compiler/native-src.tin')) out.push(p)
  }
  return out.sort()
}

/** Hand-written edge cases: every branch and every error of the lexer. */
export const EDGE_CASES = [
  // ws "/p" { ... } handler blocks: the good shape and every refusal, so tinc's parser says the same
  ...((sv: (b: string) => string) => [
    sv('ws "/room/:id" {\n  maxMessage: 65536\n  maxBuffered: 131_072\n  onSlow: close\n  idle: 30s\n  open(c): Member => Member { room: c.param("id") }\n  message(c, m, s: inout Member) { c.publish("r", m) }\n  close(c, code, reason, s: Member) {}\n}'),
    sv('ws "/e" { message(c, m) => c.send("x") }'),
    sv('ws "/e" { open(c) {}; message(c, m) {}; close(c, code, reason) {} }\nws "/v" = Bot'),
    sv('ws "/a" { open(c) {} }'),
    sv('ws "/a" { message(c: WsPeer, m) {} }'),
    sv('ws "/a" { message(c, m, s: inout Member) {} }'),
    sv('ws "/a" { open(c): Member => x\n message(c, m, s: Member) {} }'),
    sv('ws "/a" { open(c): Member => x\n message(c, m) {}\n close(c, code, reason, s: inout Member) {} }'),
    sv('ws "/a" { open(c): Member => x\n message(c, m, s: inout string[]) {} }'),
    sv('ws "/a" { open(c): Map<string, int> => x\n message(c, m, s: inout Map<string, int>) {} }'),
    sv('ws "/a" { message(c, m, s: inout int, t: int) {} }'),
    sv('ws "/a" { open(c, d) {} message(c, m) {} }'),
    sv('ws "/a" { message(c, m): int => 1 }'),
    sv('ws "/a" { message(c, m) {}\n message(c, m) {} }'),
    sv('ws "/a" { onSlow: wait\n message(c, m) {} }'),
    sv('ws "/a" { idle: 10ms\n message(c, m) {} }'),
    sv('ws "/a" { idle: 1.5us\n message(c, m) {} }'),
    sv('ws "/a" { idle: 5\n message(c, m) {} }'),
    sv('ws "/a" { maxMessage: "1"\n message(c, m) {} }'),
    sv('ws "/a" { maxMessage: 0\n message(c, m) {} }'),
    sv('ws "/a" { maxBuffered: 10\n maxBuffered: 20\n message(c, m) {} }'),
    sv('ws "/a" { drain(c) {}\n message(c, m) {} }'),
    sv('ws "/a" { message(c, m) }'),
    sv('ws "/a" { message c, m) {} }'),
    sv('ws "/a" { message(c, m, s) {} }'),
    sv('ws "/v/:id" = Bot'),
  ])((b) => `server S grants [net.listen] {\n${b}\n}\n`),

  // a lambda that first captures an outer array inside a loop indexing it: not hoisted (the capture is not in its scopes yet)
  'fn f(xs: string[], ys: string[]): string {\n  let tools = xs\n  let info = (a: int) => {\n    var tn: string[] = []\n    for t in ys {\n      tn.push(tools[t.len])\n    }\n    join(tn, ",")\n  }\n  info(0)\n}\nfn main() { print(f(["x", "y"], ["a"])) }\n',
  '', ' ', '\n', '//', '///', '/// ', '///\u00a0doc\u3000', '//// four', '/// a\n/// b\nfn', '/* x */', '/* a\nb */ x', '/* open', 'a /* x */ b',
  '0', '00', '007', '0x', '0xg', '0x_', '0xFF_ff', '0x7fff_ffff_ffff_ffff', '0x8000000000000000', '0x00000000000000001', '0xffzz',
  '1_000', '1__0', '1_', '1.5', '1.', '1..2', '1.5.6', '1e5', '1E5', '1e+5', '1e-5', '1e', '1ex', '2.5e3ms', '1e309', '9223372036854775807',
  '9223372036854775808', '9223372036854775809', '-2147483648', '2147483648', '99999999999999999999999',
  '250ms', '5us', '2min', '1.5s', '3h', '2mins', '2msx', '135Hz', '1.5kHz', '2MHz', '3Hzz', '5x', '5_s', '7kHzq',
  'a', '_', '_a1', 'fn let var type if else while for in match return break continue true false spawn await tool agent loop guarded',
  '"', '"abc', '"a\nb"', '""', '"\\n\\t\\r\\0\\\\\\"\\{\\}"', '"\\q"', '"\\', '"\\é"', '"\\u{e9}"', '"\\u{1F600}"', '"\\u{110000}"', '"\\u{d800}"',
  '"\\u{}"', '"\\u{1234567}"', '"\\u12"', '"\\u{zz}"', '"\\u', '"é😀"', '"{x}"', '"{}"', '"{ }"', '"a{x}b{y}c"', '"{x:.2}"', '"{x:>8}"', '"{f(a, b):x}"',
  '"{m["k"]}"', '"{"{x}"}"', '"{x', '"{x}', '"{\\"a\\": 1}"', '"{"a": 1}"', '"{(a:b)}"', '"{\'a\'}"', '"{\':\'}"', '"{a:b:c}"', '"{@}"', '"{"open}"',
  "'a'", "'é'", "'😀'", "'\\n'", "'\\''", "'\\\"'", "'\\u{e9}'", "'\\u{zz}'", "'\\q'", "''", "'ab'", "'ab", "'", "'\n'", "'\\", "'a", "'abc'\n",
  '|> => == != <= >= && || .. += -= *= /= + - * / % < > = ! & ^ ( ) { } [ ] , : ; . | ?', '...', '|||', '=>=', '@', '#', '$', '`', '~', '\\',
  '\u201chello\u201d', '\u201chello', '\u201chello\nworld\u201d', '\u2018a\u2019', 'é', 'naïve', '😀', '日本', '\u00a0', '\u200b', '\u0000', '\t\r\n x',
  'fn main() {\n  print("hi {name}")\n}\n', 'let x = 1\r\nlet y = 2\r\n',
  // or-patterns
  'fn f(l: L): int => match l { Red | Amber => 1, Green => 2 }', 'fn f(s: S): float => match s { C { r } | Q { r } => r, D => 0.0 }',
  'fn f() { match x { 1 | 2 if y => a, _ => b } }', 'fn f() { match x { A(x) | B(y) => 1 } }', 'fn f() { match x { A(x) | B => 1 } }',
  'fn f() { match x { A | => 1 } }',
  // raw strings
  'r"a\\b{c}"', 'r#"say "hi" {x}"#', 'r"one\ntwo" x', 'r""', 'r#""#', 'r"open', 'r#"open"', 'r#"a"b"#', 'r #"x"#', 'xr"y"', 'r\n"y"', '"{r"a"}"', 'r"é😀"',
  // an assignment in a match arm
  'fn f() { match x { Some(v) => y += v\n None => y = 0 } }', 'fn f() { match x { A => y = , B => 1 } }', 'fn f() { match x { A => y.z[0] *= 2 } }',
  // keywords as field names
  'type R = { type: string, agent: int }\nfn f(r: R) { print(r.type)\nlet q = R { type: "a", agent: 1 }\nmatch q { R { type: t, agent } => 1 } }', 'fn f() { let r = R { type } }', 'fn f() { match r { R { for } => 1 } }', 'fn f() { x.match.in }', 'fn f() { match x { (a, B(b)) | (b, C(a)) => 1 } }', 'fn f() { match x { A | B } }',
  // declarations spelled as other languages do (D33)
  'struct P { x: int }', 'class P { x: int }', 'record P {', 'struct P<T> { x: T }', 'struct p', 'struct', 'enum Color { Red, Green }', 'enum',
  'const N = 3', 'const', 'func main() {}', 'function f', 'def f():', 'fun f() = 1', 'func', 'interface S {}', 'protocol S {}', 'impl P {}', 'impl',
  'pub fn f() {}', 'export type P = { x: int }', 'pub trait S {}', 'pub', 'pub x', 'type P { x: int }', 'type P<T> { x: T }', 'type P',
  'fn f() { const n = 1 }', 'fn f() { const n: int = 1 }', 'fn f() { const n }', 'fn f() { const = 1 }',
  // `??`, `?:` and `c ? a : b` (D34); `o?? + 1` and `o??[0]` stay two tries
  'fn f() { o ?? 3 }', 'fn f() { g(o ?? [], 1) }', 'fn f() { o ?? a + 1 }', 'fn f() { o ?? }', 'fn f() { o ?? !x }', 'fn f() { o ?? [1] }', 'fn f() { o ?: 3 }', 'fn f() { o?:3 }',
  'fn f() { o?? + 1 }', 'fn f() { o??[0] }', 'fn f() { o??\n 1 }', 'fn f() { c ? 1 : 2 }', 'fn f() { c ? "a" : "b" }', 'fn f() { if o? { 1 } }', 'fn f() { c ?\n x }', 'fn f() { m.get(k) ?? 0 }', 'fn f(g: fn(int) -> int) {}', 'fn f(g: fn() -> string) {}', 'fn f(g: fn(int)) {}', 'fn f(g: fn(x: int, y: string): bool) {}', 'fn f(g: fn(int) -> ) {}', 'fn f(g: (int) -> int) {}', 'fn f(g: (int, int) -> int) {}', 'fn f(g: fn(int) => int) {}', 'let s = "{" + base + "}"', 'let s = "{"+x}"', 'let s = "{"a +"}"', 'let s = "{"a"}"', 'let s = "{" + "}"', 'type P = { xs: [int] }', 'fn f(x: [string]) {}', 'fn f(x: [(int) => int]) {}', 'fn f(x: [int) {}', 'fn f(x: [[int]]) {}', 'fn f(x: [] ) {}', 'fn f() { [0; n] }', 'fn f() { [[1, 2]; 2 + 1] }', 'fn f() { [x; ] }', 'fn f() { [x;] }', 'fn f() { [; 3] }', 'fn f() { [1, 2; 3] }', 'fn f() { [x; n }', 'fn f() { [1,] }', 'fn f() { o ?? (a) }', 'fn f() { o ?? -1 }', 'fn f() { o??(1) }', 'fn f() { o?? -1 }',
]

/** UTF-16 index -> UTF-8 byte offset, for every index 0..src.length. */
export function byteOffsets(src: string): number[] {
  const out = new Array<number>(src.length + 1)
  let b = 0
  for (let i = 0; i < src.length; i++) {
    out[i] = b
    const c = src.charCodeAt(i)
    if (c < 0x80) b += 1
    else if (c < 0x800) b += 2
    else if (c >= 0xd800 && c <= 0xdbff) {
      out[i + 1] = b // the low half of a pair maps to the same character
      b += 4
      i++
    } else b += 3
  }
  out[src.length] = b
  return out
}

/** compiler/lex-main.tin's input: `file <i>`, each line between two `|`, then `.`. */
export function lexFeed(srcs: string[]): string[] {
  const feed: string[] = []
  srcs.forEach((s, i) => {
    feed.push(`file ${i}`)
    for (const l of s.split('\n')) feed.push('|' + l + '|')
    feed.push('.')
  })
  return feed
}

export function splitDumps(out: string): string[] {
  const dumps: string[] = []
  for (const chunk of out.split(/^@@ /m).slice(1)) {
    const nl = chunk.indexOf('\n')
    dumps[Number(chunk.slice(0, nl))] = chunk.slice(nl + 1).replace(/\n$/, '')
  }
  return dumps
}

const hasLoneSurrogate = (s: string) => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s)

/** The fixed fuzz slice: mutations of the examples (lone surrogates cannot be in a UTF-8 file). */
export function fuzzSlice(count: number, seed: number): string[] {
  const base = corpus()
  const rand = rng(seed)
  const out: string[] = []
  while (out.length < count) {
    const m = mutate(base[Math.floor(rand() * base.length)], rand)
    if (!hasLoneSurrogate(m)) out.push(m)
  }
  return out
}

const IMPORT_LINE = /^import "[^"\n]*"( as \w+)?$/gm

/** The Tin programs embedded in tests/*.test.ts (scripts/selfhost-collect.mjs writes the file). */
export function embeddedPrograms(): string[] {
  const p = join(root, 'tests/fixtures/selfhost-embedded.jsonl')
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

export function namedCorpus(opts: { embedded?: boolean } = {}): [string, string][] {
  const files = tinFiles()
  return [
    ...files.map((f) => [relative(root, f), readFileSync(f, 'utf8')] as [string, string]),
    // `import "./x.tin"` stops a one-file parse at once; blanked out (same length, so positions
    // stay), the rest of the file is checked too
    ...files.map((f) => [relative(root, f), readFileSync(f, 'utf8')] as [string, string])
      .filter(([, s]) => s.match(IMPORT_LINE) !== null)
      .map(([n, s]) => [`${n} (imports blanked)`, s.replace(IMPORT_LINE, (m) => ' '.repeat(m.length))] as [string, string]),
    ['<prelude>', PRELUDE],
    ...EDGE_CASES.map((s, i) => [`<edge ${i}: ${quote(s).slice(0, 40)}>`, s] as [string, string]),
    ...fuzzSlice(600, 7).map((s, i) => [`<fuzz 7/${i}>`, s] as [string, string]),
    ...(opts.embedded === false ? [] : embeddedPrograms().map((s, i) => [`<embedded ${i}: ${quote(s.slice(0, 50))}>`, s] as [string, string])),
  ]
}

export const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)


/** UTF-16 position -> UTF-8 byte position in src; spans may end past the source (count those as one byte each). */
export function byteAt(src: string): (n: number) => number {
  const offs = byteOffsets(src)
  return (n: number) => (n > src.length ? offs[src.length] + n - src.length : offs[n])
}

/** Run a compiler/*-main.tin driver on many sources in one instance; one dump per source. */
export async function tinDumps(entry: string, srcs: string[], args: string[] = []): Promise<string[]> {
  const { instantiate } = await import('../src/runtime.ts')
  const feed = lexFeed(srcs)
  let k = 0
  let out = ''
  const inst = await instantiate(compileFile(join(root, entry)), { args, env: compilerEnv, write: (t) => (out += t), input: async () => feed[k++] ?? '' })
  await inst.run()
  return splitDumps(out)
}

/** The one variable that changes what the Tin compiler emits reaches it as it reaches src/checker.ts (TIN_SHARE). */
export const compilerEnv = (name: string): string | undefined => (name === 'TIN_SHARE' || name === 'TIN_SHARE_START' ? process.env[name] : undefined)

/** First differing line of two dumps, for a readable failure. */
export function firstDiff(name: string, got: string | undefined, want: string): string {
  const a = (got ?? '<missing>').split('\n')
  const b = want.split('\n')
  let d = 0
  while (d < a.length && a[d] === b[d]) d++
  return `${name}: differs at line ${d + 1}\n  tin: ${a[d]?.slice(0, 2000)}\n  ts:  ${b[d]?.slice(0, 2000)}`
}
