// npm run parity:anthropic — the Anthropic API parity matrix, generated from the official TypeScript SDK's types.
//
// Reads the .d.ts files of @anthropic-ai/sdk (node_modules, or --sdk <dir>) and lists every request parameter,
// content block (in and out), stream event, delta, stop reason, usage field, thinking/tool-choice variant,
// server tool, beta header, endpoint and error class. Each item gets a status from docs/parity/anthropic.status.json:
//   supported | n/a (with a reason) | missing      and the lane that owns it (core | tools | otel).
// Writes docs/parity/anthropic.json (the matrix the site renders and tests/anthropic-parity.test.ts checks).
//
//   node scripts/anthropic-parity.mjs            regenerate from the installed SDK
//   node scripts/anthropic-parity.mjs --check    exit 1 when the committed matrix is stale or (strict) has missing items
//   node scripts/anthropic-parity.mjs --sdk DIR  use the SDK at DIR (e.g. a scratch install of the latest version)
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const out = join(root, 'docs/parity/anthropic.json')
const statusFile = join(root, 'docs/parity/anthropic.status.json')

/** Every SDK item as {id, kind, name, beta, from}. */
export function extract(sdk) {
  const res = join(sdk, 'resources')
  const ga = readFileSync(join(res, 'messages/messages.d.ts'), 'utf8')
  const beta = readFileSync(join(res, 'beta/messages/messages.d.ts'), 'utf8')
  const items = new Map()
  const add = (kind, name, isBeta, from) => {
    const id = `${kind}:${name}`
    const prev = items.get(id)
    if (prev) { if (!isBeta) prev.beta = false; return }
    items.set(id, { id, kind, name, beta: isBeta, from })
  }

  // `export type X = A | B | 'c'` → members (type names or string literals)
  const union = (src, name) => {
    const m = src.match(new RegExp(`^export type ${name} = ([^;]+);`, 'm'))
    if (!m) return null
    return m[1].split('|').map((s) => s.trim()).filter((s) => s && s !== '(string & {})')
  }
  // top-level `export interface X { ... }` → [{field, optional}]
  const fields = (src, name) => {
    const start = src.search(new RegExp(`^export interface ${name} (extends [^{]+)?\\{`, 'm'))
    if (start < 0) return null
    const end = src.indexOf('\n}', start)
    const body = src.slice(start, end)
    return [...body.matchAll(/^ {4}(\w+)(\??):\s*([^;]*);?/gm)].map((f) => ({ field: f[1], optional: f[2] === '?', type: f[3] }))
  }
  // the `type: 'x'` discriminator of an interface (or the literal itself)
  const tag = (src, member) => {
    if (/^'.*'$/.test(member)) return member.slice(1, -1)
    const t = (fields(src, member) ?? []).find((f) => f.field === 'type')
    const lit = t && t.type.match(/^'([^']+)'/)
    return lit ? lit[1] : member
  }
  const unionTags = (kind, gaName, betaName) => {
    const g = new Set()
    for (const m of union(ga, gaName) ?? []) { const t = tag(ga, m); g.add(t); add(kind, t, false, gaName) }
    for (const m of union(beta, betaName) ?? []) { const t = tag(beta, m); if (!g.has(t)) add(kind, t, true, betaName) }
  }
  const interfaceFields = (kind, gaName, betaName) => {
    const g = new Set()
    for (const f of fields(ga, gaName) ?? []) { g.add(f.field); add(kind, f.field, false, gaName) }
    for (const f of (betaName ? fields(beta, betaName) : null) ?? []) if (!g.has(f.field)) add(kind, f.field, true, betaName)
  }

  interfaceFields('param', 'MessageCreateParamsBase', 'MessageCreateParamsBase')
  unionTags('thinking', 'ThinkingConfigParam', 'BetaThinkingConfigParam')
  for (const v of ['ThinkingConfigEnabled', 'ThinkingConfigAdaptive', 'ThinkingConfigBetweenTools'])
    for (const f of fields(ga, v) ?? []) if (f.field !== 'type') add('thinking.field', `${tag(ga, v)}.${f.field}`, false, v)
  interfaceFields('output_config', 'OutputConfig', 'BetaOutputConfig')
  interfaceFields('cache_control', 'CacheControlEphemeral', 'BetaCacheControlEphemeral')
  interfaceFields('metadata', 'Metadata', 'BetaMetadata')
  interfaceFields('tool', 'Tool', 'BetaTool')
  unionTags('tool_choice', 'ToolChoice', 'BetaToolChoice')
  for (const v of union(ga, 'ToolChoice') ?? [])
    for (const f of fields(ga, v) ?? []) if (f.field !== 'type') add('tool_choice.field', `${tag(ga, v)}.${f.field}`, false, v)
  for (const m of union(ga, 'ToolUnion') ?? []) if (m !== 'Tool') add('server_tool', tag(ga, m), false, 'ToolUnion')
  for (const m of union(beta, 'BetaToolUnion') ?? []) if (m !== 'BetaTool') add('server_tool', tag(beta, m), true, 'BetaToolUnion')
  unionTags('block.in', 'ContentBlockParam', 'BetaContentBlockParam')
  unionTags('block.out', 'ContentBlock', 'BetaContentBlock')
  for (const f of fields(ga, 'ImageBlockParam') ?? []) if (f.field === 'source') for (const m of f.type.split('|')) add('image.source', tag(ga, m.trim()), false, 'ImageBlockParam')
  for (const f of fields(ga, 'DocumentBlockParam') ?? []) {
    if (f.field === 'source') for (const m of f.type.split('|')) add('document.source', tag(ga, m.trim()), false, 'DocumentBlockParam')
    else if (f.field !== 'type') add('document.field', f.field, false, 'DocumentBlockParam')
  }
  unionTags('citation', 'TextCitation', 'BetaTextCitation')
  unionTags('event', 'RawMessageStreamEvent', 'BetaRawMessageStreamEvent')
  unionTags('delta', 'RawContentBlockDelta', 'BetaRawContentBlockDelta')
  unionTags('stop_reason', 'StopReason', 'BetaStopReason')
  interfaceFields('usage', 'Usage', 'BetaUsage')
  interfaceFields('message', 'Message', 'BetaMessage')
  const betas = readFileSync(join(res, 'beta/beta.d.ts'), 'utf8')
  for (const b of union(betas, 'AnthropicBeta') ?? []) add('beta', b.slice(1, -1), true, 'AnthropicBeta')

  // endpoints: methods of every APIResource class, named by file path (resources/messages/batches → messages.batches)
  const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]))
  for (const file of walk(res).filter((f) => f.endsWith('.d.ts') && !f.endsWith('index.d.ts')).sort()) {
    const src = readFileSync(file, 'utf8')
    const parts = relative(res, file).replace(/\.d\.ts$/, '').split('/')
    const path = parts.filter((p, i) => p !== parts[i - 1]).join('.')
    for (const cls of src.matchAll(/^export declare class (\w+) extends APIResource \{([\s\S]*?)^\}/gm)) {
      const methods = new Set([...cls[2].matchAll(/^ {4}(\w+)\(/gm)].map((m) => m[1]))
      for (const m of methods) add('endpoint', `${path}.${m}`, path.startsWith('beta'), relative(sdk, file))
    }
  }
  // errors: the SDK's error classes (core + per-API typed 400/404/529 errors)
  for (const f of [join(sdk, 'core/error.d.ts'), join(res, 'messages/messages.d.ts'), join(res, 'beta/messages/messages.d.ts')]) {
    if (!existsSync(f)) continue
    for (const m of readFileSync(f, 'utf8').matchAll(/^export declare class (\w+Error) extends (\w+)/gm)) add('error', m[1], f.includes('/beta/'), relative(sdk, f))
  }
  return [...items.values()].sort((a, b) => a.id.localeCompare(b.id))
}

