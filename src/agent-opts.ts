// Agent request options (`thinking: adaptive`, `headers: { ... }`, ...): checked here, then lowered to one Tin
// expression of type string — the options as JSON — that the checker passes to the `agent_opts` host import.
// The JSON is provider-neutral (the shape below); std/models/*.tin map it onto each API. Options that are constant
// fold to a string literal; anything computed (env("X"), a variable) is built at run time with the prelude's Json.
//
//   thinking        {type: "adaptive"} | {type: "enabled", budget} | {type: "between_tools"} | {type: "disabled"}
//   thinkingDisplay "summarized" | "omitted"      interleaved  bool
//   effort          "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"   (none/minimal: OpenAI; max: Anthropic, gpt-6.3-astra; a voice agent takes effort: only)
//   temperature, topP float · topK int · stop string[]
//   toolChoice      {type: "auto" | "any" | "none"} | {type: "tool", name}   (written auto | any | none | <tool name>)      parallelTools bool
//   cache           false | {ttl: "5m" | "1h"}     headers {name: string}      betas string[]
//   body            JSON merged into the request last      metadata {user_id}
//   serviceTier     "auto" | "standard_only"      speed "standard" | "fast"     inferenceGeo string
//   verbosity       "low" | "medium" | "high"      reasoningSummary "auto" | "concise" | "detailed"   (OpenAI)

import type { AgentOpt, Expr, OptValue } from './ast.ts'
import { TinError, type Span } from './errors.ts'
import { SERVER_OPTS, lowerServerOpts, rawToolCaps } from './server-tools.ts'
import { ANTHROPIC_MODELS, type ModelLimits } from './anthropic-models.ts'

export type J = null | boolean | number | string | J[] | { [k: string]: J }
/** a value known at compile time, or an expression of type Json */
export type V = { c: J } | { e: Expr }

export interface OptContext {
  /** the agent's tool names (for toolChoice: tool(name)) */
  tools: string[]
  /** the model, when it is a string literal */
  model?: string
  /** compiling for a host without JS (WASI, native) */
  noJs?: boolean
  /** filled in: what the model can do through server tools / MCP servers (net.fetch, code), for `tin caps` */
  caps?: string[]
  /** filled in: the tool fns that answer Anthropic-defined client tools (clientTools:) */
  clientFns?: { fn: string; tool: string; name: string; span: Span }[]
  /** filled in: the names the model sees for the server tools (serverTools:) */
  serverNames?: { name: string; option: string; span: Span }[]
}

export const fail = (msg: string, span: Span, notes: string[] = []): never => {
  throw new TinError(msg, { s: span.s, e: span.e }, notes)
}

const WORDS: Record<string, string[]> = {
  thinking: ['adaptive', 'betweenTools', 'off', 'budget(tokens)'],
  thinkingDisplay: ['summarized', 'omitted'],
  effort: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  toolChoice: ['auto', 'any', 'none', 'a tool name'],
  serviceTier: ['auto', 'standardOnly'],
  speed: ['standard', 'fast'],
  verbosity: ['low', 'medium', 'high'],
  reasoningSummary: ['auto', 'concise', 'detailed'],
  cache: ['auto', 'off', 'server', '{ ttl: 5min | 1h, server: true }'],
  output: ['json', 'tool'],
}

function word(o: AgentOpt): string | undefined {
  return o.value.k === 'expr' && o.value.e.k === 'ident' ? o.value.e.name : undefined
}

function expect(o: AgentOpt, words: string[]): string {
  const w = word(o)
  if (w === undefined || !words.includes(w)) {
    // "low" for low: the word is right, the quotes are not
    const q = o.value.k === 'expr' ? literal(o.value.e) : undefined
    if (typeof q === 'string' && words.includes(q)) {
      const span = valueSpan(o.value)
      throw new TinError(`${o.key}: ${q} is a word here, not a string`, { s: span.s, e: span.e }, [`write it without quotes: ${o.key}: ${q}`], { span: { s: span.s, e: span.e }, text: q, label: `write ${q} without quotes` })
    }
    fail(`${o.key}: expected ${WORDS[o.key].join(', ')}`, valueSpan(o.value), [])
  }
  return w!
}

export function valueSpan(v: OptValue): Span {
  return v.k === 'expr' ? v.e.span : v.span
}

