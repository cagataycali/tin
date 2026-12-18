// Model prices for the console's cost ESTIMATE (cloud/console.ts Agents/Metrics). Anthropic API list prices, copied from
// https://platform.claude.com/docs/en/about-claude/pricing on PRICES_DATE. A deployment may call a model through another
// provider (Bedrock, an OpenAI-compatible endpoint, …) with different prices, discounts or batch rates: the console says
// "estimate" and names this date and source everywhere it shows a cost. Models not listed here show "no price".

export const PRICES_DATE = '2026-11-16'
export const PRICES_SOURCE = 'https://platform.claude.com/docs/en/about-claude/pricing'

/** USD per million tokens. cacheWrite = the 5-minute cache write price (Tin's default cache lifetime). */
export interface Price { family: string; input: number; output: number; cacheRead: number; cacheWrite: number; over100k?: Omit<Price, 'family' | 'over100k'> }

// [pattern on the model id, price]. Model ids seen in the wild: "claude-haiku-5-5", "anthropic:claude-sonnet-5-5",
// "bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0", "claude-opus-4-5-20251101".
const TABLE: [RegExp, Price][] = [
  [/fable[-_.]?5[-_.]2/, { family: 'Claude Fable 5.2', input: 8, cacheWrite: 10, cacheRead: 0.2, output: 40 }],
  [/fable[-_.]?5[-_.]1/, { family: 'Claude Fable 5.1', input: 10, cacheWrite: 12.5, cacheRead: 0.25, output: 50 }],
  [/fable[-_.]?5(?![-_.]?\d)/, { family: 'Claude Fable 5', input: 10, cacheWrite: 12.5, cacheRead: 1, output: 50 }],
  [/opus[-_.]?5[-_.]5/, { family: 'Claude Opus 5.5', input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 }],
  [/opus[-_.]?(5(?![-_.]?\d)|4[-_.][5-8])/, { family: 'Claude Opus 4.5–5', input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 }],
  [/opus[-_.]?4([-_.]1)?(?![-_.]?\d)/, { family: 'Claude Opus 4/4.1', input: 15, cacheWrite: 18.75, cacheRead: 1.5, output: 75 }],
  [/sonnet[-_.]?5[-_.]5/, { family: 'Claude Sonnet 5.5', input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 }],
  [/sonnet[-_.]?5(?![-_.]?\d)/, { family: 'Claude Sonnet 5', input: 2, cacheWrite: 2.5, cacheRead: 0.2, output: 10 }],
  [/sonnet[-_.]?4([-_.][56])?(?![-_.]?\d)/, { family: 'Claude Sonnet 4–4.6', input: 3, cacheWrite: 3.75, cacheRead: 0.3, output: 15 }],
  [/haiku[-_.]?5[-_.]5/, { family: 'Claude Haiku 5.5', input: 0.1, cacheWrite: 0.125, cacheRead: 0.01, output: 0.5, over100k: { input: 0.5, cacheWrite: 0.625, cacheRead: 0.05, output: 2.5 } }],
  [/haiku[-_.]?4[-_.]5/, { family: 'Claude Haiku 4.5', input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 }],
]

export function priceOf(model: string): Price | null {
  // drop a date and anything after it: claude-haiku-4-5-20251001-v1:0 → claude-haiku-4-5
  const m = model.toLowerCase().replace(/[-_.@]\d{8}.*$/, '')
  if (!m.includes('claude') && !/^(anthropic|bedrock):/.test(m)) return null
  for (const [re, p] of TABLE) if (re.test(m)) return p
  return null
}

/**
 * One model call's estimated cost in nano-USD (integer, so sums stay exact), or null when the model has no known price.
 * input = ALL input tokens, cached ones included (gen_ai.usage.input_tokens, as the convention and Tin's providers count it);
 * the uncached part is input − cacheRead − cacheWrite. Thinking tokens are billed as output and are inside output_tokens.
 * The >100k tier applies when the whole prompt is over 100,000 tokens.
 */
export function costNanoUsd(model: string, t: { input: number; output: number; cacheRead: number; cacheWrite: number }): number | null {
  const p0 = priceOf(model)
  if (!p0) return null
  const p = p0.over100k && t.input > 100_000 ? p0.over100k : p0
  const uncached = Math.max(0, t.input - t.cacheRead - t.cacheWrite)
  // USD per MTok = 1000 nano-USD per token
  return Math.round(1000 * (uncached * p.input + t.output * p.output + t.cacheRead * p.cacheRead + t.cacheWrite * p.cacheWrite))
}

export function fmtUsd(nano: number): string {
  const usd = nano / 1e9
  if (usd === 0) return '$0'
  if (usd < 0.0001) return '<$0.0001'
  if (usd < 1) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(2)}`
}
