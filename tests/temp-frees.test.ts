// Temporaries the program never names are freed: a string passed to a function, a string a
// call returns and only its length or a comparison uses, a new value matched on or walked by `for`, and a match whose
// arms mix places and new values, and \`f()?\` (its payload was copied and the Result kept). Each pattern runs 100,000 and 400,000 times in a native executable; the memory
// it ends with must be the same (before the fixes these grew 30–220 bytes a call).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-temp-frees-'))
const time = process.platform === 'darwin' ? ['/usr/bin/time', '-l'] : ['/usr/bin/time', '-v']
const skip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !existsSync(time[0]) ? 'no /usr/bin/time' : false

const program = `fn g(s: string): int => s.len
fn ms(i: int): string => "value number {i} with some padding to make it bigger"
fn mkj(i: int): Json => Obj([("a", Str("value number {i} with some padding"))])
fn arr(i: int): string[] => ["a{i} padding padding padding", "b"]
fn mixed(j: Json): Json => match j {
  Obj(fs) => Obj([("n", Num(float(fs.len)))]),
  _ => j,
}
fn ok(i: int): Result<string, string> => Ok("value number {i} with some padding to make it bigger")
fn viaTry(i: int): Result<int, string> {
  let s = ok(i)?
  Ok(s.len)
}
fn main() {
  let n = parseInt(args()[0]).or(1)
  let which = parseInt(args()[1]).or(1)
  var t = 0
  for i in 0..n {
    if which == 1 { t += g("k{i}") }
    else if which == 2 { t += ms(i).len }
    else if which == 3 { t += if ms(i) == "x" { 1 } else { 0 } }
    else if which == 4 { t += match mkj(i) { Obj(_) => 1, _ => 0 } }
    else if which == 5 { for s in arr(i) { t += s.len } }
    else if which == 6 { t += mixed(mkj(i)).stringify().len }
    else { t += viaTry(i).or(0) }
  }
  print("{t}")
}
`

function rss(exe: string, n: number, which: number): number {
  const r = spawnSync(time[0], [...time.slice(1), exe, String(n), String(which)], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const m = process.platform === 'darwin' ? /(\d+)\s+maximum resident set size/.exec(r.stderr) : /Maximum resident set size \(kbytes\): (\d+)/.exec(r.stderr)
  return Number(m![1]) * (process.platform === 'darwin' ? 1 : 1024)
}

test('temporaries are freed: memory is flat over 100,000 → 400,000 calls of each pattern', { skip }, () => {
  const f = join(dir, 'p.tin')
  writeFileSync(f, program)
  const exe = join(dir, 'p')
  const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const names = ['', 'a string argument', 'a returned string, its length', 'a returned string, compared', 'match on a new value', 'for over a new array', 'a match mixing places and new values', 'f()? on a new Result']
  for (let w = 1; w <= 7; w++) {
    const small = rss(exe, 100_000, w), big = rss(exe, 400_000, w)
    // 30 B a call would be 9 MB here
    assert.ok(big - small < 1 << 20, `${names[w]}: ${small} -> ${big} bytes`)
  }
})
