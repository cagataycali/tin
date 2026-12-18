// Found by using Tin like a newcomer. One
// test per finding: a minimal repro, then the fixed behaviour.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, CompileError } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { lines, main } from './helpers.ts'

function diag(src: string) {
  try {
    compile(src, 'x.tin')
  } catch (e) {
    if (!(e instanceof CompileError)) throw e
    return e.diagnostic
  }
  assert.fail('expected a compile error')
}

test('D1: string order and == agree with byte order for every length and differing position (word-at-a-time compare)', async () => {
  // __str_cmp and __str_eq skip equal 4-byte words; check every length 0..11 against each
  // position of a difference, and bytes above 127 (UTF-8), which must still order as unsigned
  const src = main(`
  let base = "abcdefghijk"
  var bad = 0
  var checked = 0
  for n in 0..base.len + 1 {
    let a = base.slice(0, n)
    for m in 0..base.len + 1 {
      let b = base.slice(0, m)
      checked += 1
      if (a < b) != (n < m) || (a == b) != (n == m) || (a > b) != (n > m) { bad += 1 }
    }
    for i in 0..n {
      let lo = a.slice(0, i) + "!" + a.slice(i + 1, n)
      let hi = a.slice(0, i) + "ÿ" + a.slice(i + 1, n)
      checked += 1
      if !(lo < a) || !(a < hi) || lo == a || hi == a || a.compare(lo) != 1 || lo.compare(a) != -1 { bad += 1 }
    }
  }
  print("{checked} checked, {bad} wrong")
  print(sort(["b", "ab", "abcd", "abce", "abcdefgh", "abcdefgg", "", "é", "z"]))`)
  assert.deepEqual(await lines(src), ['210 checked, 0 wrong', '["", "ab", "abcd", "abcdefgg", "abcdefgh", "abce", "b", "z", "é"]'])
})

test('D2: a record literal without its type name says how to write one', () => {
  const d = diag('type P = { name: string, age: int }\nfn main() {\n  var ps: P[] = []\n  ps.push({ name: "a", age: 1 })\n}\n')
  assert.equal(d.message, 'a record value starts with its type name: `Point { x: 1, y: 2 }`')
})

test('D3: x.toFloat() / x.toInt() on a number point at float(x) / int(x), and the fix runs', async () => {
  const src = 'fn main() {\n  let n = 3\n  print(n.toFloat() / 2.0)\n}\n'
  const d = diag(src)
  assert.equal(d.message, "no method 'toFloat' for int")
  assert.ok(d.fix)
  const fixed = src.slice(0, d.fix.start) + d.fix.text + src.slice(d.fix.end)
  assert.match(fixed, /print\(float\(n\) \/ 2\.0\)/)
  assert.deepEqual(await lines(fixed), ['1.5'])
  assert.match(diag('fn main() {\n  let x = 2.5\n  print(x.toInt())\n}\n').fix!.text, /^int\(x\)$/)
})

test('D8: x = x + s and x += s on a string var append in place: same text as before, any mix of pieces', async () => {
  // was a full copy of x per append (100k appends: 2.2 s); now amortised O(len s)
  const src = main(`
  var acc = ""
  for i in 0..2000 { acc = acc + "x{i}" }
  print("{acc.len} {acc.slice(0, 12)} {acc.slice(acc.len - 6, acc.len)}")
  var s = "lit"
  s += "-a"
  s = s + "-" + str(1) + "-{s.len}"
  let name = "bob"
  s = s + name + name
  s += ""
  print(s)
  var t = "ab"
  t = t + t
  t += t
  print(t)
  var keep = "start"
  let before = keep
  keep += "-more"
  print("{before} {keep}")
  var r = ""
  for i in 0..5 {
    if i == 3 { r = "" }
    r = r + "{i}"
  }
  print(r)
  var big = "y".repeat(5000)
  for i in 0..3 { big += "z" }
  print("{big.len} {big.slice(4998, 5003)}")
  let f = (x: string) => {
    var o = x
    o = o + "!"
    o
  }
  print(f("hi"))
  var parts: string[] = []
  var line = ""
  for w in ["a", "b", "c"] {
    line += w
    parts.push(line)
  }
  print(parts)`)
  assert.deepEqual(await lines(src), [
    '8890 x0x1x2x3x4x5 8x1999',
    'lit-a-1-5bobbob',
    'abababab',
    'start start-more',
    '34',
    '5003 yyzzz',
    'hi!',
    '["a", "ab", "abc"]',
  ])
  // the same program with poisoned frees: tests/poison.test.ts 'string appends in place'
})

test('D9: indexOf / contains / split / replace agree with JavaScript on random haystacks and needles (word-at-a-time search)', async () => {
  // __find probes 8 bytes at a time and skips long runs 32 bytes at a time. Check it against JS on
  // repetitive text (overlaps like "aa" in "aaaa"), needles at every alignment, at the very end, and UTF-8
  let seed = 12345
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n)
  const alpha = ['a', 'b', 'a', 'c', 'é', ',', 'a']
  const word = (n: number) => Array.from({ length: n }, () => alpha[rnd(alpha.length)]).join('')
  const cases: [string, string][] = [['', 'a'], ['a', 'a'], ['aaaa', 'aa'], ['abcabcabcd', 'abcd'], ['xxxxxxxxy', 'y'], ['é', 'é'], ['aéb', 'éb']]
  // p ^ q is 1. A match on p can falsely mark a following q through the subtraction's borrow.
  for (let i = 0; i < 96; i++) {
    const prefix = 'x'.repeat(i)
    cases.push([prefix + 'pqp!pq!p!pq!', 'pq!'], [prefix + 'pq💡é💡pq💡é💡', '💡é💡'])
    cases.push([prefix + 'pq' + 'x'.repeat(32) + 'pq', 'pq'], [prefix + 'pq' + 'x'.repeat(32), 'pp'])
  }
  for (let i = 0; i < 150; i++) cases.push([word(rnd(110)), word(1 + rnd(9))])
  const q = (s: string) => JSON.stringify(s)
  const body = cases.map(([h, n]) => `  check(${q(h)}, ${q(n)})`).join('\n')
  const decls = 'fn check(h: string, n: string) {\n  print("{h.indexOf(n)}|{h.contains(n)}|{h.split(n).join("/")}|{h.replace(n, "<>")}")\n}\n'
  const got = await lines(main(body, decls))
  const bytes = (s: string, i: number) => (i < 0 ? -1 : Buffer.byteLength(s.slice(0, i)))
  const want = cases.map(([h, n]) => `${bytes(h, h.indexOf(n))}|${h.includes(n)}|${h.split(n).join('/')}|${h.split(n).join('<>')}`)
  assert.deepEqual(got, want)
})

