// Line-based delta minimizer: drops lines (then single statements) of a program while it still compiles and
// `tin run` still disagrees with a second leg (wasi by default — the cheapest — or native).
//   node tools/fuzz/minimize.mjs <in.tin> <out.tin> [--leg wasi|native]
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const tin = join(import.meta.dirname, '../../bin/tin')
const [, , inp, outp] = process.argv
const leg = process.argv.includes('--leg') ? process.argv[process.argv.indexOf('--leg') + 1] : 'wasi'
const dir = mkdtempSync(join(tmpdir(), 'tin-fuzzmin-'))
const run = (c, a) => { const r = spawnSync(c, a, { encoding: 'utf8', timeout: 60000, cwd: dir }); return `${r.status}\n${r.stdout}` }
function bad(src) {
  const f = join(dir, 'p.tin'); writeFileSync(f, src)
  if (spawnSync(tin, ['check', f]).status !== 0) return false
  const js = run(tin, ['run', f])
  let other
  if (leg === 'native') { run(tin, ['build', f, '--native', '-o', join(dir, 'p.exe')]); other = run(join(dir, 'p.exe'), []) }
  else { run(tin, ['build', f, '--target', 'wasi', '-o', join(dir, 'p.wasm')]); other = run('wasmtime', ['run', join(dir, 'p.wasm')]) }
  return js !== other
}
let lines = readFileSync(inp, 'utf8').split('\n')
if (!bad(lines.join('\n'))) { console.error('input does not reproduce'); process.exit(2) }
for (let chunk = Math.max(1, lines.length >> 2); chunk >= 1; chunk >>= 1) {
  for (let i = 0; i < lines.length;) {
    const cand = [...lines.slice(0, i), ...lines.slice(i + chunk)]
    if (bad(cand.join('\n'))) lines = cand; else i += chunk
  }
}
writeFileSync(outp, lines.join('\n'))
console.log(`${lines.length} lines → ${outp}`)
