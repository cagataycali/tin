// Can a model fix a broken program from the error message alone? Every tests/diag/*.tin goes to the model
// with the compiler's error text (from --tin, default this checkout's bin/tin) and no Tin documentation; the
// reply passes when this checkout's `tin check` accepts it and it kept most of the program (no deleting the bug).
//
//   node scripts/diag-fix-eval.mjs --model=bedrock:global.anthropic.claude-haiku-4-5-20251001-v1:0 [--tin=path/to/old/bin/tin] [--only=a,b] [--json=out.json]
//   Node 24 (as tin run). Keys come from the environment, as for any Tin agent.
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { nodeModels } from '../src/providers.ts'

const root = join(import.meta.dirname, '..')
const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d
const model = arg('model', 'bedrock:global.anthropic.claude-haiku-4-5-20251001-v1:0')
const errTin = arg('tin', join(root, 'bin/tin'))
const only = arg('only', '')?.split(',').filter(Boolean)
const conc = Number(arg('concurrency', '4'))
const m = nodeModels((n) => process.env[n])(model)
if (!m) throw new Error(`no provider for ${model}`)
const tmp = mkdtempSync(join(tmpdir(), 'tin-diagfix-'))
const SYSTEM = 'You fix programs written in Tin, a small statically typed language you have not seen before. You know only what the compiler error says. Change as little as possible. Reply with the whole corrected program in one ```tin code block, nothing else.'
const files = readdirSync(join(root, 'tests/diag')).filter((f) => f.endsWith('.tin') && (!only.length || only.includes(f.replace(/\.tin$/, '')))).sort()

async function one(f) {
  const src = readFileSync(join(root, 'tests/diag', f), 'utf8')
  const err = spawnSync(errTin, ['check', join('tests/diag', f)], { cwd: root, encoding: 'utf8' }).stderr.trim()
  const ask = `This Tin program does not compile:\n\`\`\`tin\n${src}\`\`\`\nThe compiler says:\n\`\`\`\n${err}\n\`\`\``
  let text = ''
  try {
    const res = await m.chat({ model: m.model, system: SYSTEM, messages: [{ role: 'user', content: [{ type: 'text', text: ask }] }], tools: [], maxTokens: 1500 })
    text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('')
  } catch (e) { return { f, ok: false, why: 'model error: ' + String(e?.message ?? e).slice(0, 120) } }
  const code = (text.match(/```(?:tin)?\n([\s\S]*?)```/) ?? [, text])[1]
  if (code.replace(/\s/g, '').length < src.replace(/\s/g, '').length * 0.6) return { f, ok: false, why: 'deleted most of the program', code }
  const p = join(tmp, f)
  writeFileSync(p, code)
  const r = spawnSync(join(root, 'bin/tin'), ['check', p], { cwd: root, encoding: 'utf8' })
  return { f, ok: r.status === 0, why: r.status === 0 ? '' : r.stderr.split('\n')[0], code }
}
const out = []
for (let i = 0; i < files.length; i += conc) out.push(...(await Promise.all(files.slice(i, i + conc).map(one))))
for (const r of out) console.log(`${r.ok ? 'fixed ' : 'FAILED'} ${r.f.padEnd(30)} ${r.why}`)
const n = out.filter((r) => r.ok).length
console.log(`\ndiag fix eval: ${model}, errors from ${errTin === join(root, 'bin/tin') ? 'this checkout' : errTin}: ${n}/${out.length} fixed from the error alone`)
const j = arg('json', ''); if (j) writeFileSync(j, JSON.stringify({ model, errTin, date: new Date().toISOString(), fixed: n, total: out.length, results: out }, null, 2))
