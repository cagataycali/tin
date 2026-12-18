// Error messages found by dogfooding Tin as a newcomer (QA lane). Each one names the fix,
// `tin fix` can apply it, and the fixed program runs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, CompileError } from '../src/compiler.ts'
import { lines } from './helpers.ts'

function diag(src: string) {
  try {
    compile(src, 'x.tin')
  } catch (e) {
    if (!(e instanceof CompileError)) throw e
    return e.diagnostic
  }
  assert.fail('expected a compile error')
}

function fixOnce(src: string): string {
  const d = diag(src)
  assert.ok(d.fix, `no fix offered for: ${d.message}`)
  return src.slice(0, d.fix.start) + d.fix.text + src.slice(d.fix.end)
}

test('qa: `?` on an Option in a fn returning Result offers .okOr(...), and the fix runs', async () => {
  // repro: parseInt returns Option; `let n = parseInt(s)?` in a Result fn had no way forward but match
  const src = 'fn parse(s: string): Result<int, string> {\n  let n = parseInt(s)?\n  Ok(n * 2)\n}\nfn main() {\n  print(parse("4"))\n  print(parse("x"))\n}\n'
  assert.match(diag(src).message, /`\?` on an Option needs a function that returns Option/)
  const fixed = fixOnce(src)
  assert.match(fixed, /parseInt\(s\)\.okOr\("parseInt\(s\) gave None"\)\?/)
  assert.deepEqual(await lines(fixed), ['Ok(8)', 'Err("parseInt(s) gave None")'])
})

test('qa: `?` on a Result in a fn returning Option offers .ok(), and the fix runs', async () => {
  const src = 'fn p(s: string): Result<int, string> => if s == "" { Err("empty") } else { Ok(s.len) }\nfn half(s: string): Option<int> {\n  Some(p(s)? / 2)\n}\nfn main() {\n  print(half("abcd"))\n  print(half(""))\n}\n'
  const fixed = fixOnce(src)
  assert.match(fixed, /Some\(p\(s\)\.ok\(\)\? \/ 2\)/)
  assert.deepEqual(await lines(fixed), ['Some(2)', 'None'])
})

test('qa: Option.okOr and Result.ok convert both ways', async () => {
  const src = 'fn main() {\n  print(Some(1).okOr("no"))\n  let n: Option<int> = None\n  print(n.okOr(7))\n  let r: Result<int, string> = Err("bad")\n  print(r.ok())\n  let g: Result<int, string> = Ok(3)\n  print(g.ok())\n}\n'
  assert.deepEqual(await lines(src), ['Ok(1)', 'Err(7)', 'None', 'Some(3)'])
})

test('qa: size() on a Set or Map points at .len, and the fix runs; .len itself counts them', async () => {
  // repro: `s.len` on a Set said only "Set<string> has no fields you can read"; now it is the one way to count
  const src = 'fn main() {\n  let s = setOf(["a", "b", "a"])\n  print(s.size())\n}\n'
  const d = diag(src)
  assert.match(d.notes.join('\n'), /in Tin it is len \(a field\)/)
  assert.deepEqual(await lines(fixOnce(src)), ['2'])
  assert.deepEqual(await lines(src.replace('s.size()', 's.len')), ['2'])
})

test('qa: habits from other languages on Option and Map get the Tin name as a fix', async () => {
  // repro: `counts.get(w).unwrapOr(0)` said "no method 'unwrapOr'" and pointed nowhere
  let src = 'fn main() {\n  var m: Map<string, int> = newMap()\n  m["a"] = 1\n  print(m.get("b").unwrapOr(0))\n  print(m.containsKey("a"))\n}\n'
  assert.match(diag(src).notes.join('\n'), /in Tin it is or/)
  src = fixOnce(src)
  assert.match(diag(src).notes.join('\n'), /in Tin it is has/)
  src = fixOnce(src)
  assert.deepEqual(await lines(src), ['0', 'true'])
})

