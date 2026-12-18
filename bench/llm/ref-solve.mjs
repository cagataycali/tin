// bench/llm/ref-solve.mjs — reference Tin solutions: proof that every task is solvable in Tin.
// Not part of the measurement. A strong model gets the task plus the FULL test feedback (wrong output too)
// for up to --rounds rounds; a program that passes every test is saved to ref-tin/<id>.tin.
// Hand-written or hand-fixed solutions go in the same place; `--check` re-grades everything in ref-tin/.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { nodeModels } from '../../src/providers.ts'
import { HERE, extractCode, grade } from './lib.mjs'

const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d }
const bench = JSON.parse(readFileSync(join(HERE, 'tasks.json'), 'utf8'))
const DIR = join(HERE, 'ref-tin'); mkdirSync(DIR, { recursive: true })
if (process.argv.includes('--check')) {
  let ok = 0, bad = []
  for (const t of bench.tasks) {
    const f = join(DIR, `${t.id}.tin`)
    if (!existsSync(f)) { bad.push(`${t.id}: missing`); continue }
    const g = grade(t, 'tin', readFileSync(f, 'utf8'))
    g.stage === 'pass' ? ok++ : bad.push(`${t.id}: ${g.stage} ${g.passed}/${g.total}`)
  }
  console.log(`${ok}/${bench.tasks.length} Tin reference solutions pass every test`); for (const b of bad) console.log('  ', b)
  process.exit(bad.length ? 1 : 0)
}
const model = arg('model', 'bedrock:global.anthropic.claude-opus-4-5-20251101-v1:0')
const m = nodeModels((n) => process.env[n])(model)
const ROUNDS = Number(arg('rounds', '6'))
const SYSTEM = `You write programs in Tin. Use only what the reference shows. Reply with one complete program in a single \`\`\`tin block.\n\n<tin-reference>\n${readFileSync(join(HERE, 'context', 'tin.md'), 'utf8')}\n</tin-reference>`
const todo = bench.tasks.filter((t) => !existsSync(join(DIR, `${t.id}.tin`)))
let i = 0, solved = 0
await Promise.all(Array.from({ length: Number(arg('concurrency', '4')) }, async () => {
  while (i < todo.length) {
    const t = todo[i++]
    const messages = [{ role: 'user', content: [{ type: 'text', text: `Task: ${t.prompt}\nRead standard input, print exactly the output.\nExample input:\n${t.tests[0].stdin}output:\n${t.tests[0].stdout}` }] }]
    for (let r = 0; r < ROUNDS; r++) {
      let res; try { res = await m.chat({ model: m.model, system: SYSTEM, messages, tools: [], maxTokens: 4096 }) } catch (e) { console.error(t.id, String(e).slice(0, 200)); break }
      const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('')
      const code = extractCode(text, 'tin'); const g = grade(t, 'tin', code)
      if (g.stage === 'pass') { writeFileSync(join(DIR, `${t.id}.tin`), code); solved++; console.error(`✓ ${t.id} (round ${r})`); break }
      messages.push({ role: 'assistant', content: [{ type: 'text', text }] })
      messages.push({ role: 'user', content: [{ type: 'text', text: `It failed (${g.stage}, ${g.passed}/${g.total} tests):\n${g.feedback ?? g.wrong}\nReply with the whole corrected program.` }] })
      if (r === ROUNDS - 1) console.error(`✗ ${t.id}: ${g.stage}`)
    }
  }
}))
console.log(`solved ${solved}/${todo.length}; ${readdirSync(DIR).length} in ref-tin/`)