/** Status for an id: exact key first, then the longest matching `prefix*` rule. */
export function statusOf(rules, id) {
  if (rules[id]) return rules[id]
  let best = null
  for (const k of Object.keys(rules)) if (k.endsWith('*') && id.startsWith(k.slice(0, -1)) && (!best || k.length > best.length)) best = k
  return best ? rules[best] : { status: 'missing', lane: 'core' }
}

export function build(items, statusDoc, sdkVersion) {
  const matrix = items.map((it) => {
    const s = statusOf(statusDoc.rules, it.id)
    const row = { ...it, status: s.status, lane: s.lane ?? 'core' }
    if (s.why) row.why = s.why
    if (s.how) row.how = s.how
    if (s.verified) row.verified = s.verified
    if (s.evidence) row.evidence = s.evidence
    if (s.liveWhy) row.liveWhy = s.liveWhy
    return row
  })
  const count = (f) => matrix.filter(f).length
  const summary = {}
  for (const lane of ['core', 'tools', 'otel']) {
    summary[lane] = { supported: count((r) => r.lane === lane && r.status === 'supported'), na: count((r) => r.lane === lane && r.status === 'n/a'), missing: count((r) => r.lane === lane && r.status === 'missing') }
  }
  return { sdk: '@anthropic-ai/sdk', sdkVersion, strict: !!statusDoc.strict, summary, items: matrix }
}

function sdkDir() {
  const i = process.argv.indexOf('--sdk')
  if (i > 0) return process.argv[i + 1]
  return join(root, 'node_modules/@anthropic-ai/sdk')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const statusDoc = JSON.parse(readFileSync(statusFile, 'utf8'))
  const dir = sdkDir()
  const check = process.argv.includes('--check')
  if (!existsSync(join(dir, 'package.json'))) {
    console.error(`no @anthropic-ai/sdk at ${dir} (npm install, or pass --sdk <dir>)`)
    process.exit(check ? 0 : 1)
  }
  const version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version
  // items the docs name that the SDK no longer has (e.g. removed params), listed so the decision is on record
  const extras = (statusDoc.extras ?? []).map((e) => ({ id: `${e.kind}:${e.name}`, kind: e.kind, name: e.name, beta: false, from: e.from }))
  const next = build([...extract(dir), ...extras].sort((a, b) => a.id.localeCompare(b.id)), statusDoc, version)
  const text = JSON.stringify(next, null, 1) + '\n'
  const s = next.summary
  const line = (l) => `${l}: ${s[l].supported} supported, ${s[l].na} n/a, ${s[l].missing} missing`
  if (check) {
    const cur = existsSync(out) ? readFileSync(out, 'utf8') : ''
    if (cur !== text) { console.error('docs/parity/anthropic.json is stale: run node scripts/anthropic-parity.mjs'); process.exit(1) }
    console.log(`SDK ${version}: ${line('core')} · ${line('tools')}`)
    if (next.strict && s.core.missing + s.tools.missing + s.otel.missing > 0) process.exit(1)
  } else {
    writeFileSync(out, text)
    console.log(`wrote docs/parity/anthropic.json from SDK ${version}: ${next.items.length} items · ${line('core')} · ${line('tools')}`)
  }
}