const sp = (e: Expr) => e.span
const ident = (name: string, span: Span): Expr => ({ k: 'ident', name, span })
/** A call the compiler writes: always the standard library's \`name\`, whatever the program declares (checker.ts libCall). */
export const call = (name: string, args: Expr[], span: Span): Expr => ({ k: 'call', callee: ident('lib::' + name, span), args, span })
export const str = (s: string, span: Span): Expr => ({ k: 'str', parts: [s], span })

/** a V as an expression of type Json */
export function toExpr(v: V, span: Span): Expr {
  if ('e' in v) return v.e
  const c = v.c
  if (c === null) return ident('lib::Null', span)
  if (typeof c === 'boolean') return call('Bool', [{ k: 'bool', v: c, span }], span)
  if (typeof c === 'number') return call('Num', [{ k: 'float', v: c, span }], span)
  if (typeof c === 'string') return call('Str', [str(c, span)], span)
  if (Array.isArray(c)) return call('Arr', [{ k: 'array', items: c.map((x) => toExpr({ c: x }, span)), span }], span)
  return obj(Object.entries(c).map(([k, x]) => [k, { c: x }] as [string, V]), span)
}

function obj(entries: [string, V][], span: Span): Expr {
  return call('Obj', [{ k: 'array', items: entries.map(([k, v]) => ({ k: 'tuple', items: [str(k, span), toExpr(v, span)], span }) as Expr), span }], span)
}

export function combine(entries: [string, V][], span: Span): V {
  if (entries.every(([, v]) => 'c' in v)) return { c: Object.fromEntries(entries.map(([k, v]) => [k, (v as { c: J }).c])) }
  return { e: obj(entries, span) }
}

/** A plain literal as JSON, or undefined when the expression must run. */
export function literal(e: Expr): J | undefined {
  if (e.k === 'str' && e.parts.every((p) => typeof p === 'string')) return (e.parts as string[]).join('')
  if (e.k === 'int' || e.k === 'float') return e.v
  if (e.k === 'unary' && e.op === '-' && (e.e.k === 'int' || e.e.k === 'float')) return -e.e.v
  if (e.k === 'bool') return e.v
  if (e.k === 'array') {
    const xs = e.items.map(literal)
    return xs.every((x) => x !== undefined) ? (xs as J[]) : undefined
  }
  return undefined
}

export function strV(e: Expr): V {
  const l = literal(e)
  if (l !== undefined) {
    if (typeof l !== 'string') fail('expected a string', e.span)
    return { c: l }
  }
  return { e: call('Str', [e], e.span) }
}

export function numV(o: AgentOpt, int = false): V {
  if (o.value.k !== 'expr') return fail(`${o.key}: expected a number`, o.value.span)
  const e = o.value.e
  const l = literal(e)
  if (l !== undefined) {
    if (typeof l !== 'number' || (int && !Number.isInteger(l))) fail(`${o.key}: expected ${int ? 'an int' : 'a number'}`, e.span)
    return { c: l }
  }
  return { e: call('Num', [int ? call('float', [e], e.span) : e], e.span) }
}

export function boolV(o: AgentOpt): V {
  if (o.value.k !== 'expr') return fail(`${o.key}: expected true or false`, o.value.span)
  const l = literal(o.value.e)
  if (l !== undefined) {
    if (typeof l !== 'boolean') fail(`${o.key}: expected true or false`, o.value.e.span)
    return { c: l }
  }
  return { e: call('Bool', [o.value.e], o.value.e.span) }
}

/** string[]: a literal array, or any expression of type string[] */
export function strsV(o: AgentOpt): V {
  if (o.value.k !== 'expr') return fail(`${o.key}: expected a list of strings, e.g. ["a", "b"]`, o.value.span)
  const e = o.value.e
  if (e.k === 'array') {
    const items = e.items.map(strV)
    if (items.every((v) => 'c' in v)) return { c: items.map((v) => (v as { c: J }).c) }
    return { e: call('Arr', [{ k: 'array', items: items.map((v, i) => toExpr(v, e.items[i].span)), span: e.span }], e.span) }
  }
  if (literal(e) !== undefined) fail(`${o.key}: expected a list of strings, e.g. ["a", "b"]`, e.span)
  const p = { name: '__s', type: { k: 'name' as const, name: 'string', args: [], span: e.span }, span: e.span }
  return { e: call('Arr', [call('map', [e, { k: 'lambda', params: [p], body: call('Str', [ident('__s', e.span)], e.span), span: e.span }], e.span)], e.span) }
}

