// Owned temporaries a call or a method consumes are freed. Each shape runs 100,000 and
// 400,000 times on every host and must end in the same memory: under tin run (the module's memory size), under
// wasmtime (a memory cap a leak of 30 B a call would pass at 400,000 calls) and as a native executable (max RSS).
// Before the fixes these grew 31, 64-96, 112 and 31 bytes a call.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { onInstance } from './helpers.ts'
import { nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-leaks-'))
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
const time = process.platform === 'darwin' ? ['/usr/bin/time', '-l'] : ['/usr/bin/time', '-v']

const program = `fn num(s: string): Result<int, string> => match parseInt(s) {
  Some(n) => Ok(n),
  None => Err("bad {s}"),
}
fn main() {
  let n = parseInt(args()[0]).or(1)
  let which = parseInt(args()[1]).or(1)
  var t = 0
  for i in 0..n {
    if which == 1 { t += "x{i}".trim().len + " y{i} ".trim().len + "z{i}".upper().len + "w{i}".replace("w", "v").len }
    else if which == 2 {
      let k = spawn "x{i}".trim()
      t += (await k).len
    }
    else if which == 3 {
      let up: Option<string[]> = Some(["v{i}", "w"])
      t += up.or([]).len
    }
    else {
      let b = num("x{i}")
      t += match b { Ok(_) => 0, Err(m) => m.len }
    }
  }
  print("{t}")
}
`
const shapes = ['', 'DF-C2-1 a string method on a new string', 'DF-C2-2 a spawned call with a string result', 'DF-C2-3 .len of .or() on an Option<string[]>', 'DF-C2-4 a new string passed to a fn returning Result']
const sum = (n: number, w: number) => {
  let t = 0
  for (let i = 0; i < n; i++) {
    const d = String(i).length
    t += w === 1 ? 4 * (1 + d) : w === 2 ? 1 + d : w === 3 ? 2 : 5 + d
  }
  return String(t)
}

test('tin run: memory is flat over 100,000 → 400,000 calls of each leak shape', async () => {
  const { wasm } = compile(program, 'leaks.tin')
  // the module's memory, from the instance tin run makes
  let memory: WebAssembly.Memory | undefined
  const undo = onInstance((ex) => (memory = ex.memory))
  try {
    for (let w = 1; w <= 4; w++) {
      const size = async (n: number) => {
        let out = ''
        await (await instantiate(wasm, { args: [String(n), String(w)], write: (s) => (out += s) })).run()
        assert.equal(out, sum(n, w) + '\n', shapes[w])
        return memory!.buffer.byteLength
      }
      const small = await size(100_000), big = await size(400_000)
      // 30 B a call would be 9 MB more here
      assert.ok(big - small < 1 << 20, `${shapes[w]}: ${small} -> ${big} bytes`)
    }
  } finally {
    undo()
  }
})

test('WASI: each leak shape runs 400,000 times within the memory 100,000 needs', { skip: !wasmtime && 'wasmtime is not installed' }, () => {
  const f = join(dir, 'w.tin')
  writeFileSync(f, program)
  const wasm = join(dir, 'w.wasm')
  const b = spawnSync(tin, ['build', f, '--target', 'wasi', '-o', wasm], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  // 3 MiB: 100,000 calls fit in 2 MiB; a leak of 30 B a call needs 12 MB at 400,000
  const cap = ['run', '-W', `max-memory-size=${3 << 20}`, wasm]
  for (let w = 1; w <= 4; w++) {
    for (const n of [100_000, 400_000]) {
      const r = spawnSync(wasmtime!, [...cap, String(n), String(w)], { encoding: 'utf8' })
      assert.equal(r.status, 0, `${shapes[w]}, ${n} calls: ${r.stderr}`)
      assert.equal(r.stdout, sum(n, w) + '\n')
    }
  }
})

const skipNative = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !existsSync(time[0]) ? 'no /usr/bin/time' : false
test('native: max RSS is flat over 100,000 → 400,000 calls of each leak shape', { skip: skipNative }, () => {
  const f = join(dir, 'n.tin')
  writeFileSync(f, program)
  const exe = join(dir, 'n')
  const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  const rss = (n: number, w: number) => {
    const r = spawnSync(time[0], [...time.slice(1), exe, String(n), String(w)], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout, sum(n, w) + '\n')
    const m = process.platform === 'darwin' ? /(\d+)\s+maximum resident set size/.exec(r.stderr) : /Maximum resident set size \(kbytes\): (\d+)/.exec(r.stderr)
    return Number(m![1]) * (process.platform === 'darwin' ? 1 : 1024)
  }
  for (let w = 1; w <= 4; w++) {
    const small = rss(100_000, w), big = rss(400_000, w)
    assert.ok(big - small < 1 << 20, `${shapes[w]}: ${small} -> ${big} bytes`)
  }
})

test('a task awaited twice: the second await gets its own copy, not the one the first awaiter freed', async () => {
  // the first await used to move the result out; once its owner was freed, a later await copied freed memory
  const src = `fn f(i: int): string => "value {i} padded out to be long enough"
fn main() {
  let t = spawn f(7)
  if true {
    let s = await t
    print(s.len)
  }
  let junk = "overwrite {1} this block with other bytes please ok"
  let b = await t
  let u = t
  print("{b} {(await u).len} {junk.len}")
}
`
  for (const poison of [false, true]) {
    const { wasm } = compile(src, 'twice.tin', { poison })
    let out = ''
    await (await instantiate(wasm, { write: (s) => (out += s) })).run()
    assert.equal(out, '36\nvalue 7 padded out to be long enough 36 49\n', `poison ${poison}`)
  }
})