test('D10: parseJson/stringify build each value once: same values as JSON.parse/stringify, the same errors, no leak when parsing in a loop', async () => {
  let seed = 7
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n)
  const strs = ['', 'a', 'éé', 'q"uo\\te', 'line\nbreak\t\u0001', '\ud83d\ude00', '/slash']
  const val = (d: number): unknown => {
    const k = rnd(d > 3 ? 4 : 7)
    if (k === 0) return null
    if (k === 1) return rnd(2) === 0
    if (k === 2) return [0, -1, 1.5, 1e21, -0.25, 123456789, 3e-7][rnd(7)]
    if (k === 3) return strs[rnd(strs.length)]
    if (k < 6) return Array.from({ length: rnd(4) }, () => val(d + 1))
    const o: Record<string, unknown> = {}
    for (let i = rnd(4); i > 0; i--) o[['a', 'b', 'c', 'é'][rnd(4)]] = val(d + 1)
    return o
  }
  const valid = Array.from({ length: 120 }, () => JSON.stringify(val(0), null, rnd(2) ? 0 : 1))
  valid.push('{"a":1,"a":2,"b":[1,{"a":3,"a":[4]}]}', '"\\u00e9\\n\\/"', ' [ 1 , 2 ] ', '-0', '1E+2')
  const bad: [string, string][] = [
    ['', 'the text ends where a value should be'], ['[1 2]', "expected ',' or ']' at byte 3, found '2'"],
    ['{"a"', "the text ends where ':' should be"], ['{"a":1,}', "expected a key in quotes at byte 7, found '}'"],
    ['[1]x', "unexpected 'x' after the value at byte 3"], ['01', 'a number cannot start with 0 at byte 0'],
    ['1e', 'the text ends where a digit in the exponent should be'], ['"abc', 'the string that starts at byte 0 never ends'],
    ['[1,{"a":[1,2,{"b":"x\\q"}]}]', "unknown escape '\\q' at byte 20"], ['"\\u12"', 'bad \\u escape at byte 1'],
    ['{"k":[1,2,3],"k2":{"z":"\u0002"}}', 'a control character (byte 2) inside a string at byte 24; write it as an escape'],
    ['tru', "expected a value at byte 0, found 't'"],
  ]
  const all = [...valid, ...bad.map((b) => b[0])]
  const body = all.map((t) => `  match parseJson(r#"${t}"#) { Ok(j) => print("ok " + j.stringify()), Err(e) => print("err " + e) }`).join('\n')
  const got = await lines(main(body))
  assert.deepEqual(got, [...valid.map((t) => 'ok ' + JSON.stringify(JSON.parse(t))), ...bad.map((b) => 'err JSON: ' + b[1])])
  // 1500 parses of a 50 KB array (with errors in between) fit in a 2 MiB heap: nothing is left behind (not under
  // TIN_POISON=1, where freed blocks are never reused)
  if (process.env.TIN_POISON) return
  const loop = main(`
  let text = "[" + join(range(0, 1000).map(i => "\\{\\"id\\":{i},\\"n\\":\\"x{i}\\",\\"t\\":[1,2,\\{\\"q\\":null}]}"), ",") + "]"
  var total = 0
  for k in 0..1500 {
    match parseJson(text) { Ok(j) => total += j.stringify().len / 1000, Err(e) => print(e) }
    match parseJson(text + "x") { Ok(_) => total += 1, Err(e) => total += e.len }
  }
  print(total)`)
  const { wasm } = compile(loop, 'loop.tin', { heapLimit: 2 << 20 })
  let out = ''
  await (await instantiate(wasm, { write: (t) => (out += t) })).run()
  assert.match(out, /^\d+\n$/)
})

test('D12: readLine() tells a blank line (Some("")) from the end of input (None), under tin run, a tape, and WASI', async () => {
  // repro: `if input("") == "" { break }` stopped a line counter at the first blank line; input() still gives ""
  const { execFileSync, spawnSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs')
  const { tmpdir, homedir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'tin-readline-'))
  const file = join(dir, 'wc.tin')
  writeFileSync(file, main(`
  var n = 0
  var blank = 0
  while true {
    match readLine() {
      Some(l) => {
        n += 1
        if l == "" { blank += 1 }
      }
      None => break
    }
  }
  print("{n} lines, {blank} blank, then input() gives '{input("")}'")`))
  const tin = join(import.meta.dirname, '..', 'bin', 'tin')
  const run = (stdin: string, ...extra: string[]) => execFileSync(tin, ['run', file, ...extra], { input: stdin, encoding: 'utf8' })
  assert.equal(run('a\n\n\nb\n'), "4 lines, 2 blank, then input() gives ''\n")
  assert.equal(run('a\n\nlast without newline'), "3 lines, 1 blank, then input() gives ''\n")
  assert.equal(run(''), "0 lines, 0 blank, then input() gives ''\n")
  // the end of input is on the tape: replay gives the same answer with nothing on stdin
  const tape = join(dir, 'wc.tape.json')
  run('x\n\n', '--record', tape)
  assert.deepEqual(JSON.parse(readFileSync(tape, 'utf8')).input, ['x', '', null, null])
  assert.equal(run('', '--replay', tape), "x\n\n2 lines, 1 blank, then input() gives ''\n")
  const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
  if (wasmtime) {
    for (const flags of [[], ['--preview1']]) {
      const out = join(dir, `wc${flags.length}.wasm`)
      execFileSync(tin, ['build', file, '--target', 'wasi', ...flags, '-o', out])
      assert.equal(execFileSync(wasmtime, ['run', out], { input: 'a\n\n\nb\n', encoding: 'utf8' }), "4 lines, 2 blank, then input() gives ''\n")
    }
  }
})

test('D13: for (a, b) in pairs names the parts of each tuple (also with an index, and 3-tuples)', async () => {
  // repro: `for (dx, dy) in [(1, 0), (0, 1)]` failed with "Tin's for has no parentheses", though `let (a, b) = p` exists
  const src = main(`
  var m: Map<string, int> = newMap()
  m["a"] = 1
  m["b"] = 2
  for (k, v) in m.entries() { print("{k}={v}") }
  var sum = 0
  for (dx, dy) in [(1, 0), (0 - 1, 2)] { sum += dx * 10 + dy }
  print(sum)
  for i, (name, n) in [("x", 1), ("y", 2)] { print("{i}: {name} {n}") }
  for (a, b, c) in [(1, "two", 3.0)] { print("{a} {b} {c}") }`)
  assert.deepEqual(await lines(src), ['a=1', 'b=2', '2', '0: x 1', '1: y 2', '1 two 3.0'])
  assert.equal(diag(main('  for (a, b) in [1, 2] { print(a) }')).message, 'only a tuple can be destructured, found int')
  // the C-style loop keeps its own message and fix
  assert.match(diag(main('  for (let i = 0; i < 3; i++) { print(i) }')).fix!.text, /^i in 0\.\.3$/)
})

