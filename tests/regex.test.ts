// std/regex: RE2-style regular expressions in Tin, matched in time linear in the text (two DFAs find most matches, a
// Pike VM the rest and the groups).
// Checked against JavaScript's RegExp on random patterns (the syntax both share, where both are leftmost-first),
// against catastrophic patterns that hang a backtracking engine, and for the same output on WASI and native.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeAvailable } from '../src/native.ts'
import { regexError } from '../src/regex-check.ts'

const root = join(import.meta.dirname, '..')
const tin = join(root, 'bin', 'tin')
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
const run = (file: string, input = '') => spawnSync(process.execPath, [tin, 'run', file, '--no-env-file'], { encoding: 'utf8', input })

const UNIT = `import "std/regex"

fn main() {
  let re = regex.compile("(\\\\d+)-(\\\\d+)").unwrap()
  print(re.test("a 12-34 b"))
  print(re.find("a 12-34 b").map((m) => "{m.text} {m.start} {m.end} {m.groups}"))
  print(re.replaceAll("1-2 and 30-40", "$2-$1 ($0, $$)"))
  print(regex.compile("a|ab|abc").unwrap().find("xabc").map((m) => m.text))
  print(regex.compile("a+?").unwrap().find("aaa").map((m) => m.text))
  print(regex.compile("(?i)hello").unwrap().test("Say HeLLo"))
  print(regex.compile("^\\\\w+@\\\\w+\\\\.com$").unwrap().test("ada@ex.com"))
  print(regex.compile("\\\\bcat\\\\b").unwrap().findAll("cat concat cat. cats").len)
  print(regex.compile(",\\\\s*").unwrap().split("a, b,c,   d"))
  print(regex.compile(r#"(?<y>\\d{4})-(?<m>\\d{2})"#).unwrap().find("on 2026-11 ok").map((m) => m.group("m")))
  print(regex.compile(r#"(?<y>\\d{4})"#).unwrap().replace("in 2026", "year $\\{y}"))
  print(regex.compile("é.").unwrap().find("café!").map((m) => m.text))
  print(regex.compile("[^a-c]+").unwrap().find("abcdefab").map((m) => m.text))
  print(regex.compile("x*").unwrap().replaceAll("abc", "-"))
  print(regex.compile("(a)|b").unwrap().find("b").map((m) => m.groups))
  print(regex.compile(r#"\\x41\\x{1F600}"#).unwrap().test("A😀"))
  for bad in ["(a", "a)", "[a", "*a", r#"a{3,2}"#, "(?=x)", "\\\\1", "\\\\q", "a**", r#"(a){1001}"#] {
    print(regex.compile(bad).map((r) => r.pattern))
  }
}
`
const UNIT_WANT = `true
Some("12-34 2 7 [Some(\\"12\\"), Some(\\"34\\")]")
2-1 (1-2, $) and 40-30 (30-40, $)
Some("a")
Some("a")
true
true
2
["a", "b", "c", "d"]
Some(Some("11"))
in year 2026
Some("é!")
Some("def")
-a-b-c-
Some([None])
true
Err("regex: a ( without a ) at byte 2 of '(a'")
Err("regex: a ) without a ( at byte 1 of 'a)'")
Err("regex: a [ without a ] at byte 2 of '[a'")
Err("regex: nothing to repeat before this * at byte 1 of '*a'")
Err("regex: {3,2} has its counts in the wrong order at byte 6 of 'a{3,2}'")
Err("regex: lookaround ((?= (?! (?<=) is not supported: it cannot be matched in linear time at byte 1 of '(?=x)'")
Err("regex: backreferences (\\\\1) are not supported: they cannot be matched in linear time at byte 2 of '\\\\1'")
Err("regex: unknown escape \\\\q at byte 2 of '\\\\q'")
Err("regex: a repeat of a repeat (add a group: (x*)*) at byte 3 of 'a**'")
Err("regex: a repeat count over 1000 at byte 9 of '(a){1001}'")
`
const dir = mkdtempSync(join(tmpdir(), 'tin-regex-'))
writeFileSync(join(dir, 'unit.tin'), UNIT)

