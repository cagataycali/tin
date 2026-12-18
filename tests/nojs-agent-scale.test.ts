// A native agent's cost per question must not grow with the conversation, nor leak: the
// conversation stays in Tin memory between questions (wasi-shim/src/agents.rs agent_conv), and every temporary the
// agent runtime makes is freed. Checked on the native build with the mock model.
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
const dir = mkdtempSync(join(tmpdir(), 'tin-agent-scale-'))
const time = process.platform === 'darwin' ? ['/usr/bin/time', '-l'] : ['/usr/bin/time', '-v']
const skip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !existsSync(time[0]) ? 'no /usr/bin/time' : false

function build(name: string, src: string): string {
  const f = join(dir, name + '.tin')
  writeFileSync(f, src)
  const exe = join(dir, name)
  const b = spawnSync(tin, ['build', f, '--native', '-o', exe], { encoding: 'utf8' })
  assert.equal(b.status, 0, b.stderr)
  return exe
}

/** Peak RSS in bytes and wall seconds of one run. */
function measure(exe: string, n: number): { rss: number; secs: number; out: string } {
  const t0 = process.hrtime.bigint()
  const r = spawnSync(time[0], [...time.slice(1), exe, String(n)], { encoding: 'utf8' })
  const secs = Number(process.hrtime.bigint() - t0) / 1e9
  assert.equal(r.status, 0, r.stderr)
  const m = process.platform === 'darwin' ? /(\d+)\s+maximum resident set size/.exec(r.stderr) : /Maximum resident set size \(kbytes\): (\d+)/.exec(r.stderr)
  const rss = Number(m![1]) * (process.platform === 'darwin' ? 1 : 1024)
  return { rss, secs, out: r.stdout }
}

test('a native agent asked 16,000 and 64,000 times (with reset) uses the same memory', { skip }, () => {
  const exe = build('reset', `agent Echo { model: "mock" }
fn main() {
  var t = 0
  for i in 0..parseInt(args()[0]).or(1) {
    t += Echo("hi {i}").len
    Echo.reset()
  }
  print("{t}")
}
`)
  const small = measure(exe, 16000), big = measure(exe, 64000)
  // before the fix: about 4 KB a question, +190 MB here; allow 1 MB of noise
  assert.ok(big.rss - small.rss < 1 << 20, `${small.rss} -> ${big.rss} bytes`)
})

test('a native agent keeping its history: 2,000 questions cost less than 6x 500 (was 22x and 100x slower than tin run)', { skip }, () => {
  const exe = build('history', `agent Echo { model: "mock" }
fn main() {
  var t = 0
  for i in 0..parseInt(args()[0]).or(1) { t += Echo("hi {i}").len }
  print("{t} {Echo.turns()}")
}
`)
  const best = (n: number) => Math.min(...[0, 1, 2].map(() => measure(exe, n).secs))
  const a = best(500), b = best(2000)
  assert.ok(b < 6 * a + 0.05, `500: ${a.toFixed(3)} s, 2000: ${b.toFixed(3)} s`)
  assert.equal(measure(exe, 2000).out, '24890 2000\n')
})
