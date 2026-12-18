// bench/llm/run.mjs — can a model write Tin? 100 small stdin→stdout tasks, solved in Tin and in Python.
//
//   node bench/llm/run.mjs --models=bedrock:…,ollama:qwen3:4b [--langs=tin,python] [--only=id,id] [--limit=N]
//                          [--rounds=3] [--concurrency=4] [--out=bench/llm/results/<date>-<model>.json]
//
// Per task × language × model: round 0 asks for a program; it is graded on every test (pass@1).
// If it fails to COMPILE or crashes at run time, the error text (tin check / Python traceback) goes back
// to the model, up to --rounds more times ("pass after compiler feedback"). Wrong output alone is never
// fed back: that would be test feedback, a different measurement. Needs Node ≥ 24 (JSPI) for `tin run`.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { nodeModels } from '../../src/providers.ts'
import { HERE, ROOT, extractCode, grade, sh, clip } from './lib.mjs'
import { machineLabel } from '../machine.mjs'
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d }
const models = arg('models', '').split(',').filter(Boolean)
const langs = arg('langs', 'tin,python').split(',')
const only = arg('only', '') ? new Set(arg('only').split(',')) : null
const limit = Number(arg('limit', '1000'))
const ROUNDS = Number(arg('rounds', '3'))
const CONC = Number(arg('concurrency', '4'))
const MAXTOK = Number(arg('max-tokens', '4096'))
if (!models.length) { console.error('usage: node bench/llm/run.mjs --models=a,b [--langs=tin,python]'); process.exit(2) }

const bench = JSON.parse(readFileSync(join(HERE, 'tasks.json'), 'utf8'))
const tasks = bench.tasks.filter((t) => !only || only.has(t.id)).slice(0, limit)
const CTX = arg('context', 'tin') // tin = the published docs only; tin+io = plus context/io-note.md
const CONTEXT = { tin: readFileSync(join(HERE, 'context', 'tin.md'), 'utf8') + (CTX === 'tin+io' ? '\n\n' + readFileSync(join(HERE, 'context', 'io-note.md'), 'utf8') : '') }
const resolve = nodeModels((n) => process.env[n])

const SYSTEM = {
  tin: `You write programs in Tin, a small statically typed language. You have probably not seen Tin before: use only what the reference below shows. Reply with one complete program in a single \`\`\`tin code block (fn main() { ... }), nothing else.\n\n<tin-reference>\n${CONTEXT.tin}\n</tin-reference>`,
  python: 'You write Python 3 programs. Reply with one complete program in a single ```python code block, nothing else.',
}
const ask = (t, lang) => `Task: ${t.prompt}\n\nThe program reads its input from standard input and prints its output to standard output, exactly as specified, with nothing extra. Example:\ninput:\n${t.tests[0].stdin}output:\n${t.tests[0].stdout}`

async function solve(modelName, task, lang) {
  const m = resolve(modelName)
  if (!m) throw new Error(`no provider for ${modelName}`)
  const messages = [{ role: 'user', content: [{ type: 'text', text: ask(task, lang) }] }]
  const rounds = []
  let tokens = { in: 0, out: 0 }
  for (let round = 0; round <= ROUNDS; round++) {
    const t0 = Date.now()
    let res
    let err = null
    // an empty reply (0 output tokens: a provider hiccup, seen once on Bedrock) is retried twice, then recorded as a model error
    for (let tries = 0; tries < 3; tries++) {
      try { res = await m.chat({ model: m.model, system: SYSTEM[lang], messages, tools: [], maxTokens: MAXTOK }); err = null } catch (e) { err = clip(String(e?.message ?? e), 400); res = null }
      if (res && res.content.some((b) => b.type === 'text' && b.text.trim())) break
      err ??= `empty reply (stop: ${res?.stop}${res?.detail ? ', ' + res.detail : ''})`
    }
    if (err) { rounds.push({ round, stage: 'model-error', error: err }); break }
    tokens.in += res.inputTokens ?? 0; tokens.out += res.outputTokens ?? 0
    const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('')
    const code = extractCode(text, lang)
    const g = grade(task, lang, code)
    rounds.push({ round, stage: g.stage, passed: g.passed, total: g.total, ms: Date.now() - t0, code, feedback: g.feedback })
    if (g.stage === 'pass' || !g.feedback) break
    messages.push({ role: 'assistant', content: [{ type: 'text', text }] })
    messages.push({ role: 'user', content: [{ type: 'text', text: `That program failed ${g.stage === 'compile' ? 'to compile' : 'at run time'}:\n${g.feedback}\nReply with the whole corrected program in one code block.` }] })
  }
  const pass1 = rounds[0]?.stage === 'pass'
  const passFb = rounds.some((r) => r.stage === 'pass')
  return { task: task.id, lang, model: modelName, pass1, passFb, rounds: rounds.length, final: rounds.at(-1)?.stage, tokens, log: rounds }
}

async function pool(items, n, fn) { const out = []; let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k) } })); return out }

const stamp = new Date().toISOString().replace(/:\d\d\.\d+Z$/, 'Z').replace(/:/g, '')
const git = sh('git', ['rev-parse', '--short', 'HEAD'], '', 5000, ROOT).out.trim()
for (const model of models) {
  const jobs = tasks.flatMap((t) => langs.map((l) => [t, l]))
  let done = 0
  const results = await pool(jobs, CONC, async ([t, l]) => {
    const r = await solve(model, t, l)
    done++; process.stderr.write(`\r${model} ${done}/${jobs.length} ${t.id}/${l} ${r.passFb ? '✓' : '✗'}${r.pass1 ? '' : r.passFb ? ' (fb)' : ''}      `)
    return r
  })
  process.stderr.write('\n')
  const summary = {}
  for (const l of langs) {
    const rs = results.filter((r) => r.lang === l)
    summary[l] = { n: rs.length, pass1: rs.filter((r) => r.pass1).length, passFb: rs.filter((r) => r.passFb).length, compileFail0: rs.filter((r) => r.log[0]?.stage === 'compile').length, modelErrors: rs.filter((r) => r.final === 'model-error').length, tokensOut: rs.reduce((a, r) => a + r.tokens.out, 0) }
  }
  const out = arg('out', join(HERE, 'results', `${stamp}-${CTX === 'tin' ? '' : CTX.replace('+', '_') + '-'}${model.replace(/[^a-zA-Z0-9.-]+/g, '_')}.json`))
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, JSON.stringify({ date: new Date().toISOString(), host: machineLabel(), git, model, rounds: ROUNDS, tasks: tasks.length, context: CTX, summary, results }, null, 1))
  console.log(model, JSON.stringify(summary), '→', out)
}