test('qa: a misspelt method gets did-you-mean, and the methods of the type are listed', async () => {
  const src = 'fn main() {\n  print([1, 2].fliter(x => x > 1))\n}\n'
  assert.deepEqual(await lines(fixOnce(src)), ['[2]'])
  const d = diag('fn main() {\n  let o: Option<int> = None\n  print(o.frob())\n}\n')
  assert.match(d.notes.join('\n'), /Option<int> has: .*isSome.*\bor\b/)
})

test('qa: a lambda with the wrong number of parameters is told the type it should have', () => {
  // repro: sortBy(p => p.age) said only "this function should take 2 parameter(s), found 1"
  const d = diag('type P = { age: int }\nfn main() {\n  print([P { age: 2 }].sortBy(p => p.age))\n}\n')
  const notes = d.notes.join('\n')
  assert.match(notes, /\(P, P\) => bool/)
  assert.match(notes, /\(a, b\) => a\.age < b\.age/)
})

test('qa: “curly quotes” pasted from a document get a fix to straight quotes, and the fix runs', async () => {
  const src = 'fn main() {\n  print(“hi there”)\n}\n'
  assert.match(diag(src).message, /strings use straight double quotes/)
  assert.deepEqual(await lines(fixOnce(src)), ['hi there'])
})

test('qa: a non-ASCII letter in a name says names are ASCII; an emoji is reported whole', () => {
  assert.match(diag('fn main() {\n  let héllo = 1\n}\n').notes.join('\n'), /names are ASCII letters, digits and _/)
  assert.match(diag('fn main() {\n  let x = 😀\n}\n').message, /unexpected character '😀'/)
})

test('qa: parseInt gives None for text outside int, and reads the most negative int', async () => {
  // repro: parseInt("2147483648") panicked with integer overflow instead of returning None
  const src = 'fn main() {\n  for s in ["2147483647", "2147483648", "-2147483648", "-2147483649", "99999999999"] { print(parseInt(s)) }\n}\n'
  assert.deepEqual(await lines(src), ['Some(2147483647)', 'None', 'Some(-2147483648)', 'None', 'None'])
})

test('qa: string.slice inside a multi-byte character panics instead of making invalid UTF-8', async () => {
  // repro: "héllo".slice(0, 2) gave a 2-byte string holding half of é; chars() then read garbage
  assert.deepEqual(await lines('fn main() {\n  print("héllo".slice(0, 3))\n  print("héllo".slice(3, 99))\n}\n'), ['hé', 'llo'])
  await assert.rejects(lines('fn main() {\n  print("héllo".slice(0, 2))\n}\n'), /byte 2 is inside a character/)
})

test("qa: two statements on one line get a fix that adds ';'", async () => {
  // repro (B6): `print(a) print(b)` said "expected a new line or ';'" but offered no fix
  let src = 'fn main() {\n  let a = 1\n  print(a) print(a + 1)\n  let b = 2 let c = 3\n  print(b + c)\n}\n'
  src = fixOnce(src)
  src = fixOnce(src)
  assert.match(src, /print\(a\); print\(a \+ 1\)\n  let b = 2; let c = 3/)
  assert.deepEqual(await lines(src), ['1', '2', '5'])
  // `let x = 1 2` is not two statements: no guess
  assert.equal(diag('fn main() {\n  let x = 1 2\n}\n').fix, undefined)
})

test('qa: calling a guarded tool directly names `approve` as a way out', () => {
  // repro: the error listed only "give it to an agent, or call it from a guarded tool fn"
  const d = diag('/// Run.\nguarded tool fn sh(cmd: string): string => "ran {cmd}"\nfn main() {\n  print(sh("ls"))\n}\n')
  assert.match(d.notes.join('\n'), /match approve sh\(\.\.\.\) \{ Ok\(out\) => \.\.\., Err\(why\) => \.\.\. \}/)
})

test('qa: print shows a Duration exactly: 61s, not 1.017min; 1h + 1ms, not 1h', async () => {
  // repro: print(61s) gave "1.017min" and print(1h + 1ms) gave "1h": the value was rounded away
  const src = 'fn main() {\n  for d in [61s, 90s, 1h + 1ms, 250ms, 2min, 0.5ms, 3h, 1s / 3, -61s] { print(d) }\n}\n'
  assert.deepEqual(await lines(src), ['61s', '1.5min', '3600.001s', '250ms', '2min', '500us', '3h', '333.333ms', '-61s'])
})

