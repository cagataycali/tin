// Should Tin's `int` be 64-bit? Each program is written twice: with `int` (32-bit today) and
// with `i64` (what a 64-bit int would compile to). Same algorithm, same output.
//   node bench/experiments/int-width/run.mjs [--n=7]
// Prints the in-process median (ms, from bench/tin-run.mjs) and peak RSS (MB) for each.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const here = import.meta.dirname
const root = join(here, '..', '..', '..')
const n = Number(process.argv.find((a) => a.startsWith('--n='))?.slice(4) ?? 7)
const out = mkdtempSync(join(tmpdir(), 'tin-int-width-'))
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const timeFlag = process.platform === 'darwin' ? '-l' : '-v'

for (const prog of ['fib', 'sort', 'loop']) {
  const row = {}
  for (const w of ['32', '64']) {
    const wasm = join(out, `${prog}${w}.wasm`)
    execFileSync(process.execPath, [join(root, 'bin/tin'), 'build', join(here, `${prog}${w}.tin`), '-o', wasm], { stdio: 'ignore' })
    const ms = []
    const rss = []
    let stdout = ''
    for (let i = 0; i < n; i++) {
      const r = spawnSync('/usr/bin/time', [timeFlag, process.execPath, join(root, 'bench/tin-run.mjs'), wasm], { encoding: 'utf8' })
      stdout = r.stdout
      ms.push(Number(/__inproc_ms=([\d.]+)/.exec(r.stderr)[1]))
      const m = /(\d+)\s+maximum resident set size/.exec(r.stderr) ?? /Maximum resident set size \(kbytes\): (\d+)/.exec(r.stderr)
      rss.push(process.platform === 'darwin' ? Number(m[1]) / 1048576 : Number(m[1]) / 1024)
    }
    row[w] = { ms: median(ms), rss: Math.max(...rss), stdout: stdout.trim() }
  }
  if (row['32'].stdout !== row['64'].stdout) throw new Error(`${prog}: the two versions print different things`)
  const pct = (a, b) => `${b >= a ? '+' : ''}${(((b - a) / a) * 100).toFixed(1)}%`
  console.log(`${prog.padEnd(5)} int ${row['32'].ms.toFixed(1)} ms ${row['32'].rss.toFixed(1)} MB | i64 ${row['64'].ms.toFixed(1)} ms ${row['64'].rss.toFixed(1)} MB | time ${pct(row['32'].ms, row['64'].ms)}, rss ${pct(row['32'].rss, row['64'].rss)}`)
}
