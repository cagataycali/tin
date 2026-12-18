// npm run parity:nojs — every example and learn snippet with a main: `tin run` against the same program built with
// `tin build --target wasi` (wasmtime run -S http) and, with --native, as a native executable. Prints one line per
// program (same / differs / refused + the reason) and the totals. stdin is empty, no keys: agents use the mock.
import './offline-mesh.mjs' // first: no program run from here reaches a real mesh
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const tin = join(root, 'bin/tin')
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)
const native = process.argv.includes('--native')
const dir = mkdtempSync(join(tmpdir(), 'tin-parity-'))
const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]))
const files = walk(join(root, 'examples')).filter((f) => f.endsWith('.tin') && !/\.fails\.|05-claude|hello-native|\/modules\/|\/packages\//.test(f) && /fn main\(/.test(readFileSync(f, 'utf8')))
const env = { ...process.env, ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', AWS_BEARER_TOKEN_BEDROCK: '', TIN_MODEL: '' }
const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', input: '', env, timeout: 30_000 })
const tally = { same: 0, differs: 0, refused: 0, random: 0 }
for (const f of files) {
  const want = run(tin, ['run', f])
  const rel = f.slice(root.length)
  // a program whose own output changes from run to run (random numbers) is not a parity question
  const again = run(tin, ['run', f])
  if (again.stdout !== want.stdout) {
    tally.random++
    console.log(`random          ${rel}`)
    continue
  }
  const targets = [['wasi', '--target', 'wasi', join(dir, 'p.wasm')], ...(native ? [['native', '--native', null, join(dir, 'p')]] : [])]
  for (const [name, flag, val, out] of targets) {
    const b = run(tin, ['build', f, flag, ...(val ? [val] : []), '-o', out])
    if (b.status !== 0) {
      tally.refused++
      console.log(`refused  ${name.padEnd(6)} ${rel}: ${(b.stderr.split('\n').find((l) => l.trim()) ?? '').replace(/^.*?: /, '').slice(0, 110)}`)
      continue
    }
    const got = name === 'wasi' ? run(wasmtime, ['run', '-S', 'http', out]) : run(out, [])
    const ok = got.stdout === want.stdout && got.stderr === want.stderr && got.status === want.status
    tally[ok ? 'same' : 'differs']++
    if (!ok) console.log(`differs  ${name.padEnd(6)} ${rel}${got.stdout !== want.stdout ? ' (stdout)' : got.stderr !== want.stderr ? ' (stderr)' : ' (status)'}`)
  }
}
console.log(`\n${files.length} programs: ${tally.same} identical (stdout, stderr, status), ${tally.differs} differ, ${tally.refused} refused at build time, ${tally.random} print something new on every run`)