test('D14: overflow and index panics say where (line:col; file:line:col for an imported file under tin run)', async () => {
  // repro: "panic: integer overflow / in main" with no line, in a main with many multiplications
  const { spawnSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'tin-where-'))
  const tin = join(import.meta.dirname, '..', 'bin', 'tin')
  writeFileSync(join(dir, 'lib.tin'), 'fn pick(xs: int[], i: int): int {\n  xs[i]\n}\n')
  writeFileSync(join(dir, 'app.tin'), 'import "./lib.tin"\n\nfn main() {\n  let s = "héllo"; let big = 2000000000\n  print(pick([1, 2], 0))\n  print(s.len + big + big)\n}\n')
  writeFileSync(join(dir, 'oob.tin'), 'import "./lib.tin"\n\nfn main() {\n  print(pick([1, 2], 5))\n}\n')
  const err = (f: string) => spawnSync(tin, ['run', f], { cwd: dir, encoding: 'utf8' }).stderr
  assert.match(err('app.tin'), /^\npanic: integer overflow at app\.tin:6:9\n  in main\n$/)
  assert.match(err('oob.tin'), /^\npanic: index 5 is out of bounds for an array of length 2 at lib\.tin:2:3\n  in pick\n  in main\n$/)
  // the standard library's own checks name the function instead (in sum<int>)
  writeFileSync(join(dir, 'std.tin'), 'fn main() {\n  let big = 2000000000\n  print([big, big] |> sum)\n}\n')
  assert.match(err('std.tin'), /^\npanic: integer overflow\n  in sum<int>\n  in main\n$/)
})

test('D15: a string shown inside a value is escaped: quotes, backslashes and control characters', async () => {
  // repro: a typed reply printed as Plan { reason: "make a plan for "kettle"" } — the quotes inside were not escaped
  const src = main(`
  print(["a\\"b", "c\\\\d", "line\\nbreak", "tab\\t", "\\u{1b}[0m", "\\{x}", "plain"])
  print(P { s: "q\\"x" })
  print(Some(("x\\"", 1)))
  let s = "a\\"b"
  print("{s:?} {s}")`, 'type P = { s: string }')
  assert.deepEqual(await lines(src), [
    '["a\\"b", "c\\\\d", "line\\nbreak", "tab\\t", "\\u{1b}[0m", "{x}", "plain"]',
    'P { s: "q\\"x" }',
    'Some(("x\\"", 1))',
    '"a\\"b" a"b',
  ])
})

test('D16 + D17: a name from an imported module gets a fix that qualifies it, and tin fix works on a file with imports', async () => {
  // repro: `import "mathlib"` then gcd(48, 18): "it is in a module: mathlib.gcd" but no fix, and tin fix said
  // "importing Tin files needs the tin command line"
  const { spawnSync } = await import('node:child_process')
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'tin-modfix-'))
  const tin = join(import.meta.dirname, '..', 'bin', 'tin')
  mkdirSync(join(dir, 'm'))
  writeFileSync(join(dir, 'm', 'lib.tin'), 'fn gcd(a: int, b: int): int => if b == 0 { a } else { gcd(b, a % b) }\n')
  writeFileSync(join(dir, 'one.tin'), 'import "./m/lib.tin" as mathlib\n\nfn main() {\n  print(gcd(48, 18))\n}\n')
  writeFileSync(join(dir, 'main.tin'), 'import "./m/lib.tin" as mathlib\n\nfn main() {\n  pirnt(gcd(48, 18))\n}\n')
  const check = spawnSync(tin, ['check', 'one.tin', '--json'], { cwd: dir, encoding: 'utf8' })
  const d = JSON.parse(check.stdout).diagnostics.find((x: any) => /gcd/.test(x.message))
  assert.equal(d.fix.text, 'mathlib.gcd')
  const fix = spawnSync(tin, ['fix', 'main.tin'], { cwd: dir, encoding: 'utf8' })
  assert.equal(fix.status, 0, fix.stderr)
  assert.equal(readFileSync(join(dir, 'main.tin'), 'utf8'), 'import "./m/lib.tin" as mathlib\n\nfn main() {\n  print(mathlib.gcd(48, 18))\n}\n')
  assert.equal(spawnSync(tin, ['run', 'main.tin'], { cwd: dir, encoding: 'utf8' }).stdout, '6\n')
})

test('D18: a lambda where a generic fn takes a value says what that fn does take (within: spawn f() |> within(1s))', () => {
  // repro: within(20ms, () => slow(9)) said only "within does not take a function here"
  const d = diag('fn slow(n: int): int => n\nfn main() {\n  print(within(20ms, () => slow(9)))\n}\n')
  assert.equal(d.message, 'within does not take a function here')
  assert.match(d.notes.join('\n'), /spawn work\(\) \|> within\(1s\)/)
})

test('D20: exec output that is not UTF-8 becomes U+FFFD (Bytes.textLossy, the same text as TextDecoder)', async () => {
  // repro: exec("head", ["-c", "16", "/bin/ls"]) gave a string that was not UTF-8, so s.slice(0, 3) panicked
  // "byte 3 is inside a character"
  let seed = 99
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n)
  const pool = [0x41, 0x7f, 0x80, 0xbf, 0xc0, 0xc2, 0xdf, 0xe0, 0xa0, 0xed, 0x9f, 0xef, 0xf0, 0x90, 0xf4, 0x8f, 0xf5, 0xff, 0xe2, 0x82, 0xac]
  const cases = [[], [0x61], [0xe2, 0x82, 0xac], [0xe2, 0x82], [0xf0, 0x9f, 0x98], [0xed, 0xa0, 0x80], [0xc0, 0xaf]]
  for (let i = 0; i < 200; i++) cases.push(Array.from({ length: rnd(9) }, () => pool[rnd(pool.length)]))
  const body = cases.map((c) => `  print(bytesOf([${c.join(', ')}]).textLossy().bytes().hex())`).join('\n')
  const got = await lines(main(body))
  const want = cases.map((c) => Buffer.from(new TextDecoder().decode(new Uint8Array(c))).toString('hex'))
  assert.deepEqual(got, want)
  // and exec: any bytes a program writes come back as valid text
  const ex = await lines(main(`
  match exec("printf", ["a\\\\377b\\\\342\\\\202"]) {
    Ok(r) => print("{r.stdout.chars().len} {r.stdout.slice(0, 1)} {r.stdout.bytes().hex()}"),
    Err(e) => print(e),
  }`), { fs: (await import('../src/fs-node.ts')).nodeFs } as any).catch((e: Error) => [String(e.message)])
  assert.deepEqual(ex, ['4 a 61efbfbd62efbfbd'])
})

