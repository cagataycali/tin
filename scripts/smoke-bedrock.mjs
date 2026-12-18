// Live smoke test for the Bedrock provider. Opt in only: `npm run smoke:bedrock`.
// Runs only when AWS_BEARER_TOKEN_BEDROCK (or AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY) is set.
// Never part of `npm test`. At most 20 model calls (enforced below), on cheap models.
// The key is never printed. Override models with TIN_SMOKE_BEDROCK_MODEL / TIN_SMOKE_BEDROCK_NOVA.

import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { nodeModels } from '../src/providers.ts'
import { bedrockChat } from '../src/bedrock-provider.ts'

const env = (n) => process.env[n]
if (!env('AWS_BEARER_TOKEN_BEDROCK') && !(env('AWS_ACCESS_KEY_ID') && env('AWS_SECRET_ACCESS_KEY'))) {
  console.log('skip: no AWS_BEARER_TOKEN_BEDROCK or access keys')
  process.exit(0)
}
const CLAUDE = env('TIN_SMOKE_BEDROCK_MODEL') || 'us.anthropic.claude-haiku-4-5-20251001-v1:0'
const NOVA = env('TIN_SMOKE_BEDROCK_NOVA') || 'us.amazon.nova-lite-v1:0'
const MAX_CALLS = 20
let calls = 0
const counted = (input, init) => {
  if (++calls > MAX_CALLS) throw new Error(`smoke: more than ${MAX_CALLS} calls`)
  return fetch(input, init)
}
const secret = [env('AWS_BEARER_TOKEN_BEDROCK'), env('AWS_SECRET_ACCESS_KEY'), env('AWS_SESSION_TOKEN')].filter(Boolean)
const scrub = (s) => secret.reduce((t, k) => t.split(k).join('***'), String(s))

const agent = (model) => `
/// Add two integers.
tool fn add(a: int, b: int): int => a + b
agent Calc {
  model: "bedrock:${model}"
  system: "You are a calculator. Use the add tool, then answer with the number only."
  tools: [add]
  maxTurns: 4
}
fn main() {
  print(Calc("What is 2 + 3? Use the add tool."))
  print(Calc.tokens())
}
`
async function run(src) {
  let out = ''
  const p = await instantiate(compile(src, 'smoke.tin').wasm, { write: (t) => (out += t), env, models: nodeModels(env, { fetch: counted }) })
  await p.run()
  return out
}

const rows = []
let failed = 0
const only = process.argv.slice(2)
async function check(name, fn) {
  if (only.length && !only.some((o) => name.includes(o))) return
  const t0 = performance.now()
  const before = calls
  try {
    const note = await fn()
    rows.push([name, 'pass', `${Math.round(performance.now() - t0)} ms, ${calls - before} call(s): ${scrub(note).slice(0, 110)}`])
  } catch (e) {
    failed++
    rows.push([name, 'FAIL', scrub(e?.message ?? e).slice(0, 200)])
  }
}
const must = (ok, msg) => {
  if (!ok) throw new Error(msg)
}

for (const model of [CLAUDE, NOVA]) {
  await check(`agent + tool, ${model}`, async () => {
    const out = await run(agent(model))
    must(/\b5\b/.test(out.split('\n')[0]), `no 5 in: ${out}`)
    return out.trim().replace(/\n/g, ' | ')
  })
}

// Prompt caching: the same long system prompt twice; the second call should read from the cache.
const usage = []
const spy = (input, init) =>
  counted(input, init).then(async (res) => {
    if (!res.ok) return res
    // tee the stream so the provider still reads it; usage comes back through the ChatResponse anyway
    return res
  })
const long = 'You are a meticulous assistant. ' + Array.from({ length: 700 }, (_, i) => `Rule ${i}: answer briefly and precisely.`).join(' ')
for (const [label, model] of [['claude', CLAUDE], ['nova', NOVA]]) {
  await check(`prompt cache, ${label}`, async () => {
    const chat = bedrockChat({ apiKey: env('AWS_BEARER_TOKEN_BEDROCK'), region: env('AWS_REGION') || env('AWS_DEFAULT_REGION'), fetch: spy })
    const req = { model, system: long, messages: [{ role: 'user', content: [{ type: 'text', text: 'Say ok.' }] }], tools: [], maxTokens: 8 }
    const raw = []
    const tap = (input, init) =>
      spy(input, init).then((res) => {
        const [a, b] = res.body.tee()
        raw.push(b)
        return new Response(a, { status: res.status, headers: res.headers })
      })
    const c2 = bedrockChat({ apiKey: env('AWS_BEARER_TOKEN_BEDROCK'), region: env('AWS_REGION') || env('AWS_DEFAULT_REGION'), fetch: tap })
    const r1 = await c2(req)
    await new Promise((r) => setTimeout(r, 1500))
    const r2 = await c2(req)
    const { eventStream } = await import('../src/event-stream.ts')
    const meta = async (s) => {
      for await (const m of eventStream(s)) if (m.headers[':event-type'] === 'metadata') return JSON.parse(new TextDecoder().decode(m.payload)).usage
    }
    const [u1, u2] = [await meta(raw[0]), await meta(raw[1])]
    usage.push([label, u1, u2])
    must((u1.cacheWriteInputTokens ?? 0) + (u1.cacheReadInputTokens ?? 0) > 0 || (u2.cacheReadInputTokens ?? 0) > 0, `no cache tokens: ${JSON.stringify([u1, u2])}`)
    // Claude reads the cache on the very next call; Nova (measured) may only write it, so for Nova a
    // write proves the cache points are accepted, and the read is reported rather than required
    if (label === 'claude') must((u2.cacheReadInputTokens ?? 0) > 0, `second call did not read the cache: ${JSON.stringify(u2)}`)
    void chat
    return `1st write ${u1.cacheWriteInputTokens ?? 0}/read ${u1.cacheReadInputTokens ?? 0}, 2nd read ${u2.cacheReadInputTokens}; tokens ${r1.inputTokens}/${r2.inputTokens}`
  })
}

await check('clear error: unknown model id', async () => {
  const e = await run(agent('not-a-real-model-v9')).catch((e) => e)
  must(e instanceof Error && /is not a Bedrock model id/.test(e.message), `got: ${e?.message ?? e}`)
  return e.message
})
await check('clear error: model id without inference profile', async () => {
  const e = await run(agent(CLAUDE.replace(/^(us|eu|apac|global)\./, ''))).catch((e) => e)
  must(e instanceof Error && /inference profile|not a Bedrock model id|no access/.test(e.message), `got: ${e?.message ?? e}`)
  return e.message
})

for (const r of rows) console.log(`${r[1].padEnd(4)}  ${r[0]}\n      ${r[2]}`)
console.log(`\n${rows.length} checks, ${failed} failed, ${calls} model call(s)`)
process.exit(failed ? 1 : 0)