/** `{ key: value }` for headers/metadata: string values */
function strMap(o: AgentOpt, check?: (key: string, span: Span) => void): V {
  if (o.value.k !== 'obj') return fail(`${o.key}: expected { "name": value, ... }`, o.value.e.span, [`e.g. ${o.key}: { "x-trace": env("TRACE") }`])
  const seen = new Set<string>()
  const entries: [string, V][] = []
  for (const en of o.value.entries) {
    check?.(en.key, en.span)
    const k = o.key === 'headers' ? en.key.toLowerCase() : en.key
    if (seen.has(k)) fail(`${o.key}: '${en.key}' is given twice`, en.span)
    seen.add(k)
    if (en.value.k !== 'expr') fail(`${o.key}.${en.key}: expected a string`, en.value.span)
    entries.push([en.key, strV((en.value as { e: Expr }).e)])
  }
  return combine(entries, o.value.span)
}

/** `body: { ... }`: literals, nested objects and lists of literals, or Json expressions */
export function jsonV(v: OptValue): V {
  if (v.k === 'obj') return combine(v.entries.map((en) => [en.key, jsonV(en.value)]), v.span)
  const l = literal(v.e)
  if (l !== undefined) return { c: l }
  // a list of literals and Json values
  if (v.e.k === 'array') {
    const span = v.e.span
    return { e: call('Arr', [{ k: 'array', items: v.e.items.map((x) => toExpr(jsonV({ k: 'expr', e: x }), x.span)), span }], span) }
  }
  return { e: v.e }
}

const TOOL_FIELDS = ['strict', 'cache_control', 'defer_loading', 'eager_input_streaming', 'input_examples', 'allowed_callers', 'type']
const HEADER = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/
const OWN_HEADERS = ['content-type', 'content-length', 'host']

/**
 * \`telemetry: { attributes: { k: v }, sample: 0.25, content: true }\` (agents and servers): extra span
 * attributes (strings), the share of this agent's new traces that are recorded (0..1), and whether
 * prompts/replies go on its spans (overrides OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT).
 * The runtime takes it out of the options before any provider sees them.
 */
export function telemetryV(o: AgentOpt): V {
  const vs = valueSpan(o.value)
  if (o.value.k !== 'obj') return fail('telemetry: expected { attributes: { ... }, sample: 0.5, content: true }', vs)
  const entries: [string, V][] = []
  for (const en of o.value.entries) {
    if (en.key === 'attributes') entries.push(['attributes', strMap({ ...en, key: 'telemetry.attributes' })])
    else if (en.key === 'sample') {
      const v = numV(en)
      if ('c' in v && (typeof v.c !== 'number' || v.c < 0 || v.c > 1)) fail('telemetry.sample: expected a number from 0 to 1 (the share of traces kept)', valueSpan(en.value))
      entries.push(['sample', v])
    } else if (en.key === 'content') entries.push(['content', boolV(en)])
    else fail(`telemetry: unknown field '${en.key}'`, en.span, ['telemetry takes attributes, sample and content'])
  }
  return combine(entries, o.value.span)
}

/**
 * What a Claude model takes (src/anthropic-models.ts, from the live /v1/models): for a literal model name on the
 * Messages API (`claude-haiku-5-5`, `anthropic:claude-haiku-4-5`, a dated id or its alias). undefined = not known
 * (another provider, a model newer than the table, a name computed at run time): the API's own 400 path.
 */
export function modelLimits(model: string | undefined): (ModelLimits & { id: string }) | undefined {
  if (!model) return undefined
  const m = model.startsWith('anthropic:') ? model.slice('anthropic:'.length) : model.includes(':') ? '' : model
  if (!m.startsWith('claude-')) return undefined
  for (const [id, lim] of Object.entries(ANTHROPIC_MODELS)) if (id === m || id.replace(/-\d{8}$/, '') === m) return { id, ...lim }
  return undefined
}

const THINK_SHOWN: Record<string, string> = { budget: 'budget(n)', adaptive: 'adaptive', off: 'off', betweenTools: 'betweenTools' }

