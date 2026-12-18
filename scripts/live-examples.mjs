// Live sweep of the agent examples: every agent program in examples/agents and the agent
// chapters of /learn (15–28), run with a real model instead of `mock`. Opt in only:
// `npm run test:live:examples -- --model <provider:model>` (or TIN_LIVE_MODEL). No model: skip.
//
// Each `model: "..."` becomes the live model, the file runs through `tin run`
// (with its `// run:` flags, minus --replay), and it passes when it exits 0 with output and
// no `mock:` text. Outputs differ from the .out files on purpose: a real model words things its way.
// Files meant to fail (.fails/.panics), tapes (--replay), tests, tool and capability listings are skipped.

import './offline-mesh.mjs' // first: no program run from here reaches a real mesh
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'

const argv = process.argv.slice(2)
const mi = argv.indexOf('--model')
const model = mi >= 0 ? argv[mi + 1] : process.env.TIN_LIVE_MODEL
const only = argv.filter((a, i) => a !== '--model' && i !== mi + 1)
if (!model) {
  console.log('test:live:examples: no --model / TIN_LIVE_MODEL; skipping')
  process.exit(0)
}
const root = new URL('..', import.meta.url).pathname
const secrets = Object.entries(process.env).filter(([k, v]) => /KEY|TOKEN|SECRET/.test(k) && v && v.length > 8).map(([, v]) => v)
const scrub = (s) => secrets.reduce((t, v) => t.split(v).join('***'), String(s))

const files = []
for (const f of readdirSync(join(root, 'examples/agents'))) if (f.endsWith('.tin')) files.push(join('examples/agents', f))
for (const d of readdirSync(join(root, 'examples/learn')).filter((d) => /^(1[5-9]|2[0-8])-/.test(d)).sort())
  for (const f of readdirSync(join(root, 'examples/learn', d)).sort()) if (f.endsWith('.tin')) files.push(join('examples/learn', d, f))

let failed = 0, ran = 0, skipped = 0
for (const rel of files) {
  if (only.length && !only.some((o) => rel.includes(o))) continue
  const src = readFileSync(join(root, rel), 'utf8')
  const flags = (/^\/\/ run: (.*)$/m.exec(src)?.[1] ?? '').split(/\s+/).filter(Boolean)
  if (/\.(fails|panics|test|tools|caps)\.tin$/.test(rel) || flags.includes('--replay') || !/\bagent\b/.test(src)) {
    skipped++
    continue
  }
  // every model choice becomes the live model
  const live = src.replace(/\bmodel:\s*"[^"]*"/g, `model: "${model}"`)
  const tmp = join(root, dirname(rel), `.live-${basename(rel)}`)
  writeFileSync(tmp, live)
  const t0 = performance.now()
  let out = '', ok = false, why = ''
  try {
    out = execFileSync(process.execPath, [join(root, 'bin/tin'), 'run', tmp, ...flags.filter((f) => f !== '--trace')], { env: { ...process.env, TIN_MODEL: model }, encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'] })
    ok = out.trim().length > 0 && !/\bmock:/.test(out)
    why = ok ? '' : 'no output, or mock output'
  } catch (e) {
    out = String(e.stdout ?? '')
    why = String(e.stderr || e.message).trim().split('\n').slice(-2).join(' ')
  } finally {
    rmSync(tmp, { force: true })
  }
  ran++
  if (!ok) failed++
  console.log(`${ok ? 'pass' : 'FAIL'} ${rel} ${Math.round(performance.now() - t0)} ms${ok ? '' : '  ' + scrub(why).slice(0, 220)}`)
  if (process.env.TIN_LIVE_VERBOSE) console.log(scrub(out).replace(/^/gm, '    '))
}
console.log(`\n${ran} ran, ${skipped} skipped, ${failed} failed (model ${model})`)
process.exit(failed ? 1 : 0)