test('std/regex: find, groups, named groups, replace with $1 $name $$, split, (?i), \\b, UTF-8, and clear errors', () => {
  const r = run(join(dir, 'unit.tin'))
  assert.equal(r.stdout, UNIT_WANT, r.stderr)
})

test('std/regex is linear: patterns that hang a backtracking engine answer at once', () => {
  const src = `import "std/regex"\n\nfn main() {\n  let n = 20000\n  for p in ["(a+)+$", "(a|aa)*c", "(a*)*b", "(x+x+)+y"] {\n    let re = regex.compile(p).unwrap()\n    print(re.test("a".repeat(n) + "!") || re.test("x".repeat(n)))\n  }\n}\n`
  writeFileSync(join(dir, 'evil.tin'), src)
  const t0 = Date.now()
  const r = run(join(dir, 'evil.tin'))
  assert.equal(r.stdout, 'false\nfalse\nfalse\nfalse\n', r.stderr)
  // 4 × 20,000 characters; a backtracking engine takes longer than the age of the universe on (a+)+$ with 30
  assert.ok(Date.now() - t0 < 60000, `${Date.now() - t0} ms`)
})

// random patterns from the syntax JavaScript and RE2 share, where both pick the leftmost match the same way
function rnd(seed: number) {
  let x = seed >>> 0
  return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 4294967296)
}
// [pattern, can it match ""]: no quantifier over something that can match "", since JavaScript and RE2 are known to
// pick different matches for empty iterations (RE2's documented difference); every other construct must agree exactly
function genPattern(r: () => number, depth = 0): [string, boolean] {
  const atoms = ['a', 'b', 'c', '.', '[ab]', '[^a]', '\\d', 'x']
  const n = 1 + Math.floor(r() * 3)
  let out = ''
  let nullable = true
  for (let i = 0; i < n; i++) {
    let atom: string
    let an: boolean
    if (depth < 2 && r() < 0.25) {
      const [a, na] = genPattern(r, depth + 1)
      const alt = r() < 0.3 ? genPattern(r, depth + 1) : undefined
      atom = `(${a}${alt ? '|' + alt[0] : ''})`
      an = na || (alt ? alt[1] : false)
    } else {
      atom = atoms[Math.floor(r() * atoms.length)]
      an = false
    }
    // a quantifier only on what cannot match "" (an empty iteration is where ECMAScript's RepeatMatcher and RE2 part)
    const q = an ? 1 : r()
    if (q < 0.15) (atom += '*'), (an = true)
    else if (q < 0.25) atom += '+'
    else if (q < 0.32) (atom += '?'), (an = true)
    else if (q < 0.36) {
      const lo = Math.floor(r() * 2)
      atom += `{${lo},${2 + Math.floor(r() * 2)}}`
      an = lo === 0
    }
    if (/[*+?}]$/.test(atom) && r() < 0.2) atom += '?'
    out += atom
    nullable = nullable && an
  }
  if (depth === 0 && r() < 0.15) out = '^' + out
  if (depth === 0 && r() < 0.15) out += '$'
  return [out, nullable]
}

test('std/regex finds the same leftmost match and split as JavaScript RegExp on 3,000 random pattern/text pairs', () => {
  const r = rnd(42)
  const cases: [string, string][] = []
  for (let i = 0; i < 3000; i++) {
    const p = genPattern(r)[0]
    let t = ''
    const len = Math.floor(r() * 12)
    for (let k = 0; k < len; k++) t += 'abcx1 '[Math.floor(r() * 6)]
    cases.push([p, t])
  }
  const out = run(join(root, 'tests/fixtures/regex-diff.tin'), cases.map(([p, t]) => `${p}\t${t}`).join('\n') + '\n')
  const got = out.stdout.trimEnd().split('\n')
  assert.equal(got.length, cases.length, out.stderr)
  let bad = 0
  const first: string[] = []
  cases.forEach(([p, t], i) => {
    const m = new RegExp(p).exec(t)
    // JavaScript's split puts the groups between the pieces: keep every (groups + 1)th item
    const k = new RegExp(`${p}|`).exec('')!.length
    const pieces = t.split(new RegExp(p)).filter((_, i) => i % k === 0)
    const want = (m ? `${m.index} ${m.index + m[0].length}` : '-1') + '|' + pieces.join('/')
    if (got[i] !== want) {
      bad++
      if (first.length < 5) first.push(`/${p}/ on '${t}': tin ${got[i]}, js ${want}`)
    }
  })
  assert.equal(bad, 0, first.join('\n'))
})

