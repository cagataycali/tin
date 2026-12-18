// Live smoke test: one small agent program against every provider that is set up here.
// Opt in only: `npm run smoke:providers`. Never part of `npm test`; costs a few tokens each.
//
// A provider runs when its key variable is set, or (local ones) when its server answers.
// Override a provider's model with TIN_SMOKE_<PREFIX>_MODEL, e.g. TIN_SMOKE_OLLAMA_MODEL=qwen3:4b.
// Run only some: npm run smoke:providers -- openai gemini

import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { nodeModels } from '../src/providers.ts'
import { providerInfo } from '../src/provider-info.ts'
import { ollamaUrl } from '../src/ollama-provider.ts'
import { llamacppBase } from '../src/llamacpp-provider.ts'

const only = process.argv.slice(2)
const env = (n) => process.env[n]

const src = (model) => `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Calc {
  model: "${model}"
  system: "You are a calculator. Use the add tool, then answer with the number only."
  tools: [add]
  maxTurns: 4
}
fn main() {
  print(Calc("What is 2 + 3? Use the add tool."))
}
`

const reachable = async (url) => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1500) })
    return r.status < 500
  } catch {
    return false
  }
}
const localUrl = {
  ollama: () => ollamaUrl(env('OLLAMA_HOST')) + '/api/tags',
  llamacpp: () => llamacppBase(env('LLAMACPP_BASE_URL')) + '/models',
  litellm: () => (env('LITELLM_BASE_URL') || 'http://localhost:4000').replace(/\/+$/, '') + '/health/liveliness',
}

const rows = []
let failed = 0
for (const p of providerInfo) {
  if (only.length && !only.includes(p.prefix)) continue
  const model = env(`TIN_SMOKE_${p.prefix.toUpperCase().replace(/-/g, '_')}_MODEL`) || p.example
  const keyed = p.env.some((v) => /KEY|TOKEN/.test(v) && env(v))
  const up = p.local ? await reachable(localUrl[p.prefix]()) : false
  if (!keyed && !up) {
    rows.push([p.prefix, model, 'skip', p.local ? 'no server answering' : `no ${p.env[0]}`])
    continue
  }
  const t0 = performance.now()
  let out = ''
  try {
    const program = await instantiate(compile(src(model), 'smoke.tin').wasm, { write: (t) => (out += t), env, models: nodeModels(env) })
    await program.run()
    const ok = /\b5\b/.test(out)
    if (!ok) failed++
    rows.push([p.prefix, model, ok ? 'pass' : 'FAIL', `${Math.round(performance.now() - t0)} ms: ${out.trim().slice(0, 80)}`])
  } catch (e) {
    failed++
    rows.push([p.prefix, model, 'FAIL', String(e?.message ?? e).slice(0, 160)])
  }
}
const w = [0, 1, 2].map((i) => Math.max(...rows.map((r) => r[i].length)))
for (const r of rows) console.log(`${r[0].padEnd(w[0])}  ${r[1].padEnd(w[1])}  ${r[2].padEnd(w[2])}  ${r[3]}`)
const ran = rows.filter((r) => r[2] !== 'skip').length
console.log(`\n${ran} ran, ${rows.length - ran} skipped, ${failed} failed`)
process.exit(failed ? 1 : 0)