/** thinking:/effort: a literal model cannot take: the compile error, with the words it does take. */
function checkModelLimits(seen: Map<string, AgentOpt>, ctx: OptContext): void {
  const lim = modelLimits(ctx.model)
  if (!lim) return
  const th = seen.get('thinking')
  if (th) {
    const isBudget = th.value.k === 'expr' && th.value.e.k === 'call' && th.value.e.callee.k === 'ident' && th.value.e.callee.name === 'budget'
    const w = isBudget ? 'budget' : word(th)
    if (w && !lim.thinking.includes(w)) {
      const takes = lim.thinking.map((t) => THINK_SHOWN[t] ?? t)
      const other = Object.entries(ANTHROPIC_MODELS).filter(([, l]) => l.thinking.includes(w)).map(([id]) => id.replace(/-\d{8}$/, ''))
      fail(`thinking: ${THINK_SHOWN[w] ?? w} is not available on ${ctx.model} (the API answers 400)`, valueSpan(th.value), [
        takes.length ? `${lim.name} takes thinking: ${takes.join(' | ')}${takes.includes('adaptive') && w === 'budget' ? ' — use thinking: adaptive, and effort: to spend more or less' : ''}` : `${lim.name} does not think: remove thinking:`,
        ...(other.length ? [`models with ${THINK_SHOWN[w] ?? w}: ${other.slice(0, 4).join(', ')}`] : []),
      ])
    }
  }
  const ef = seen.get('effort')
  const ew = ef && word(ef)
  if (ef && ew && !lim.effort.includes(ew)) {
    if (!lim.effort.length) {
      const other = Object.entries(ANTHROPIC_MODELS).filter(([id, l]) => l.effort.length && id.includes(lim.id.split('-')[1])).map(([id]) => id.replace(/-\d{8}$/, ''))
      fail(`effort: ${ctx.model} has no effort setting (the API answers 400)`, valueSpan(ef.value), [
        `remove effort:${lim.thinking.includes('budget') ? ', and steer with thinking: budget(n)' : ''}`,
        ...(other.length ? [`models with effort: ${other.slice(0, 3).join(', ')}`] : []),
      ])
    }
    fail(`effort: ${ew} is not available on ${ctx.model} (the API answers 400)`, valueSpan(ef.value), [`${lim.name} takes effort: ${lim.effort.join(' | ')}`])
  }
}