// searches skip ahead with a DFA built from the pattern (std/regex, buildDfa / firstStart): long texts with sparse
// matches and non-ASCII characters, where a start one character too late would lose or move a match
test('std/regex finds every match JavaScript finds in long texts (the skip DFA moves no match), ASCII and not', () => {
  const r = rnd(11)
  const cases: [string, string][] = []
  // quantifiers on single atoms only (JavaScript backtracks: a quantified group over a long text does not return)
  const atoms = ['a', 'b', 'é', '.', '[ab]', '[^a]', '[é-ü]', '\\d', 'x', '@', ' ', '1', '😀']
  const one = () => {
    let a = atoms[Math.floor(r() * atoms.length)]
    const q = r()
    if (q < 0.1) a += '*'
    else if (q < 0.22) a += '+'
    else if (q < 0.27) a += '?'
    else if (q < 0.32) a += '{1,3}'
    return /[*+?}]$/.test(a) && r() < 0.2 ? a + '?' : a
  }
  const seq = () => Array.from({ length: 1 + Math.floor(r() * 3) }, one).join('')
  while (cases.length < 1500) {
    let p = seq()
    if (r() < 0.25) p += `(${seq()}|${seq()})`
    // a literal tail makes matches rare, as in a pattern that looks for one thing in a long line
    if (r() < 0.5) p += ['@x', 'é1', ' a', '11', 'bé'][Math.floor(r() * 5)]
    // one that can match "" has no DFA, and JavaScript steps over empty matches differently: left to the test above
    if (new RegExp(p, 'u').test('')) continue
    let t = ''
    const len = Math.floor(r() * 120)
    const few = ['a', 'b', 'é', 'x', '1', ' ', '@', 'ö', '😀']
    const some = [few[Math.floor(r() * 9)], few[Math.floor(r() * 9)], few[Math.floor(r() * 9)]]
    for (let k = 0; k < len; k++) t += r() < 0.8 ? some[Math.floor(r() * 3)] : few[Math.floor(r() * 9)]
    cases.push([p, t])
  }
  const out = run(join(root, 'tests/fixtures/regex-all.tin'), cases.map(([p, t]) => `${p}\t${t}`).join('\n') + '\n')
  const got = out.stdout.split('\n').slice(0, cases.length)
  assert.equal(got.length, cases.length, out.stderr)
  let matched = 0
  const bad: string[] = []
  cases.forEach(([p, t], i) => {
    const bytes = (n: number) => Buffer.byteLength(t.slice(0, n))
    const want = [...t.matchAll(new RegExp(p, 'gu'))].map((m) => `${bytes(m.index)}-${bytes(m.index + m[0].length)}`).join(' ')
    if (want) matched++
    if (got[i] !== want) bad.push(`/${p}/ on '${t}': tin ${got[i]}, js ${want}`)
  })
  assert.deepEqual(bad.slice(0, 5), [])
  assert.ok(matched > 300, `only ${matched} cases had a match`)
})

test('std/regex prints the same under WASI and native', { skip: wasmtime && nativeAvailable() ? false : 'wasmtime or wasm2c is not installed' }, () => {
  assert.equal(spawnSync(tin, ['build', join(dir, 'unit.tin'), '--target', 'wasi', '-o', join(dir, 'u.wasm')]).status, 0)
  assert.equal(spawnSync(wasmtime!, ['run', join(dir, 'u.wasm')], { encoding: 'utf8' }).stdout, UNIT_WANT)
  assert.equal(spawnSync(tin, ['build', join(dir, 'unit.tin'), '--native', '-o', join(dir, 'u')]).status, 0)
  assert.equal(spawnSync(join(dir, 'u'), [], { encoding: 'utf8' }).stdout, UNIT_WANT)
})

