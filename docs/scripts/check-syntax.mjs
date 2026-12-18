// Every syntax-comparison snippet on the landing must actually run in its language and print the same
// text as syntax/<topic>/out.txt. Python and JavaScript run from source, Rust is compiled with rustc,
// Tin goes through bin/tin. Agent topics get syntax/_prelude/agent.* prepended (an offline model stand-in).
// Runs inside `npm run build`. SKIP_RUST=1 skips Rust only when rustc is missing, and says so loudly.
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'

const dir = new URL('../syntax/', import.meta.url).pathname
const tin = new URL('../../bin/tin', import.meta.url).pathname
const topics = JSON.parse(readFileSync(dir + 'topics.json', 'utf8'))
const tmp = mkdtempSync(join(tmpdir(), 'tin-syntax-'))
const env = { ...process.env, PATH: `${homedir()}/.cargo/bin:${process.env.PATH}` }
const hasRust = spawnSync('rustc', ['--version'], { env }).status === 0
if (!hasRust && process.env.SKIP_RUST !== '1') { console.error('check-syntax: rustc not found (install rustup, or SKIP_RUST=1 to skip Rust only)'); process.exit(1) }

const src = (t, ext) => {
  const body = readFileSync(`${dir}${t}/main.${ext}`, 'utf8')
  return /^(agent|guarded)$/.test(t) && ext !== 'tin' ? readFileSync(`${dir}_prelude/agent.${ext}`, 'utf8') + '\n' + body : body
}
const run = (cmd, args, input) => {
  const r = spawnSync(cmd, args, { input, env, encoding: 'utf8', timeout: 60000 })
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited ${r.status}\n${r.stderr}`)
  return r.stdout
}
const bad = []
let n = 0
for (const { id } of topics) {
  const want = readFileSync(`${dir}${id}/out.txt`, 'utf8')
  const got = {
    tin: () => run(tin, ['run', `${dir}${id}/main.tin`, '--yes']),
    py: () => run('python3', ['-'], src(id, 'py')),
    js: () => run(process.execPath, ['--input-type=module'], src(id, 'js')),
    rs: () => {
      if (!hasRust) return null
      const f = join(tmp, `${id}.rs`), exe = join(tmp, id)
      writeFileSync(f, src(id, 'rs'))
      run('rustc', ['--edition', '2021', '-O', '-o', exe, f])
      return run(exe, [])
    },
  }
  for (const [lang, f] of Object.entries(got)) {
    try {
      const out = f()
      if (out === null) continue
      n++
      if (out !== want) bad.push(`${id}/main.${lang}: output differs\n--- want\n${want}--- got\n${out}`)
    } catch (e) { bad.push(`${id}/main.${lang}: ${e.message}`) }
  }
}
if (bad.length) { console.error(`check-syntax: ${bad.length} failing\n` + bad.join('\n')); process.exit(1) }
console.log(`check-syntax: ${n} snippets in ${topics.length} topics ran and printed the expected output${hasRust ? '' : ' (RUST SKIPPED: rustc missing)'}`)