test('qa: print(a, b) from Python gets a fix that joins them in one string', async () => {
  const src = 'fn main() {\n  let x = 3\n  print(max(x, 4), x * 2)\n}\n'
  assert.match(diag(src).message, /print takes one value, found 2/)
  const fixed = fixOnce(src)
  assert.match(fixed, /print\("\{max\(x, 4\)\} \{x \* 2\}"\)/)
  assert.deepEqual(await lines(fixed), ['4 6'])
})

test('qa: JSON in a string says {...} is an interpolation and offers \\{, and tin fix gets it to run', async () => {
  // repro: "{\"a\": 1}" said only "unexpected character '\\'" pointing inside the string
  let src = 'fn main() {\n  print("{\\"a\\": {\\"b\\": 1}}")\n}\n'
  assert.match(diag(src).notes.join('\n'), /interpolation; for a literal brace write \\\{/)
  src = fixOnce(src)
  src = fixOnce(src)
  assert.deepEqual(await lines(src), ['{"a": {"b": 1}}'])
})

test('qa: changing a for-loop item says it is the loop item (not a parameter) and shows the index form', async () => {
  // repro: `for x in xs { x.push(9) }` said "parameters are read-only; take it as `x: inout int[]`"
  const d = diag('fn main() {\n  var xs = [[1], [2]]\n  for x in xs { x.push(9) }\n}\n')
  assert.match(d.message, /'x' is the item of a for loop, a read-only view of xs/)
  assert.match(d.notes.join('\n'), /for i, x in xs \{ xs\[i\]\.\.\. \}/)
  assert.doesNotMatch(d.notes.join('\n'), /parameters are read-only/)
  assert.deepEqual(await lines('fn main() {\n  var xs = [[1], [2]]\n  for i, x in xs { xs[i].push(9) }\n  print(xs)\n}\n'), ['[[1, 9], [2, 9]]'])
})

test('qa: changing a match binding or a map-loop value names what it is, not a parameter', async () => {
  const m = diag('fn main() {\n  var o: Option<int[]> = Some([1])\n  match o { Some(v) => v.push(2), None => {} }\n}\n')
  assert.match(m.message, /'v' is bound by a match arm/)
  assert.match(m.notes.join('\n'), /o = Some\(w\)/)
  const l = diag('fn main() {\n  var m: Map<string, int[]> = newMap()\n  for k, v in m { v.push(1) }\n}\n')
  assert.match(l.message, /'v' is the value of a for loop over m/)
  assert.match(l.notes.join('\n'), /for k, v in m \{ m\[k\]\.\.\. \}/)
  assert.deepEqual(await lines('fn main() {\n  var m: Map<string, int[]> = newMap()\n  m["a"] = [1]\n  m["b"] = [2]\n  for k, v in m { m[k].push(v.len * 10) }\n  print(m)\n}\n'), ['{"a": [1, 10], "b": [2, 10]}'])
})

test('qa: int(float) panics for NaN or a value outside int, like narrowing an i64, instead of clamping', async () => {
  // repro: int(1e20) printed 2147483647 and int(0.0 / 0.0) printed 0, silently
  await assert.rejects(lines('fn main() {\n  let f = 1e20\n  print(int(f))\n}\n'), /does not fit in int/)
  await assert.rejects(lines('fn main() {\n  let n = 0.0 / 0.0\n  print(int(n))\n}\n'), /does not fit in int \(or is NaN\)/)
  await assert.rejects(lines('fn main() {\n  let f = 1e19\n  print(i64(f))\n}\n'), /does not fit in i64/)
  assert.match(diag('fn main() {\n  print(int(1e20))\n}\n').message, /int\(1e20\) does not fit in int/)
  assert.deepEqual(await lines('fn main() {\n  for f in [-3.7, 2147483647.9, -2147483648.9, 0.5] { print(int(f)) }\n}\n'), ['-3', '2147483647', '-2147483648', '0'])
})

test('qa: a lambda can be the value for a type parameter (reduce over functions)', async () => {
  // repro: [inc, dbl].reduce((x: int) => x, (acc, f) => compose(acc, f)) said "reduce does not take a function here"
  const src = 'fn compose(f: (int) => int, g: (int) => int): (int) => int => x => g(f(x))\nfn main() {\n  let inc = (x: int) => x + 1\n  let dbl = (x: int) => x * 2\n  let chain = [inc, dbl, inc].reduce((x: int) => x, (acc, f) => compose(acc, f))\n  print(chain(3))\n}\n'
  assert.deepEqual(await lines(src), ['9'])
})

test('qa: habits from other languages get a Tin fix that runs (let mut, x++, ===, elif, not, ->, f"", :=, .size())', async () => {
  const cases: [string, RegExp, string[]][] = [
    ['  let mut x = 1\n  x = 2\n  print(x)', /`var`, not `let mut`/, ['2']],
    ['  var x = 1\n  x++\n  x--\n  x++\n  print(x)', /Tin has no \+\+/, ['2']],
    ['  print(1 === 1)\n  print(1 !== 2)', /=== as ==/, ['true', 'true']],
    ['  let y = 3\n  if y > 5 { print(1) } elif y > 0 { print(2) }', /elif as `else if`/, ['2']],
    ['  print(not true)', /not as !/, ['false']],
    ['  match 1 { 1 -> print(1), _ -> print(2) }', /uses =>, not ->/, ['1']],
    ['  print(f"{1 + 1}")', /without the f/, ['2']],
    ['  var x = 0\n  x := 1\n  print(x)', /assigns with =, not :=/, ['1']],
    ['  let xs = [1, 2]\n  print(xs.size())', /no method 'size'/, ['2']],
  ]
  for (const [body, msg, out] of cases) {
    let src = `fn main() {\n${body}\n}\n`
    assert.match(diag(src).message, msg, body)
    for (let i = 0; i < 5; i++) {
      try {
        compile(src, 'x.tin')
        break
      } catch {
        src = fixOnce(src)
      }
    }
    assert.deepEqual(await lines(src), out, body)
  }
})

test('qa: habits without a safe fix say what Tin writes instead (a if c else b, **, fn(x) =>, xs[a:b])', () => {
  assert.match(diag('fn main() {\n  let c = true\n  let x = 1 if c else 2\n}\n').message, /if c \{ a \} else \{ b \}/)
  assert.equal(diag('fn main() {\n  let c = true\n  let x = 1 if c else 2\n}\n').fix, undefined)
  assert.match(diag('fn main() {\n  print(2 ** 3)\n}\n').message, /no \*\* operator: use pow/)
  assert.match(diag('fn main() {\n  let f = fn(x: int) => x\n}\n').message, /a function value is a lambda/)
  assert.match(diag('fn main() {\n  let x = [1, 2][0:1]\n}\n').message, /xs\.slice\(from, to\)/)
})

test('qa: `xs.sort()` as a statement is an error (it returns a new array), and the fix runs', async () => {
  // repro: `var xs = [3, 1, 2]; xs.sort(); print(xs)` printed [3, 1, 2]
  const src = 'fn main() {\n  var xs = [3, 1, 2]\n  xs.sort()\n  print(xs)\n}\n'
  assert.equal(diag(src).message, 'sort() returns a new array; it does not change xs')
  const fixed = fixOnce(src)
  assert.match(fixed, /xs = xs\.sort\(\)/)
  assert.deepEqual(await lines(fixed), ['[1, 2, 3]'])
  // the same for strings, and a value that is not a var gets no fix
  const s2 = 'fn main() {\n  let s = " a "\n  s.trim()\n}\n'
  assert.equal(diag(s2).message, 'trim() returns a new string; it does not change s')
  assert.equal(diag(s2).fix, undefined)
  // a program's own method of that name is its business
  assert.deepEqual(await lines('type Q = { n: int }\nfn Q.sort(q: Q): Q {\n  print("own sort")\n  q\n}\nfn main() {\n  let q = Q { n: 1 }\n  q.sort()\n}\n'), ['own sort'])
})
