// Every diagnostic in tests/diag/*.tin through `tin check --json` (and, with --tinc <path>, tinc check):
// does each one say what went wrong (the message), why or how to fix it (a note or a fix), with a code frame?
//
//   node scripts/diag-audit.mjs [--tinc path/to/tinc] [--weak] [--md]
//   --weak   list only diagnostics with no note and no fix
//   --tinc   also compare tinc with tin: the same stderr and the same --json (fix spans included)
//   exit 1 when a case compiles (it should not) or tinc differs
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const tin = join(root, 'bin/tin')
const dir = join(root, 'tests/diag')
const ti = process.argv.indexOf('--tinc')
const tinc = ti > 0 ? process.argv[ti + 1] : undefined
const weakOnly = process.argv.includes('--weak')
const run = (cmd, args) => spawnSync(cmd, args, { cwd: root, encoding: 'utf8' })
let bad = 0, weak = 0, ok = 0, differ = 0
const rows = []
for (const f of readdirSync(dir).filter((n) => n.endsWith('.tin')).sort()) {
  const rel = join('tests/diag', f)
  const r = run(tin, ['check', rel, '--json'])
  let ds
  try { ds = JSON.parse(r.stdout || '[]') } catch { ds = null }
  const d = Array.isArray(ds) ? ds[0] : ds?.diagnostics?.[0] ?? ds
  if (r.status === 0 || !d || !d.message) { bad++; rows.push([f, 'COMPILES or no diagnostic', r.stdout.trim().slice(0, 80) + r.stderr.trim().slice(0, 80)]); continue }
  const why = (d.notes?.length ?? 0) > 0
  const fix = !!d.fix
  const grade = why || fix ? 'ok' : 'WEAK'
  if (grade === 'WEAK') weak++; else ok++
  let par = ''
  if (tinc) {
    const a = run(tin, ['check', rel]), b = run(tinc, ['check', rel])
    const norm = (s) => s.replace(/^tinc?: /gm, 'tin: ')
    if (b.status === 3) par = 'tinc: unsupported'
    else if (a.status !== b.status || norm(a.stderr) !== norm(b.stderr) || r.stdout !== run(tinc, ['check', rel, '--json']).stdout) { par = 'TINC DIFFERS'; differ++; if (process.argv.includes('--show')) console.error(`--- ${f}\n--- tin\n${a.stderr}--- tinc\n${b.stderr}`) }
    else par = 'same'
  }
  if (!weakOnly || grade === 'WEAK') rows.push([f, grade + (fix ? ' +fix' : '') + (par ? ' ' + par : ''), d.message + (why ? `  | note: ${d.notes[0]}` : '')])
}
for (const [f, g, m] of rows) console.log(`${f.padEnd(28)} ${g.padEnd(18)} ${m.slice(0, 200)}`)
console.log(`\ndiag audit: ${ok} ok, ${weak} weak (no note, no fix), ${bad} not diagnosed${tinc ? `, ${differ} differ in tinc` : ''}`)
process.exit(bad || differ ? 1 : 0)