export function lowerAgentOpts(opts: AgentOpt[], ctx: OptContext): Expr {
  const seen = new Map<string, AgentOpt>()
  const out: [string, V][] = []
  // the provider of a literal model: `anthropic:…`, or a bare Claude name (which resolves to the Messages API)
  const provider = ctx.model?.includes(':') ? ctx.model.slice(0, ctx.model.indexOf(':')) : ctx.model?.startsWith('claude-') ? 'anthropic' : undefined
  const server: AgentOpt[] = []
  const raw: string[] = []
  for (const o of opts) {
    if (seen.has(o.key)) fail(`'${o.key}' is given twice`, o.span)
    seen.set(o.key, o)
    const vs = valueSpan(o.value)
    raw.push(...rawToolCaps(o))
    // serverTools, mcpServers, container: src/server-tools.ts
    if (SERVER_OPTS.includes(o.key)) {
      server.push(o)
      continue
    }
    switch (o.key) {
      case 'thinking': {
        if (o.value.k === 'expr' && o.value.e.k === 'call' && o.value.e.callee.k === 'ident' && o.value.e.callee.name === 'budget') {
          const args = o.value.e.args
          if (args.length !== 1) fail('budget takes the token budget: thinking: budget(8000)', vs)
          const l = literal(args[0])
          if (l !== undefined && (typeof l !== 'number' || !Number.isInteger(l) || l < 1024)) fail('thinking: the budget is an int of at least 1024 tokens', args[0].span)
          out.push(['thinking', combine([['type', { c: 'enabled' }], ['budget', l !== undefined ? { c: l } : { e: call('Num', [call('float', [args[0]], sp(args[0]))], sp(args[0])) }]], vs)])
          break
        }
        const w = expect(o, ['adaptive', 'betweenTools', 'off'])
        out.push(['thinking', { c: { type: w === 'off' ? 'disabled' : w === 'betweenTools' ? 'between_tools' : 'adaptive' } }])
        break
      }
      case 'thinkingDisplay':
      case 'effort':
      case 'speed':
      case 'verbosity':
      case 'reasoningSummary':
        out.push([o.key, { c: expect(o, WORDS[o.key]) }])
        break
      case 'serviceTier':
        out.push(['serviceTier', { c: expect(o, WORDS.serviceTier) === 'auto' ? 'auto' : 'standard_only' }])
        break
      case 'interleaved':
      case 'parallelTools':
        out.push([o.key, boolV(o)])
        break
      case 'temperature':
      case 'topP':
      case 'topK':
        if (provider === 'anthropic') {
          fail(`${o.key}: the Anthropic Messages API removed temperature, top_p and top_k (a request with them is a 400 error)`, o.span, ['steer with effort: low | medium | high | xhigh | max, or thinking:'])
        }
        out.push([o.key, numV(o, o.key === 'topK')])
        break
      case 'stop':
      case 'betas':
        out.push([o.key, strsV(o)])
        break
      case 'inferenceGeo':
        if (o.value.k !== 'expr') fail('inferenceGeo: expected a string, e.g. "us"', vs)
        out.push(['inferenceGeo', strV((o.value as { e: Expr }).e)])
        break
      case 'toolChoice': {
        // auto | any | none, or the name of one of the agent's tools (that tool, every turn)
        const w = word(o)
        if (w === undefined) fail(`toolChoice: expected ${WORDS.toolChoice.join(', ')}`, vs)
        if (w === 'auto' || w === 'any' || w === 'none') out.push(['toolChoice', { c: { type: w } }])
        else if (ctx.tools.includes(w!)) out.push(['toolChoice', { c: { type: 'tool', name: w! } }])
        else fail(`toolChoice: '${w}' is not auto, any, none or one of this agent's tools`, vs, [ctx.tools.length ? `its tools: ${ctx.tools.join(', ')}` : 'add the tool to tools: [...] first'])
        break
      }
      case 'cache': {
        if (o.value.k === 'obj') {
          const entries: [string, V][] = []
          for (const en of o.value.entries) {
            if (en.key === 'server') {
              entries.push(['server', boolV(en)])
              continue
            }
            if (en.key !== 'ttl') fail(`cache: unknown setting '${en.key}' (expected ttl or server)`, en.span)
            const e = en.value.k === 'expr' ? en.value.e : undefined
            if (!e || e.k !== 'duration' || (e.ms !== 300_000 && e.ms !== 3_600_000)) fail('cache: ttl is 5min or 1h', valueSpan(en.value))
            entries.push(['ttl', { c: (e as { ms: number }).ms === 300_000 ? '5m' : '1h' }])
          }
          out.push(['cache', combine(entries, o.value.span)])
        } else {
          // server: the API places the breakpoint itself (top-level cache_control)
          const w = expect(o, ['auto', 'off', 'server'])
          out.push(['cache', { c: w === 'off' ? false : w === 'server' ? { ttl: '5m', server: true } : { ttl: '5m' } }])
        }
        break
      }
      case 'output':
        // typed replies through the API's structured outputs (output_config.format) instead of an answer tool
        if (ctx.noJs && word(o) === 'json') fail('output: json runs under tin run and in the browser; --target wasi and --native send typed replies with the answer tool (output: tool, the default)', vs)
        out.push(['output', { c: expect(o, ['json', 'tool']) }])
        break
      case 'strictTools':
        out.push(['strictTools', boolV(o)])
        break
      case 'toolFields': {
        // per tool: fields of its definition the API has beyond name, description and input_schema
        if (o.value.k !== 'obj') fail('toolFields: expected { toolName: { strict: true, ... } }', vs)
        const entries: [string, V][] = []
        for (const en of (o.value as { entries: AgentOpt[] }).entries) {
          if (!ctx.tools.includes(en.key)) fail(`toolFields: '${en.key}' is not one of this agent's tools`, en.span, ctx.tools.length ? [`its tools: ${ctx.tools.join(', ')}`] : [])
          if (en.value.k !== 'obj') fail(`toolFields.${en.key}: expected { field: value, ... }`, valueSpan(en.value))
          for (const f of (en.value as { entries: AgentOpt[] }).entries) {
            if (!TOOL_FIELDS.includes(f.key)) fail(`toolFields.${en.key}: unknown field '${f.key}'`, f.span, [`the fields: ${TOOL_FIELDS.join(', ')}`])
          }
          entries.push([en.key, jsonV(en.value)])
        }
        out.push(['toolFields', combine(entries, vs)])
        break
      }
      case 'compaction':
      case 'contextManagement':
      case 'fallbacks':
      case 'thread':
      case 'diagnostics':
      case 'taskBudget':
        // beta request objects, sent as written (API field names inside)
        if (o.value.k !== 'obj' && literal(o.value.e) !== undefined) fail(`${o.key}: expected { field: value, ... } or a Json value`, vs)
        out.push([o.key, jsonV(o.value)])
        break
      case 'fallbackCreditToken':
        if (o.value.k !== 'expr') fail('fallbackCreditToken: expected a string', vs)
        out.push(['fallbackCreditToken', strV((o.value as { e: Expr }).e)])
        break
      case 'headers':
        out.push(['headers', strMap(o, (k, span) => {
          if (!HEADER.test(k)) fail(`headers: '${k}' is not a valid header name`, span, ['letters, digits and - _ . ! # $ % & \' * + ^ ` | ~'])
          if (OWN_HEADERS.includes(k.toLowerCase())) fail(`headers: '${k}' is set by the HTTP client`, span)
        })])
        break
      case 'metadata': {
        if (o.value.k !== 'obj') fail('metadata: expected { userId: ... }', vs)
        for (const en of (o.value as { entries: AgentOpt[] }).entries) if (en.key !== 'userId') fail(`metadata: unknown field '${en.key}' (the API has userId)`, en.span)
        const m = strMap(o)
        out.push(['metadata', 'c' in m ? { c: { user_id: (m.c as Record<string, J>).userId } } : combine([['user_id', strV(((o.value as { entries: AgentOpt[] }).entries[0].value as { e: Expr }).e)]], vs)])
        break
      }
      case 'telemetry':
        out.push(['telemetry', telemetryV(o)])
        break
      case 'body':
        if (o.value.k !== 'obj' && literal(o.value.e) !== undefined) fail('body: expected { field: value, ... } or a Json value', vs)
        out.push(['body', jsonV(o.value)])
        break
      default:
        fail(`unknown agent option '${o.key}'`, o.span)
    }
  }
  if (seen.has('thinkingDisplay') && !seen.has('thinking')) fail('thinkingDisplay needs thinking: adaptive or budget(...)', seen.get('thinkingDisplay')!.span)
  if (seen.has('interleaved') && !seen.has('thinking')) fail('interleaved needs thinking: budget(...)', seen.get('interleaved')!.span)
  const forced = out.find(([k]) => k === 'toolChoice')?.[1]
  const thinkingOn = out.find(([k]) => k === 'thinking')?.[1]
  const claude = provider === 'anthropic' || (provider === 'bedrock' && /anthropic|claude/.test(ctx.model ?? ''))
  if (claude && forced && 'c' in forced && ['any', 'tool'].includes((forced.c as { type: string }).type) && thinkingOn && 'c' in thinkingOn && (thinkingOn.c as { type: string }).type !== 'disabled')
    fail('toolChoice: a forced tool (any or a tool name) cannot be combined with thinking — the API refuses the request', seen.get('toolChoice')!.span, ['use toolChoice: auto with thinking, or thinking: off'])
  checkModelLimits(seen, ctx)
  if (seen.has('parallelTools') && ctx.tools.length === 0) fail('parallelTools: this agent has no tools', seen.get('parallelTools')!.span)
  if (server.length) {
    const st = lowerServerOpts(server, provider, { call, combine, fail, literal, numV, boolV, strV, strsV, toExpr, valueSpan, jsonV }, ctx.tools)
    out.push(...st.entries)
    raw.push(...st.caps)
    ctx.clientFns = st.clientFns
    ctx.serverNames = st.names
  }
  if (raw.length) ctx.caps = [...new Set(raw)].sort()
  const span = opts[0].span
  const all = combine(out, span)
  if ('c' in all) return str(JSON.stringify(all.c), span)
  return call('Json.stringify', [all.e], span)
}