test('a literal pattern is checked at compile time, with the exact Err std/regex gives at run time', () => {
  const r = rnd(7)
  const pats = ['(a', 'a)', '[a', '*a', 'a{3,2}', '(?=x)', '(?!x)', '(?<=x)', '\\1', '\\q', 'a**', '(a){1001}', 'a{1001}', '[z-a]', '\\x4', '\\x{110000}', '\\x{}', '(?<1a>x)',
    '(?<n>a)(?<n>b)', '(?P<n>a)', '(?#c)', '\\', '[\\', '^*', '\\b+', '(?i)(a', '((((a)))', 'é+', '[é-a]', '((a{100}){100}){3}', '(a{1000}){21}', 'x{2', 'a{,3}', '[]a]', '[^]]', 'a|*', '(|a)+', '']
  for (let i = 0; i < 2000; i++) {
    let p = ''
    const len = 1 + Math.floor(r() * 8)
    for (let k = 0; k < len; k++) p += ['a', '(', ')', '[', ']', '*', '+', '?', '{', '}', ',', '2', '|', '^', '$', '\\', 'd', '1', '-', '<', '>', '=', 'x'][Math.floor(r() * 23)]
    pats.push(p)
  }
  const out = run(join(root, 'tests/fixtures/regex-errors.tin'), pats.join('\n') + '\n')
  const got = out.stdout.trimEnd().split('\n')
  assert.equal(got.length, pats.length, out.stderr)
  const diff = pats.map((p, i) => [p, got[i], regexError(p) ?? 'ok']).filter(([, a, b]) => a !== b)
  assert.deepEqual(diff.slice(0, 5), [])
  assert.ok(got.filter((g) => g !== 'ok').length > 500, 'the random patterns reach the error paths')
  const dir = mkdtempSync(join(tmpdir(), 'tin-relit-'))
  const f = join(dir, 'm.tin')
  writeFileSync(f, 'import "std/regex"\n\nfn main() {\n  print(regex.compile("ok+").isOk())\n  print(regex.compile(r#"(\\d+"#).isOk())\n}\n')
  const c = spawnSync(process.execPath, [tin, 'check', f], { encoding: 'utf8' })
  assert.equal(c.status, 1)
  assert.match(c.stderr, /error: regex: a \( without a \) at byte 4 of '\(\\d\+'\n --> .*m\.tin:5:23/)
  assert.match(c.stderr, /checked when the program compiles/)
  const dyn = join(dir, 'd.tin')
  writeFileSync(dyn, 'import "std/regex"\n\nfn main() {\n  let p = "(a"\n  print(regex.compile(p).isOk())\n  print(regex.compile("{p}b").isOk())\n}\n')
  assert.equal(run(dyn).stdout, 'false\nfalse\n')
})

test('split follows JavaScript on empty matches; one search is linear even where findAll is quadratic', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-resplit-'))
  const f = join(dir, 's.tin')
  writeFileSync(f, `import "std/regex"

fn main() {
  let star = regex.compile("x*").unwrap()
  print(star.split("axbxc"))
  print(star.split("abc"))
  print(regex.compile("x").unwrap().split("xax"))
  print(regex.compile(",?").unwrap().split("a,b"))
  var s = ""
  for i in 0..8000 { s = s + "a" }
  let t0 = now()
  let re = regex.compile(r"\\w+x|\\w").unwrap()
  print(re.find(s).map((m) => m.text))
  print(re.test(s + "x"))
  print(now() - t0 < 2000ms)
  var short = ""
  for i in 0..300 { short = short + "a" }
  print(re.findAll(short).len)
}
`)
  const r = run(f)
  assert.equal(r.stdout, ['["a", "b", "c"]', '["a", "b", "c"]', '["", "a", ""]', '["a", "b"]', 'Some("a")', 'true', 'true', '300', ''].join('\n'), r.stderr)
  // the same as JavaScript
  assert.deepEqual(['axbxc'.split(/x*/), 'abc'.split(/x*/), 'xax'.split(/x/), 'a,b'.split(/,?/)], [['a', 'b', 'c'], ['a', 'b', 'c'], ['', 'a', ''], ['a', 'b']])
})