test('D22: lines, words, trimStart/trimEnd, lastIndexOf, zip, flatMap, flatten, clamp (names newcomers reach for)', async () => {
  // repro: each was "no method ..." with no hint; split("\n") left "" at the end and "\r" on Windows lines
  const src = main(`
  print("a\\nb\\r\\n\\nc\\n".lines())
  print("".lines())
  print("  hello   wide\\tworld \\n".words())
  print("  x  ".trimStart() + "|" + "  x  ".trimEnd() + "|")
  print("{"a.b.c".lastIndexOf(".")} {"abc".lastIndexOf("z")} {"aaa".lastIndexOf("aa")}")
  print([1, 2, 3].zip(["a", "b"]))
  print([1, 2].flatMap(x => [x, x * 10]))
  print([[1], [], [2, 3]].flatten())
  print("{clamp(15, 0, 10)} {clamp(-3, 0, 10)} {clamp(0.5, 0.0, 1.0)}")`)
  assert.deepEqual(await lines(src), ['["a", "b", "", "c"]', '[]', '["hello", "wide", "world"]', 'x  |  x|', '3 -1 1', '[(1, "a"), (2, "b")]', '[1, 10, 2, 20]', '[1, 2, 3]', '10 0 0.5'])
  // JavaScript's and Python's names point at Tin's
  const d = diag(main('  print("abc".replaceAll("b", "x"))'))
  assert.equal(d.fix!.text, 'replace')
})

test('D26: an Option used as a value or a bool, and changing a for loop item, say how to do it', () => {
  // repro: "'+' needs both sides to have the same type, found Option<int> and int", "expected bool, found Option<int>"
  // and "'x' is immutable … declare it with var" for `for x in xs { x += 1 }` gave no way forward (or a wrong one)
  const plus = diag(main('  let m = parseInt("4")\n  print(m + 1)'))
  assert.match(plus.notes.join('\n'), /take the value out with `\.or\(fallback\)`, a `match`, or `\?`/)
  const asBool = diag(main('  let o = Some(3)\n  if o { print(1) }'))
  assert.match(asBool.notes.join('\n'), /an Option is not a bool: test it with \.isSome\(\)/)
  // `if o` on an Option<int> may mean "is there one" or "is it not zero", so no edit is offered; a record has one reading
  assert.equal(asBool.fix, undefined)
  const record = diag(main('  let o = Some(P { x: 1 })\n  if o { print(1) }', 'type P = { x: int }'))
  assert.equal(record.fix!.text, 'o.isSome()')
  const inner = diag(main('  let n: int = parseInt("3")\n  print(n)'))
  assert.match(inner.notes.join('\n'), /may hold no int/)
  const item = diag(main('  let xs = [1, 2]\n  for x in xs { x += 1 }'))
  assert.equal(item.message, "cannot change this: 'x' is the item of a for loop, a read-only view of xs")
  assert.match(item.notes.join('\n'), /for i, x in xs \{ xs\[i\]/)
})

test('D27: P(1, 2) and new P { ... } get fixes that write the struct literal', async () => {
  // repro: P(1, 2) said only "'P' is a type"; `new P { x: 1, y: 2 }` offered "add ';'" (giving `new; P { ... }`)
  const decls = 'type P = { x: int, y: int }'
  const fixOnce = (src: string) => {
    const d = diag(src)
    assert.ok(d.fix, d.message)
    return { d, out: src.slice(0, d.fix.start) + d.fix.text + src.slice(d.fix.end) }
  }
  const a = fixOnce(main('  let p = P(1, 2)\n  print(p)', decls))
  assert.match(a.d.notes.join('\n'), /its fields are x, y: `P \{ x: 1, y: 2 \}`/)
  assert.deepEqual(await lines(a.out), ['P { x: 1, y: 2 }'])
  const b = fixOnce(main('  let p = new P { x: 1, y: 2 }\n  print(p)', decls))
  assert.equal(b.d.message, 'Tin has no `new`: build a value with `P { ... }`')
  assert.deepEqual(await lines(b.out), ['P { x: 1, y: 2 }'])
})

test('D28: whole-number floats format the same under WASI as under tin run (and no longer through a 1080-digit expansion)', async () => {
  // repro: natively, stringify of 50k whole JSON numbers took 97 ms (2 µs each: the shim's toFixed printed
  // 1080 fraction digits); the shortcut for integers below 2^53 must not change a single character
  const { execFileSync, spawnSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir, homedir } = await import('node:os')
  const { join } = await import('node:path')
  const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
  const src = main(`
  for x in [0.0, -0.0, 1.0, -5.0, 123.0, 999999999999999.0, 1e15, 9007199254740991.0, 9007199254740992.0, 9007199254740994.0, 1e16, 1e20, 1e21, -1e17, 0.5, 2.5, -2.5, 1234.5678] {
    print("{x} {x:.0} {x:.2} {x:.20} {x.fixed(3)}")
  }`)
  const js = (await lines(src)).join('\n') + '\n'
  assert.match(js, /^0\.0 0 0\.00 0\.00000000000000000000 0\.000\n/)
  if (!wasmtime) return
  const dir = mkdtempSync(join(tmpdir(), 'tin-fmt-'))
  writeFileSync(join(dir, 'f.tin'), src)
  const tin = join(import.meta.dirname, '..', 'bin', 'tin')
  execFileSync(tin, ['build', join(dir, 'f.tin'), '--target', 'wasi', '-o', join(dir, 'f.wasm')])
  assert.equal(execFileSync(wasmtime, ['run', join(dir, 'f.wasm')], { encoding: 'utf8' }), js)
})

test('D29: WASI float printing (shortest digits, ties to even as V8) matches tin run on 20k bit patterns', async () => {
  // the shim's tie filter no longer formats every float to k+20 exact digits (non-integer floats 2x faster);
  // it must never skip a real tie, so compare against tin run on random bits and known ties
  const { execFileSync, spawnSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir, homedir } = await import('node:os')
  const { join } = await import('node:path')
  const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
  if (!wasmtime) return
  const src = main(`
  var h = 12345
  for i in 0..20000 {
    h = h.wrapMul(1103515245).wrapAdd(12345)
    let hi = h & 2147483647
    h = h.wrapMul(1103515245).wrapAdd(12345)
    print(floatFromBits(i64(hi) * i64(4294967296) + i64(h & 2147483647) * i64(2)))
  }
  for a in [1307848647184.65625, 0.5, 2.5, 1.125, 3.0625, 0.15625, 1e23, 5e-324, 1.7976931348623157e308, 9.5367431640625e-7] { print(a) }
  for i in 1..500 { print(float(i) / 64.0 + 1000000.0) }`)
  const js = (await lines(src)).join('\n') + '\n'
  assert.match(js, /\n1307848647184\.6562\n/)
  const dir = mkdtempSync(join(tmpdir(), 'tin-ftoa-'))
  writeFileSync(join(dir, 'f.tin'), src)
  execFileSync(join(import.meta.dirname, '..', 'bin', 'tin'), ['build', join(dir, 'f.tin'), '--target', 'wasi', '-o', join(dir, 'f.wasm')])
  assert.equal(execFileSync(wasmtime, ['run', join(dir, 'f.wasm')], { encoding: 'utf8', maxBuffer: 64 << 20 }), js)
})

test('D30: awaiting the same task twice gives two values, not one block freed twice (found by npm run fuzz --run)', async () => {
  // repro (fuzz seed 2024 on examples/11-tasks): [await tea, await tea] put the task's one result string in the
  // array twice, and freeing the array freed it twice (poisoned frees trap; plain frees corrupt the free list)
  const src = main(`
  let tea = spawn brew("tea")
  let cups = [await tea, await tea, await tea]
  let one = await tea
  print("{cups} {one}")
  let n = spawn nums(3)
  let a = await n
  let b = await n
  print("{a} {b}")`, 'fn brew(d: string): string {\n  sleep(1ms)\n  "a cup of {d}"\n}\nfn nums(k: int): int[] => range(0, k)')
  const { wasm } = compile(src, 'x.tin', { poison: true })
  let out = ''
  await (await instantiate(wasm, { write: (t) => (out += t) })).run()
  assert.equal(out, '["a cup of tea", "a cup of tea", "a cup of tea"] a cup of tea\n[0, 1, 2] [0, 1, 2]\n')
})

test('D31: --record with only mock agents says why the tape holds no model calls', async () => {
  // repro: "recorded 0 model call(s) to tape.json" on tin new's mock template read like a broken recorder
  const { spawnSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'tin-rec-'))
  writeFileSync(join(dir, 'a.tin'), '/// Echoes.\nagent A { model: "mock" }\nfn main() { print(A("hi")) }\n')
  const r = spawnSync(join(import.meta.dirname, '..', 'bin', 'tin'), ['run', 'a.tin', '--record', 't.json'], { cwd: dir, encoding: 'utf8' })
  assert.equal(r.stdout, 'mock: hi\n')
  assert.match(r.stderr, /recorded 0 model call\(s\) to t\.json \(nothing called a real model; agents on "mock" answer the same every run without a tape\)/)
})

