// Before/after A/B of two tin checkouts (A = base, B = candidate) on bench/programs, with an A/A control.
//   node bench/experiments/ab.mjs --a=<repoA> --b=<repoB> [--only=fib,nbody] [--n=11] [--max-load=8]
// Builds each program with each checkout (--native and plain wasm for `tin run`), copies A's outputs once more (A2 =
// identical bytes) and runs A, A2, B interleaved (1 of each, then 2 of each, ...). Prints medians and B/A, A2/A.
// A result row counts only if |A2/A − 1| < 3% (the control); load1 is sampled before every round and a round above
// --max-load is redone after a pause.
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { loadavg, tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]))
const here = dirname(fileURLToPath(import.meta.url)), progs = join(here, '..', 'programs')
const A = args.a, B = args.b, N = +(args.n ?? 11), MAXL = +(args['max-load'] ?? 8)
const only = args.only?.split(',') ?? readdirSync(progs).filter((p) => !['agent', 'hello'].includes(p))
const modes = (args.modes ?? 'native,run').split(',')
const tmp = mkdtempSync(join(tmpdir(), 'tin-ab-'))
const node = process.execPath
const build = (repo, dir, out, flags) => { const r = spawnSync(node, [join(repo, 'bin', 'tin'), 'build', 'main.tin', '-o', out, ...flags], { cwd: dir, encoding: 'utf8' }); if (r.status) throw new Error(`${repo} ${dir}: ${r.stderr}`) }
const run = (cmd, a, cwd) => { const s = performance.now(); const r = spawnSync(cmd, a, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 }); return { ms: performance.now() - s, out: r.stdout, st: r.status } }
const med = (x) => { const s = [...x].sort((p, q) => p - q); return s[s.length >> 1] }
const rows = []
for (const name of only) {
  const dir = join(progs, name)
  for (const mode of modes) {
    const v = {}
    for (const [k, repo] of [['A', A], ['B', B]]) {
      const out = join(tmp, `${name}-${mode}-${k}${mode === 'run' ? '.wasm' : ''}`)
      build(repo, dir, out, mode === 'native' ? ['--native'] : [])
      v[k] = mode === 'native' ? [out, [], repo] : [node, [join(repo, 'bench', 'tin-run.mjs'), out], repo]
    }
    const a2 = v.A[0] === node ? v.A[1][1].replace(/\.wasm$/, '-2.wasm') : v.A[0] + '-2'
    copyFileSync(v.A[0] === node ? v.A[1][1] : v.A[0], a2)
    v.A2 = v.A[0] === node ? [node, [v.A[1][0], a2]] : [a2, []]
    const outs = Object.fromEntries(Object.entries(v).map(([k, [c, a]]) => [k, run(c, a, dir).out])) // warm-up
    const same = outs.A === outs.B && outs.A === outs.A2
    const t = { A: [], A2: [], B: [] }, loads = []
    for (let i = 0; i < N; i++) {
      while (loadavg()[0] > MAXL) spawnSync('sleep', ['20'])
      loads.push(loadavg()[0])
      for (const k of i % 2 ? ['B', 'A2', 'A'] : ['A', 'A2', 'B']) t[k].push(run(v[k][0], v[k][1], dir).ms)
    }
    const m = Object.fromEntries(Object.entries(t).map(([k, x]) => [k, med(x)]))
    const aa = m.A2 / m.A - 1, ba = m.B / m.A - 1
    const row = { name, mode, A: +m.A.toFixed(1), A2: +m.A2.toFixed(1), B: +m.B.toFixed(1), aa: +(aa * 100).toFixed(1), ba: +(ba * 100).toFixed(1), valid: Math.abs(aa) < 0.03, sameOutput: same, load: [Math.min(...loads), Math.max(...loads)].map((l) => +l.toFixed(1)) }
    rows.push(row); console.log(JSON.stringify(row))
  }
}
console.log('RESULT ' + JSON.stringify(rows))
