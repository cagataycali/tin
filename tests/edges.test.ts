// Edges an outside programmer hits in a first week: names the compiler knows, habits from other languages, text in
// other scripts, rounding at the limits of a float, and what the safety messages tell you to do.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, main, runTin } from './helpers.ts'

test('a program may name an agent or a constant Math: the JavaScript habit hint is only for an unknown Math', async () => {
  const r = await runTin('agent Math { model: "mock" }\nfn main() {\n  print(Math("hi"))\n  print(Math.turns())\n}\n')
  assert.equal(r.error, undefined, r.error)
  assert.equal(r.out, 'mock: hi\n1\n')
  const js = await runTin(main('  print(Math.sqrt(4.0))'))
  assert.match(js.error ?? '', /unknown name 'Math'[\s\S]*math functions need no prefix: sqrt/)
})

test("a type may not take a built-in type's name: in a type the built-in would win", async () => {
  for (const [name, why] of [['Task', /spawn gives a Task<T>/], ['Duration', /250ms/], ['Agent', /agent value/]] as const) {
    const r = await runTin(`type ${name} = { title: string }\nfn main() {}\n`)
    assert.equal(r.kind, 'compile', name)
    assert.match(r.error!, new RegExp(`'${name}' is a built-in type`))
    assert.match(r.error!, why)
  }
})

test('f<T>(x) from other languages: Tin says it infers type arguments, not "unknown name"', async () => {
  const r = await runTin('type N = { a: int }\nfn first<T>(xs: T[]): Option<T> => if xs.len > 0 { Some(xs[0]) } else { None }\nfn main() {\n  let r = fromJson<N>("x")\n  print(first<int>([1]))\n}\n')
  assert.equal(r.kind, 'compile')
  assert.match(r.error!, /Tin infers type arguments: fromJson<N>\(\.\.\.\) is two comparisons[\s\S]*let x: Result<N, string> = fromJson/)
  assert.match(r.error!, /first<int>\(\.\.\.\)[\s\S]*drop <int>/)
  // a comparison is still a comparison
  assert.deepEqual(await lines(main('  let a = 1\n  let b = 2\n  let c = 3\n  print(a < b && b > c)')), ['false'])
})

test('xs.fold(...) points at reduce', async () => {
  const r = await runTin(main('  print([1, 2, 3].fold(0, (a, x) => a + x))'))
  assert.match(r.error ?? '', /no method 'fold'[\s\S]*in Tin it is reduce/)
  assert.deepEqual(await lines(main('  print([1, 2, 3].reduce(0, (a, x) => a + x))')), ['6'])
})

test('round: halves up, and exact where floor(x + 0.5) is not', async () => {
  const out = await lines(main('  print("{round(0.49999999999999994)} {round(4503599627370497.0) == 4503599627370497.0} {round(-1.5)} {round(2.5)} {round(-2.6)} {round(0.0 / 0.0)} {round(1.0 / 0.0)}")'))
  assert.deepEqual(out, ['0.0 true -1.0 3.0 -3.0 NaN inf'])
})

test('upper and lower: Latin, Greek and Cyrillic letters too, one character for one; ASCII as before', async () => {
  const out = await lines(main([
    '  print("héllo wörld 🌍!".upper())',
    '  print("Zürich ÆØÅ ÿ".upper() + " " + "ZÜRICH ÆØÅ Ÿ".lower())',
    '  print("Łódź Žluťoučký kůň".upper())',
    '  print("Ελληνικά άέήίόύώ ς".upper() + " " + "ΕΛΛΗΝΙΚΆ".lower())',
    '  print("Привет Ёж".upper() + " " + "ПРИВЕТ ЁЖ".lower())',
    '  print("straße MiXeD 123".upper() + " " + "MiXeD".lower())',
    "  print(\"{'é'.upper()}{'É'.lower()}{'z'.upper()}{'5'.upper()}\")",
  ].join('\n')))
  assert.deepEqual(out, [
    'HÉLLO WÖRLD 🌍!',
    'ZÜRICH ÆØÅ Ÿ zürich æøå ÿ',
    'ŁÓDŹ ŽLUŤOUČKÝ KŮŇ',
    'ΕΛΛΗΝΙΚΆ ΆΈΉΊΌΎΏ Σ ελληνικά',
    'ПРИВЕТ ЁЖ привет ёж',
    'STRAßE MIXED 123 mixed',
    'Éézz5'.replace('zz', 'Z'),
  ])
})

test('a safety message names the call the program wrote, not the standard function behind it', async () => {
  const ws = await runTin('agent A { model: "mock" }\ntype P = { url: string }\nfn main() { let p: P = A("url?"); match wsConnect(p.url, []) { Ok(_) => print("open"), Err(e) => print(e) } }\n')
  assert.match(ws.error ?? '', /chooses the URL of wsConnect/)
  assert.doesNotMatch(ws.error ?? '', /wsConnectWithin/)
  const file = await runTin('agent A { model: "mock" }\nfn main() { print(writeFile(A("p?"), "x")) }\n')
  assert.match(file.error ?? '', /builds a path from it for writeFile:/)
  assert.doesNotMatch(file.error ?? '', /writeBytes/)
})

test('the advice for a reply that picks a path can be followed: the call goes inside each case', async () => {
  const refused = await runTin('agent A { model: "mock" }\ntype Pick = | Alpha | Beta\nfn main() {\n  let p: Pick = A("which?")\n  let path = match p { Alpha => "/tmp/a", Beta => "/tmp/b" }\n  print(writeFile(path, "x"))\n}\n')
  assert.match(refused.error ?? '', /match on the reply and write inside each case to a path the program writes/)
  const followed = await runTin('agent A { model: "mock" }\ntype Pick = | Alpha | Beta\nfn main() {\n  let p: Pick = A("which?")\n  match p {\n    Alpha => print(writeFile("/tmp/tin-edges-a", "x").isOk())\n    Beta => print(writeFile("/tmp/tin-edges-b", "x").isOk())\n  }\n}\n')
  assert.notEqual(followed.kind, 'compile', followed.error)
})