test('D32: xs.min() / xs.max() (an Option), max(xs) points at it, and a program fn still shadows a stdlib method', async () => {
  // repro: xs.max() and max(xs) both said "max takes 2 argument(s), found 1"
  assert.deepEqual(await lines(main(`
  let xs = [3, 9, 2]
  let e: int[] = []
  print("{xs.max()} {xs.min()} {e.max()} {["b", "a", "c"].max()} {max(3, 4)} {min(1.5, 0.5)}")`)), ['Some(9) Some(2) None Some("c") 4 0.5'])
  const d = diag(main('  let xs = [3, 9, 2]\n  print(max(xs))'))
  assert.match(d.notes.join('\n'), /the largest item of an array is `xs\.max\(\)`/)
  assert.equal(d.fix!.text, 'xs.max()')
  // "a program's fn may shadow a stdlib fn": with method syntax too, when its first parameter is exactly x's type
  assert.deepEqual(await lines(main('  print([3, 9].max())\n  print([1, 2].reverse())\n  print(["a", "b"].reverse())',
    'fn max(xs: int[]): int => 100\nfn reverse(xs: int[]): int[] => [0]')), ['100', '[0]', '["b", "a"]'])
})

test('D33: declarations spelled the way other languages do (struct, class, enum, func, const, pub, impl) say Tin\'s spelling, with a fix when one edit gets there', async () => {
  // repro: `struct Hit { ... }` said only "expected a declaration (fn, tool fn, type, agent, let, test), found 'struct'";
  // `type P { ... }` said "expected '=', found '{'"; `const n = 1` in a fn offered "add ';'" (giving `const; n = 1`)
  const fixed = async (src: string, message: RegExp, out: string[]) => {
    const d = diag(src)
    assert.match(d.message, message)
    assert.ok(d.fix, d.message)
    assert.deepEqual(await lines(src.slice(0, d.fix.start) + d.fix.text + src.slice(d.fix.end)), out, src)
  }
  const show = 'fn main() { print(P { x: 1 }) }'
  await fixed(`struct P { x: int }\n${show}`, /record type as `type P = \{ x: int \}`/, ['P { x: 1 }'])
  await fixed(`class P { x: int }\n${show}`, /not `class P/, ['P { x: 1 }'])
  await fixed(`type P { x: int }\n${show}`, /expected '=' before the fields/, ['P { x: 1 }'])
  await fixed(`pub type P = { x: int }\n${show}`, /no `pub`/, ['P { x: 1 }'])
  await fixed('func main() { print("hi") }', /function with `fn`, not `func`/, ['hi'])
  await fixed('def main() { print("hi") }', /not `def`/, ['hi'])
  await fixed('const N = 3\nfn main() { print(N) }', /constant as `let`/, ['3'])
  await fixed(main('  const n: int = 4\n  print(n)'), /constant as `let`/, ['4'])
  await fixed('interface S { fn s(x: Self): string }\nfn int.s(x: int): string => "i"\nfn main() { print(3.s()) }', /calls an interface a trait/, ['i'])
  assert.match(diag('enum Color { Red, Green }').message, /type Color = Red \| Green/)
  assert.match(diag('impl P { }').message, /no impl blocks/)
  // a plain identifier statement is unchanged: `const` is not a keyword
  assert.deepEqual(await lines(main('  let const = 2\n  print(const)')), ['2'])
})

test('D34: `o ?? x`, `o ?: x` and `c ? a : b` name Tin\'s spelling (`o.or(x)`, an if expression); two tries `o?? + 1` still work', async () => {
  // repro: `m.get(k) ?? []` said "expected a value here, found ']'"; `o ?? [1]` said "`?` can only be used in a function
  // that returns Option"; `c ? 1 : 2` offered "add ';'"
  const fixOnce = async (src: string, out: string[]) => {
    const d = diag(src)
    assert.match(d.message, /the fallback for an Option is `o\.or\(x\)`/)
    assert.ok(d.fix, d.message)
    assert.deepEqual(await lines(src.slice(0, d.fix.start) + d.fix.text + src.slice(d.fix.end)), out)
  }
  const m = '  var m: Map<string, int[]> = newMap()\n  m.set("a", [1, 2])\n'
  await fixOnce(main(m + '  let xs = m.get("b") ?? []\n  print(xs.len)'), ['0'])
  await fixOnce(main(m + '  print((m.get("a") ?? [9]).len)'), ['2'])
  await fixOnce(main('  let o: Option<int> = None\n  print(o ?: 3)'), ['3'])
  assert.equal(diag(main('  let o: Option<int> = None\n  print(o ?? 3 + 1)')).fix, undefined)
  assert.match(diag(main('  let c = true\n  let x = c ? 1 : 2\n  print(x)')).message, /no `c \? a : b`: an if is an expression/)
  const two = 'fn g(o: Option<Option<int>>): Option<int> => Some(o?? + 1)\nfn h(o: Option<Option<int[]>>): Option<int> => Some(o??[0])\n'
  assert.deepEqual(await lines(two + 'fn main() { print(g(Some(Some(1))))\n print(h(Some(Some([7])))) }'), ['Some(2)', 'Some(7)'])
})

test('D35: s.padEnd(n) / padStart / ljust point at the format spec {s:<n}; readAll() / readStdin() at the readLine loop', async () => {
  // repro: "no method 'padEnd' for string" and "unknown function 'readAll'" came with no way forward
  const pad = diag(main('  print("ab".padEnd(5))'))
  assert.match(pad.notes.join('\n'), /a format spec: "\{s:<10\}" pads to 10 columns/)
  assert.match(diag(main('  print("ab".rjust(5))')).notes.join('\n'), /"\{s:>10\}" pads on the left/)
  assert.match(diag(main('  print(readAll())')).notes.join('\n'), /stdin comes a line at a time: `while true \{ match readLine\(\)/)
  assert.deepEqual(await lines(main('  let s = "ab"\n  print("[{s:<5}][{s:>5}][{s:^6}]")')), ['[ab   ][   ab][  ab  ]'])
})

test('D37/D38: xs.swap(i, j) exchanges two items in place; fill / repeat point at filled(n, x)', async () => {
  // repro (a binary heap for Dijkstra): "no method 'swap' for int[]" and "unknown function 'fill'" with no way forward
  assert.deepEqual(await lines(main(`
  var xs = [1, 2, 3]
  xs.swap(0, 2)
  var ss = ["a", "bb", "ccc"]
  ss.swap(1, 2)
  ss.swap(1, 1)
  var ps = [(1, "x"), (2, "y")]
  ps.swap(0, 1)
  print(xs)
  print(ss)
  print(ps)`)), ['[3, 2, 1]', '["a", "ccc", "bb"]', '[(2, "y"), (1, "x")]'])
  await assert.rejects(lines(main('  var xs = [1]\n  xs.swap(0, 1)')), /index 1 is out of bounds for an array of length 1/)
  assert.match(diag(main('  print(fill(3, 0))')).notes.join('\n'), /n copies of one value: `filled\(n, x\)`/)
  assert.match(diag(main('  print(repeat(0, 3))')).notes.join('\n'), /filled\(n, x\)/)
})

test('D37: `[x; n]` (Rust) says filled(n, x), with a fix', async () => {
  const src = main('  let n = 3\n  let xs = ["a"; n]\n  print(xs)')
  const d = diag(src)
  assert.equal(d.message, 'Tin writes n copies of a value as `filled(n, x)`, not `[x; n]`')
  assert.ok(d.fix)
  assert.deepEqual(await lines(src.slice(0, d.fix.start) + d.fix.text + src.slice(d.fix.end)), ['["a", "a", "a"]'])
  assert.deepEqual(await lines(main('  print([1, 2,])\n  print([[1], [2, 3]])')), ['[1, 2]', '[[1], [2, 3]]'])
  // [x] * n (Python)
  const py = main('  let n = 2\n  print([0] * n)')
  const p = diag(py)
  assert.match(p.notes.join('\n'), /n copies of one value: `filled\(n, x\)`/)
  assert.ok(p.fix)
  assert.deepEqual(await lines(py.slice(0, p.fix.start) + p.fix.text + py.slice(p.fix.end)), ['[0, 0]'])
  assert.equal(diag(main('  let xs = [1, 2]\n  print(xs * 2)')).fix, undefined)
})

test('D39: .unwrap() on a value that is not an Option says so, with a fix; xs.pop().unwrap() says pop gives the item', async () => {
  const src = main('  var xs = [1, 2]\n  let x = xs.pop().unwrap()\n  print(x)')
  const d = diag(src)
  assert.equal(d.message, "no method 'unwrap' for int")
  assert.match(d.notes.join('\n'), /pop\(\) gives the last item itself/)
  assert.ok(d.fix)
  assert.deepEqual(await lines(src.slice(0, d.fix.start) + d.fix.text + src.slice(d.fix.end)), ['2'])
  assert.doesNotMatch(diag(main('  let s = "a"\n  print(s.unwrap())')).notes.join('\n'), /pop/)
})

test('D41: array types written [int] or Array<int> / List<int> / Vec<int> say int[], with a fix', async () => {
  // found in review: "expected a type, found '['" and "unknown type 'Array'" never said int[]
  for (const [ty, msg] of [['[int]', /array type as `int\[\]`, not `\[int\]`/], ['Array<int>', /unknown type 'Array'/], ['Vec<int>', /unknown type 'Vec'/], ['List<string>', /unknown type 'List'/]] as const) {
    const el = ty.includes('string') ? '"a"' : '1'
    const src = `type P = { xs: ${ty} }\nfn main() { print(P { xs: [${el}] }) }`
    const d = diag(src)
    assert.match(d.message, msg)
    assert.ok(d.fix, d.message)
    assert.deepEqual(await lines(src.slice(0, d.fix.start) + d.fix.text + src.slice(d.fix.end)), [`P { xs: [${el}] }`])
  }
  // a program's own List is its own
  assert.deepEqual(await lines('type List<T> = { items: T[] }\nfn main() { let l: List<int> = List { items: [1] }\n print(l.items.len) }'), ['1'])
})

const D43 = "type Limits = { cpu: float, mem: int }\ntype Mode = | Fast | Slow { factor: int }\ntype Config = { name: string, port: int, tags: string[], limits: Limits, note: Option<string>, mode: Mode, big: i64, env: Map<string, string> }\n\nfn load(text: string): Result<Config, string> {\n  let c: Config = fromJson(text)?\n  if c.port < 1 { return Err(\"port {c.port} out of range\") }\n  Ok(c)\n}\n\nfn main() {\n  let good = r#\"{\"name\": \"svc\", \"port\": 8080, \"tags\": [\"a\", \"b\"], \"limits\": {\"cpu\": 0.5, \"mem\": 512}, \"mode\": {\"type\": \"Slow\", \"factor\": 3}, \"big\": \"9007199254740993\", \"env\": {\"A\": \"1\"}}\"#\n  match load(good) {\n    Ok(c) => print(\"{c.name} {c.port} {c.tags} {c.limits.cpu} {c.limits.mem} {c.note} {c.mode} {c.big} {c.env.get(\"A\")}\"),\n    Err(e) => print(e),\n  }\n  for t in [\"not json\", r#\"[1]\"#, r#\"{\"name\": 1}\"#, r#\"{\"name\": \"a\", \"port\": \"80\"}\"#, r#\"{\"name\": \"a\", \"port\": 0, \"tags\": [], \"limits\": {\"cpu\": 1, \"mem\": 2}, \"mode\": {\"type\": \"Fast\"}, \"big\": \"1\", \"env\": {}}\"#, r#\"{\"name\": \"a\", \"port\": 1, \"tags\": [\"x\", 2]}\"#, r#\"{\"nam\": \"a\"}\"#] {\n    match load(t) {\n      Ok(c) => print(\"ok {c.name}\"),\n      Err(e) => print(e),\n    }\n  }\n  let n: Result<int, string> = fromJson(\"42\")\n  let f: Result<float, string> = fromJson(\"1.5\")\n  let xs: Result<int[], string> = fromJson(\"[1, 2, 3]\")\n  let o: Result<Option<int>, string> = fromJson(\"null\")\n  print(\"{n} {f} {xs} {o}\")\n}\n"

test('D43: fromJson(text) decodes JSON into the expected type, strictly, with the JSON path in each error; same on WASI and native', async () => {
  // repro: a config loader had to walk Json by hand; `parseJson(t)?.decode()` said "no method 'decode'"
  const out = await lines(D43)
  assert.equal(out[0], "svc 8080 [\"a\", \"b\"] 0.5 512 None Slow { factor: 3 } 9007199254740993 Some(\"1\")")
  assert.deepEqual(out.slice(1, 7), ["JSON: expected a value at byte 0, found 'n'", "$: expected an object (Config), got [1]", "$.name: expected a string, got 1", "$.port: expected an integer, got \"80\"", "port 0 out of range", "$.tags[1]: expected a string, got 2"])
  assert.match(out[7], /^\$: missing field/)
  assert.equal(out[8], "Ok(42) Ok(1.5) Ok([1, 2, 3]) Ok(None)")
  // the expected type decides; without one, a clear error
  assert.equal(diag(main('  let x = fromJson("1")\n  print(x)')).message, 'fromJson needs the type it reads from the place it goes')
  assert.match(diag(main('  let x: Result<(int) => int, string> = fromJson("1")\n  print(1)')).message, /cannot read a \(int\) => int/)
  // a program's own fromJson wins
  assert.deepEqual(await lines('fn fromJson(s: string): int => 7\nfn main() { print(fromJson("1")) }'), ['7'])
  // strict data next to a lenient typed agent reply
  assert.deepEqual(await lines('type P = { x: int, y: int }\nagent A { model: "mock" }\nfn main() {\n  let q: Result<P, string> = fromJson(r#"{"x": "1", "y": 2}"#)\n  print(q)\n  let r: P = A("give x 3 y 4")\n  print(r)\n}'), ['Err("$.x: expected an integer, got \\\"1\\\"")', 'P { x: 3, y: 4 }'])
  // WASI and native print the same
  const { execFileSync, spawnSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir, homedir } = await import('node:os')
  const { join } = await import('node:path')
  const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
  const dir = mkdtempSync(join(tmpdir(), 'tin-fromjson-'))
  writeFileSync(join(dir, 'c.tin'), D43)
  const tin = join(import.meta.dirname, '..', 'bin', 'tin')
  const js = out.join('\n') + '\n'
  if (wasmtime) {
    execFileSync(tin, ['build', join(dir, 'c.tin'), '--target', 'wasi', '-o', join(dir, 'c.wasm')])
    assert.equal(execFileSync(wasmtime, ['run', join(dir, 'c.wasm')], { encoding: 'utf8' }), js)
  }
  if (spawnSync('cc', ['--version']).status === 0) {
    execFileSync(tin, ['build', join(dir, 'c.tin'), '--native', '-o', join(dir, 'c')])
    assert.equal(execFileSync(join(dir, 'c'), { encoding: 'utf8' }), js)
  }
})

test('D44: xs.maxBy(key) / xs.minBy(key): the item with the largest / smallest key (the first of equal keys), None when empty', async () => {
  // repro (a leaderboard): "no method 'maxBy' for Row[]"
  assert.deepEqual(await lines(`type Row = { name: string, score: int }
fn main() {
  let rows = [Row { name: "ada", score: 9 }, Row { name: "bob", score: 9 }, Row { name: "cy", score: 3 }]
  print(rows.maxBy((r) => r.score))
  print(rows.minBy((r) => r.score))
  print(rows.minBy((r) => r.name))
  let none: Row[] = []
  print(none.maxBy((r) => r.score))
  print(["bb", "a", "ccc"].maxBy((s) => s.len))
  print([1.5, 0.0 / 0.0, 2.0].maxBy((x) => x))
}`), ['Some(Row { name: "ada", score: 9 })', 'Some(Row { name: "cy", score: 3 })', 'Some(Row { name: "ada", score: 9 })', 'None', 'Some("ccc")', 'Some(NaN)'])
})

test('D45: function types written fn(T) -> R (Rust) or (T) -> R say (T) => R, with a fix', async () => {
  // found in review: `fn cl(s: string): fn() -> string` said only "expected a type, found 'fn'"
  const fixed = async (src: string, message: RegExp, out: string[]) => {
    const d = diag(src)
    assert.match(d.message, message)
    assert.ok(d.fix, d.message)
    assert.deepEqual(await lines(src.slice(0, d.fix.start) + d.fix.text + src.slice(d.fix.end)), out, src)
  }
  await fixed('fn ap(f: fn(int) -> int, x: int): int => f(x)\nfn main() { print(ap((n) => n + 1, 2)) }', /function type as `\(int\) => int`, not with `fn`/, ['3'])
  await fixed('fn ap(f: (int) -> int, x: int): int => f(x)\nfn main() { print(ap((n) => n * 3, 2)) }', /function type with `=>`/, ['6'])
  await fixed('fn cl(s: string): fn() -> string {\n  () => s\n}\nfn main() { print(cl("a")()) }', /`\(\) => string`/, ['a'])
  await fixed('fn each(xs: int[], f: fn(int)) { for x in xs { f(x) } }\nfn main() { each([1, 2], (x) => print(x)) }', /`\(int\) => void`/, ['1', '2'])
})

test('D46: Result.mapErr / Result.map / Option.map, and `?` with the wrong error type points at mapErr (a fix when one variant fits)', async () => {
  // repro: `readFile(p)?` in a fn returning Result<_, AppErr> said only "`?` would return an error of type string", and
  // Result had no mapErr to convert it
  assert.deepEqual(await lines(main(`
  let r: Result<int, string> = Ok(2)
  print(r.map((x) => x * 10))
  let e: Result<int, string> = Err("x")
  print(e.map((x) => "{x}"))
  print(e.mapErr((m) => m.len))
  print(Some(3).map((x) => x + 1))
  let n: Option<int> = None
  print(n.map((x) => [x]))`)), ['Ok(20)', 'Err("x")', 'Err(1)', 'Some(4)', 'None'])
  const num = 'fn num(s: string): Result<int, string> => match parseInt(s) {\n  Some(n) => Ok(n),\n  None => Err("not a number: {s}"),\n}\n'
  const src = num + 'type E1 = | Bad(string) | Code(int)\nfn r(p: string): Result<int, E1> {\n  let t = num(p)?\n  Ok(t)\n}\nfn main() { print(r("x")) }'
  const d = diag(src)
  assert.match(d.notes.join('\n'), /convert the error first: `num\(p\)\.mapErr\(\(e\) => Bad\(e\)\)\?`/)
  assert.ok(d.fix)
  assert.deepEqual(await lines(src.slice(0, d.fix.start) + d.fix.text + src.slice(d.fix.end)), ['Err(Bad("not a number: x"))'])
  // two variants fit: a note, no guess
  const two = diag('type E2 = | A(string) | B(string)\nfn r(p: string): Result<string, E2> {\n  let t = readFile(p)?\n  Ok(t)\n}\nfn main() { print(r("x")) }')
  assert.equal(two.fix, undefined)
  assert.match(two.notes.join('\n'), /mapErr\(\(e\) => \.\.\.\)/)
})
test('D47: fromJson takes a unit variant by its name alone ("Small") also in an enum with data, and a missing field says "is missing"', async () => {
  // Nits: \"Small\" was refused for a unit variant of a mixed enum; a missing field said \"got nothing\"
  assert.deepEqual(await lines("type Size = | Small | Big { n: int } | Huge(int)\ntype Box = { size: Size, port: int }\nfn main() {\n  for t in [r#\"{\"size\": \"Small\", \"port\": 1}\"#, r#\"{\"size\": {\"type\": \"Small\"}, \"port\": 1}\"#, r#\"{\"size\": {\"type\": \"Big\", \"n\": 3}, \"port\": 1}\"#, r#\"{\"size\": \"Big\", \"port\": 1}\"#, r#\"{\"size\": \"Tiny\", \"port\": 1}\"#, r#\"{\"size\": \"Small\"}\"#] {\n    let b: Result<Box, string> = fromJson(t)\n    print(b)\n  }\n}\n"), [
    'Ok(Box { size: Small, port: 1 })', 'Ok(Box { size: Small, port: 1 })', 'Ok(Box { size: Big { n: 3 }, port: 1 })',
    'Err("$.size: expected an object whose \\"type\\" is one of Small, Big, Huge (or the name alone for Small), got \\"Big\\"")',
    'Err("$.size: expected an object whose \\"type\\" is one of Small, Big, Huge (or the name alone for Small), got \\"Tiny\\"")',
    'Err("$.port is missing (expected an integer)")',
  ])
})

test('D48: "{" + x + "}" (JavaScript) is one string whose hole is the text " + x + ": an error with a fix, not a silent surprise', async () => {
  // found in review: it compiled and printed ` + base + `
  const src = main('  let base = "x"\n  let s = "{" + base + "}"\n  print(s)')
  const d = diag(src)
  assert.equal(d.message, 'this { starts an {interpolation}, so the + inside it is text, not code')
  assert.ok(d.fix)
  assert.deepEqual(await lines(src.slice(0, d.fix.start) + d.fix.text + src.slice(d.fix.end)), ['{x}'])
  // a string in a hole that isn't a + habit is still fine
  assert.deepEqual(await lines(main('  print("[{"a"}]")')), ['[a]'])
})

test('D49: in a project folder, tin test / run / check need no file name (main.tin); elsewhere a short error lists the .tin files', async () => {
  // repro: `cd app && tin test` (after tin new app) printed "which file?" and the whole --help
  const { spawnSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const tin = join(import.meta.dirname, '..', 'bin', 'tin')
  const dir = mkdtempSync(join(tmpdir(), 'tin-nofile-'))
  writeFileSync(join(dir, 'main.tin'), 'fn main() { print("hi") }\ntest "t" { assert(1 == 1) }\n')
  const run = spawnSync(tin, ['run'], { cwd: dir, encoding: 'utf8' })
  assert.equal(run.stdout, 'hi\n')
  assert.equal(spawnSync(tin, ['test'], { cwd: dir, encoding: 'utf8' }).status, 0)
  const other = mkdtempSync(join(tmpdir(), 'tin-nofile-'))
  writeFileSync(join(other, 'a.tin'), 'fn main() {}\n')
  // tin test with no file runs the project: here no file has a test, and it says so in one line
  const bad = spawnSync(tin, ['test'], { cwd: other, encoding: 'utf8' })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /^tin test: no \.tin file under \. has a test/)
  assert.ok(bad.stderr.length < 200, 'no --help dump')
  const badRun = spawnSync(tin, ['run'], { cwd: other, encoding: 'utf8' })
  assert.equal(badRun.status, 2)
  assert.match(badRun.stderr, /^tin run: which file\? there is no main\.tin here; the \.tin files here: a\.tin\n/)
})
test('D50: s.reverse() reverses by character; isAlpha / isNumeric / isWhitespace / isAlnum / capitalize point at Tin\'s names', async () => {
  // repro (a palindrome checker): "no method 'reverse' for string", "no method 'isAlpha' for char" with no hint
  assert.deepEqual(await lines(main('  print("abc".reverse())\n  print("été".reverse())\n  print("".reverse())\n  print("a😀b".reverse())')), ['cba', 'été', '', 'b😀a'])
  assert.match(diag(main("  print('a'.isAlpha())")).notes.join('\n'), /in Tin it is isLetter/)
  assert.match(diag(main("  print('1'.isNumeric())")).notes.join('\n'), /in Tin it is isDigit/)
  assert.match(diag(main('  print("ab".capitalize())')).notes.join('\n'), /s\.slice\(0, 1\)\.upper\(\) \+ s\.slice\(1, s\.len\)/)
})

test('DF-C2-6: s.reverse() and fromChars(cs) are linear (they appended one character at a time: 1.6M characters took 52 s / 199 s natively)', async () => {
  // byte-level: every UTF-8 sequence stays whole, the same as chars().reverse(); a combining mark is its own code point
  const small = main(`
  for s in ["", "a", "ab", "été", "añ€😀x", "e\\u{301}"] {
    print("{s.reverse()}|{fromChars(s.chars())}|{s.reverse() == fromChars(s.chars().reverse())}|{s.reverse().chars().len}")
  }
  print(fromChars(['a', 'ñ', '€', '😀']))
  print("{255:x} {-255:b}")`)
  assert.deepEqual(await lines(small), ['||true|0', 'a|a|true|1', 'ba|ab|true|2', 'été|été|true|3', 'x😀€ña|añ€😀x|true|5',
    '\u0301e|e\u0301|true|2', 'añ€😀', 'ff -11111111'])
  // 1M characters (a third of them 2 bytes) under tin run: was minutes, now well under a second of Tin work
  const big = main(`
  var cs: char[] = []
  for i in 0..1000000 { cs.push(if i % 3 == 0 { 'é' } else { 'a' }) }
  let s = fromChars(cs)
  let r = s.reverse()
  print("{s.len} {r.len} {r.reverse() == s} {r.slice(0, 3)}")`)
  const t0 = Date.now()
  assert.deepEqual(await lines(big), ['1333334 1333334 true éa'])
  assert.ok(Date.now() - t0 < 20000, `took ${Date.now() - t0} ms`)
  // the same bytes under WASI
  const { execFileSync, spawnSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir, homedir } = await import('node:os')
  const { join } = await import('node:path')
  const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
  if (!wasmtime) return
  const dir = mkdtempSync(join(tmpdir(), 'tin-rev-'))
  writeFileSync(join(dir, 'f.tin'), small)
  execFileSync(join(import.meta.dirname, '..', 'bin', 'tin'), ['build', join(dir, 'f.tin'), '--target', 'wasi', '-o', join(dir, 'f.wasm')])
  assert.equal(execFileSync(wasmtime, ['run', join(dir, 'f.wasm')], { encoding: 'utf8' }), (await lines(small)).join('\n') + '\n')
})
