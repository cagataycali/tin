// Server tools, the MCP connector and the code execution container as agent options (Anthropic):
//
//   serverTools: { webSearch: { maxUses: 3, allowedDomains: ["tin.ad"] }, webFetch: {}, codeExecution: {}, toolSearch: { kind: regex } }
//   mcpServers:  { calendar: { url: "https://mcp.example.com/sse", token: env("CAL_TOKEN"), tools: ["list_events"] } }
//   container:   "cntr_…"            (reuse a code execution container)
//
// The API runs these tools itself, so they are not `tool fn`s. Each one is checked here (unknown setting,
// wrong type, a version the API does not have, both allowed and blocked domains) and lowered into the
// agent's options JSON as the API's own objects: `serverTools` (appended to the request's tools by
// std/models/anthropic.tin), `mcpServers` (mcp_servers) and `serverBetas` (the anthropic-beta values they need).
// What they let the model do shows in `tin caps` as the agent's capabilities, and a server must grant it: web search,
// web fetch, file search and MCP servers → net.fetch, code execution and a container → code, the advisor and image
// generation → model. Raw `body:` fields and `toolFields` types that can add such a tool count as both (rawToolCaps).
// Their results come back inside the model's reply, so they carry the same taint as any model output.

import type { AgentOpt, Expr } from './ast.ts'
import type { Span } from './errors.ts'
import type { J, V } from './agent-opts.ts'
import type * as Opts from './agent-opts.ts'

/** agent-opts.ts's lowering helpers, passed in (an import back would make the two modules a cycle) */
export type Helpers = Pick<typeof Opts, 'call' | 'combine' | 'fail' | 'literal' | 'numV' | 'boolV' | 'strV' | 'strsV' | 'toExpr' | 'valueSpan' | 'jsonV'>
let h: Helpers
const call: Helpers['call'] = (...a) => h.call(...a)
const combine: Helpers['combine'] = (...a) => h.combine(...a)
const fail: Helpers['fail'] = (...a) => h.fail(...a)
const literal: Helpers['literal'] = (...a) => h.literal(...a)
const numV: Helpers['numV'] = (...a) => h.numV(...a)
const boolV: Helpers['boolV'] = (...a) => h.boolV(...a)
const strV: Helpers['strV'] = (...a) => h.strV(...a)
const strsV: Helpers['strsV'] = (...a) => h.strsV(...a)
const toExpr: Helpers['toExpr'] = (...a) => h.toExpr(...a)
const valueSpan: Helpers['valueSpan'] = (...a) => h.valueSpan(...a)

type Field = 'int' | 'bool' | 'strs' | 'location' | 'inclusion' | 'str'

interface ServerTool {
  /** the API's tool name and type prefix (type = `${type}_${version}`) */
  name: string
  type: string
  /** versions the API has, the default first */
  versions: string[]
  caps: string[]
  /** Tin setting → [API field, kind, first version that has it] */
  fields: Record<string, [string, Field, string?]>
  /** settings that must be given */
  required?: string[]
  beta?: string
}

const DOMAINS: Record<string, [string, Field]> = { allowedDomains: ['allowed_domains', 'strs'], blockedDomains: ['blocked_domains', 'strs'] }

/** From SDK 1.8.0 (messages.d.ts) and the tool pages on platform.claude.com. */
export const SERVER_TOOLS: Record<string, ServerTool> = {
  webSearch: {
    name: 'web_search', type: 'web_search', versions: ['20250305', '20260209', '20260318'], caps: ['net.fetch'],
    fields: { maxUses: ['max_uses', 'int'], ...DOMAINS, userLocation: ['user_location', 'location'], responseInclusion: ['response_inclusion', 'inclusion', '20260318'] },
  },
  webFetch: {
    name: 'web_fetch', type: 'web_fetch', versions: ['20250910', '20260209', '20260309', '20260318'], caps: ['net.fetch'],
    fields: { maxUses: ['max_uses', 'int'], ...DOMAINS, citations: ['citations', 'bool'], maxContentTokens: ['max_content_tokens', 'int'], useCache: ['use_cache', 'bool', '20260318'], responseInclusion: ['response_inclusion', 'inclusion', '20260318'] },
  },
  codeExecution: { name: 'code_execution', type: 'code_execution', versions: ['20250825', '20250522', '20260120', '20260521'], caps: ['code'], fields: {} },
  // a stronger model the agent's model consults mid-turn (beta)
  advisor: {
    name: 'advisor', type: 'advisor', versions: ['20260301'], caps: ['model'], beta: 'advisor-tool-2026-03-01', required: ['model'],
    fields: { model: ['model', 'str'], maxUses: ['max_uses', 'int'], maxTokens: ['max_tokens', 'int'] },
  },
  // OpenAI's own (Responses API; version "openai"): webSearch and codeExecution above map onto web_search and
  // code_interpreter there (std/models/responses.tin); the Anthropic API refuses these two
  fileSearch: { name: 'file_search', type: 'file_search', versions: ['openai'], caps: ['net.fetch'], required: ['vectorStores'], fields: { vectorStores: ['vector_store_ids', 'strs'], maxResults: ['max_num_results', 'int'] } },
  imageGeneration: {
    name: 'image_generation', type: 'image_generation', versions: ['openai'], caps: ['model'],
    fields: { model: ['model', 'str'], quality: ['quality', 'str'], size: ['size', 'str'], background: ['background', 'str'], format: ['output_format', 'str'] },
  },
}

/** serverTools an openai: agent can use (std/models/responses.tin maps them onto the Responses API's built-in tools) */
export const OPENAI_SERVER_TOOLS = ['webSearch', 'codeExecution', 'fileSearch', 'imageGeneration']

const MCP_BETA = 'mcp-client-2025-11-20'

/** Anthropic-defined tools the PROGRAM runs (a `tool fn name(input: Json)`): API tool name, versions (default first), betas by version. */
export const CLIENT_TOOLS: Record<string, { name: (v: string) => string; type: string; versions: string[]; betas?: Record<string, string>; fields: Record<string, [string, 'int' | 'json', string?]>; toolset?: string }> = {
  memory: { name: () => 'memory', type: 'memory', versions: ['20250818'], fields: {} },
  textEditor: {
    name: (v) => (v >= '20250429' ? 'str_replace_based_edit_tool' : 'str_replace_editor'), type: 'text_editor', versions: ['20250728', '20250429', '20250124', '20241022'],
    betas: { '20241022': 'computer-use-2024-10-22' }, fields: { maxCharacters: ['max_characters', 'int', '20250728'] },
  },
  bash: { name: () => 'bash', type: 'bash', versions: ['20250124', '20241022'], betas: { '20241022': 'computer-use-2024-10-22' }, fields: {} },
  computer: {
    name: () => 'computer', type: 'computer', versions: ['20250124', '20251124', '20241022'],
    betas: { '20250124': 'computer-use-2025-01-24', '20251124': 'computer-use-2025-11-24', '20241022': 'computer-use-2024-10-22' },
    fields: { width: ['display_width_px', 'int'], height: ['display_height_px', 'int'], display: ['display_number', 'int'] },
  },
  // client toolsets: one entry gives the model many member tools (screenshot, left_click, navigate, ...);
  // every member call reaches the one tool fn as {"name": member, "input": {...}}
  computerToolset: { name: () => '', type: 'computer_toolset', versions: ['20260801'], toolset: 'computer', fields: { configs: ['configs', 'json'] } },
  browserToolset: { name: () => '', type: 'browser_toolset', versions: ['20260801'], toolset: 'browser', fields: { configs: ['configs', 'json'] } },
}
const LOCATION = ['city', 'region', 'country', 'timezone']

export interface ServerToolsOut {
  /** client tools: the tool fns that answer them (the checker checks their signature); \`name\` is what the model calls
   *  the tool ('' for a toolset, whose members the API names) */
  clientFns?: { fn: string; tool: string; name: string; span: Span }[]
  /** the names of the server tools, as the model sees them (no tool of the program's may have one of them) */
  names?: { name: string; option: string; span: Span }[]
  /** [options key, value] pairs for the agent's options JSON */
  entries: [string, V][]
  /** capabilities the model gets through these tools */
  caps: string[]
}

const arrV = (items: V[], span: Span): V => (items.every((v) => 'c' in v) ? { c: items.map((v) => (v as { c: J }).c) } : { e: call('Arr', [{ k: 'array', items: items.map((v) => toExpr(v, span)), span }], span) })

function settings(o: AgentOpt, what: string): AgentOpt[] {
  if (o.value.k === 'obj') return o.value.entries
  const l = o.value.k === 'expr' ? literal(o.value.e) : undefined
  if (l === true) return []
  return fail(`${what}: expected { setting: value, ... } (or {} for the defaults)`, valueSpan(o.value))
}

/** What the model calls the tool search tool of this kind (checked by serverTool). */
function toolSearchName(o: AgentOpt): string {
  const kind = o.value.k === 'obj' ? o.value.entries.find((en) => en.key === 'kind')?.value : undefined
  return `tool_search_tool_${kind?.k === 'expr' && kind.e.k === 'ident' ? kind.e.name : 'regex'}`
}

function serverTool(o: AgentOpt, agentTools: string[] = []): { tool: V; caps: string[]; beta?: string; defer?: string[] } {
  if (o.key === 'toolSearch') {
    let kind = 'regex'
    const defer: string[] = []
    for (const en of settings(o, 'toolSearch')) {
      if (en.key === 'defer') {
        // the agent's tool fns Claude only sees once a search finds them (defer_loading: true)
        const items = en.value.k === 'expr' && en.value.e.k === 'array' ? en.value.e.items : undefined
        if (!items || !items.length) fail('toolSearch: defer is a list of this agent\'s tool fns, e.g. defer: [weather, stocks]', valueSpan(en.value))
        for (const it of items!) {
          const n = it.k === 'ident' ? it.name : undefined
          if (!n) fail('toolSearch: defer lists tool fns by name, e.g. defer: [weather]', it.span)
          if (!agentTools.includes(n!)) fail(`toolSearch: '${n}' is not in this agent's tools`, it.span, [`add it: tools: [${[...agentTools, n].join(', ')}]`])
          if (!defer.includes(n!)) defer.push(n!)
        }
        continue
      }
      if (en.key !== 'kind') fail(`toolSearch: unknown setting '${en.key}' (expected kind, defer)`, en.span)
      const w = en.value.k === 'expr' && en.value.e.k === 'ident' ? en.value.e.name : undefined
      if (w !== 'regex' && w !== 'bm25') fail('toolSearch: kind is regex or bm25', valueSpan(en.value))
      kind = w!
    }
    return { tool: { c: { type: `tool_search_tool_${kind}_20251119`, name: `tool_search_tool_${kind}` } }, caps: [], defer }
  }
  const def = SERVER_TOOLS[o.key]
  if (!def) {
    return fail(`serverTools: unknown server tool '${o.key}'`, o.span, [
      `server tools: ${[...Object.keys(SERVER_TOOLS), 'toolSearch'].join(', ')}`,
      'a tool you run yourself is a `tool fn` in tools: [...]; Anthropic-defined client tools (memory, text editor, bash, computer) are std/anthropic handlers',
    ])
  }
  const all = settings(o, `serverTools.${o.key}`)
  let version = def.versions[0]
  const ver = all.find((en) => en.key === 'version')
  if (ver) {
    const l = ver.value.k === 'expr' ? literal(ver.value.e) : undefined
    if (typeof l !== 'string' || !def.versions.includes(l)) fail(`serverTools.${o.key}: version is one of ${def.versions.map((v) => `"${v}"`).join(', ')}`, valueSpan(ver.value))
    version = l as string
  }
  const out: [string, V][] = [['type', { c: `${def.type}_${version}` }], ['name', { c: def.name }]]
  const given = new Set<string>()
  for (const en of all) {
    if (en.key === 'version') continue
    const f = def.fields[en.key]
    if (!f) fail(`serverTools.${o.key}: unknown setting '${en.key}'`, en.span, [Object.keys(def.fields).length ? `settings: ${[...Object.keys(def.fields), 'version'].join(', ')}` : 'it has no settings but version'])
    if (given.has(en.key)) fail(`serverTools.${o.key}: '${en.key}' is given twice`, en.span)
    given.add(en.key)
    const [api, kind, since] = f
    if (since && version < since) fail(`serverTools.${o.key}: ${en.key} needs version "${since}" or later`, en.span, [`add version: "${def.versions.filter((v) => v >= since).at(-1)}"`])
    if (kind === 'int') {
      // the API's own lower bound (live: advisor max_tokens below 1024 is a 400)
      const l = en.value.k === 'expr' ? literal(en.value.e) : undefined
      if (o.key === 'advisor' && en.key === 'maxTokens' && typeof l === 'number' && l < 1024) fail('serverTools.advisor: maxTokens is at least 1024', valueSpan(en.value))
      out.push([api, numV(en, true)])
    } else if (kind === 'str') {
      if (en.value.k !== 'expr') fail(`serverTools.${o.key}.${en.key}: expected a string`, valueSpan(en.value))
      out.push([api, strV((en.value as { e: Expr }).e)])
    }
    else if (kind === 'bool') out.push(api === 'citations' ? [api, combine([['enabled', boolV(en)]], en.span)] : [api, boolV(en)])
    else if (kind === 'strs') out.push([api, strsV(en)])
    else if (kind === 'inclusion') {
      const w = en.value.k === 'expr' && en.value.e.k === 'ident' ? en.value.e.name : undefined
      if (w !== 'full' && w !== 'excluded') fail(`serverTools.${o.key}: responseInclusion is full or excluded`, valueSpan(en.value))
      out.push([api, { c: w! }])
    } else {
      if (en.value.k !== 'obj') fail(`serverTools.${o.key}: userLocation is { city, region, country, timezone }`, valueSpan(en.value))
      const loc: [string, V][] = [['type', { c: 'approximate' }]]
      for (const l of (en.value as { entries: AgentOpt[] }).entries) {
        if (!LOCATION.includes(l.key)) fail(`serverTools.${o.key}: userLocation has ${LOCATION.join(', ')}, not '${l.key}'`, l.span)
        if (l.value.k !== 'expr') fail(`userLocation.${l.key}: expected a string`, valueSpan(l.value))
        loc.push([l.key, strV((l.value as { e: Expr }).e)])
      }
      out.push([api, combine(loc, en.span)])
    }
  }
  for (const r of def.required ?? []) if (!given.has(r)) fail(`serverTools.${o.key}: give its ${r}, e.g. ${r}: ${r === 'model' ? '"claude-opus-5-5"' : '["vs_…"]'}`, o.span)
  if (given.has('allowedDomains') && given.has('blockedDomains')) fail(`serverTools.${o.key}: give allowedDomains or blockedDomains, not both (the API answers 400)`, o.span)
  return { tool: combine(out, o.span), caps: def.caps, beta: def.beta }
}

/** `mcpServers: { name: { url, token, tools, deferLoading } }` → mcp_servers + one mcp_toolset each. */
function mcpServers(o: AgentOpt): { servers: V[]; toolsets: V[] } {
  if (o.value.k !== 'obj' || !o.value.entries.length) fail('mcpServers: expected { name: { url: "https://…", token: env("…") }, ... }', valueSpan(o.value))
  const servers: V[] = []
  const toolsets: V[] = []
  for (const s of (o.value as { entries: AgentOpt[] }).entries) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(s.key)) fail(`mcpServers: '${s.key}' is not a server name (letters, digits, _ and -)`, s.span)
    if (s.value.k !== 'obj') fail(`mcpServers.${s.key}: expected { url: "https://…", ... }`, valueSpan(s.value))
    const server: [string, V][] = [['type', { c: 'url' }]]
    let url: V | undefined
    let token: V | undefined
    let allow: AgentOpt | undefined
    let deny: AgentOpt | undefined
    let defer: V | undefined
    for (const en of (s.value as { entries: AgentOpt[] }).entries) {
      if (en.value.k !== 'expr') fail(`mcpServers.${s.key}.${en.key}: expected a value, not an object`, valueSpan(en.value))
      const e = (en.value as { e: Expr }).e
      if (en.key === 'url') {
        const l = literal(e)
        if (l !== undefined && (typeof l !== 'string' || !l.startsWith('https://'))) fail(`mcpServers.${s.key}: the url must start with https:// (the API refuses others)`, e.span)
        url = strV(e)
      } else if (en.key === 'token') token = strV(e)
      else if (en.key === 'tools') allow = en
      else if (en.key === 'deny') deny = en
      else if (en.key === 'deferLoading') defer = boolV(en)
      else fail(`mcpServers.${s.key}: unknown setting '${en.key}'`, en.span, ['settings: url, token, tools (only these), deny (all but these), deferLoading'])
    }
    if (!url) fail(`mcpServers.${s.key}: give its url: "https://…"`, s.span)
    if (allow && deny) fail(`mcpServers.${s.key}: give tools (an allowlist) or deny, not both`, s.span)
    server.push(['url', url!], ['name', { c: s.key }])
    if (token) server.push(['authorization_token', token])
    servers.push(combine(server, s.span))
    const set: [string, V][] = [['type', { c: 'mcp_toolset' }], ['mcp_server_name', { c: s.key }]]
    const dflt: [string, V][] = []
    if (allow) dflt.push(['enabled', { c: false }])
    if (defer) dflt.push(['defer_loading', defer])
    if (dflt.length) set.push(['default_config', combine(dflt, s.span)])
    const list = allow ?? deny
    if (list) {
      const e = (list.value as { e: Expr }).e
      if (e.k !== 'array' || !e.items.length) fail(`mcpServers.${s.key}.${list.key}: expected a list of tool names, e.g. ["search"]`, e.span)
      const names = (e as { items: Expr[] }).items.map((x) => {
        const l = literal(x)
        if (typeof l !== 'string') fail(`mcpServers.${s.key}.${list.key}: tool names are string literals`, x.span)
        return l as string
      })
      set.push(['configs', { c: Object.fromEntries(names.map((n) => [n, { enabled: list === allow }])) }])
    }
    toolsets.push(combine(set, s.span))
  }
  return { servers, toolsets }
}

/** `clientTools: { memory: mem, computer: { tool: act, width: 1280, height: 800 } }` → [{fn, def}] */
function clientTools(o: AgentOpt, tools: string[], betas: string[], out: ServerToolsOut): V {
  if (o.value.k !== 'obj' || !o.value.entries.length) fail('clientTools: expected { memory: aToolFn, textEditor: …, bash: …, computer: { tool: …, width: 1280, height: 800 } }', valueSpan(o.value))
  const list: V[] = []
  for (const en of (o.value as { entries: AgentOpt[] }).entries) {
    const def = CLIENT_TOOLS[en.key]
    if (!def) fail(`clientTools: unknown Anthropic-defined tool '${en.key}'`, en.span, [`client tools: ${Object.keys(CLIENT_TOOLS).join(', ')}`, 'tools the API runs itself go in serverTools: { ... }'])
    let fn: string | undefined
    let fnSpan = en.span
    let settings: AgentOpt[] = []
    if (en.value.k === 'expr' && en.value.e.k === 'ident') {
      fn = en.value.e.name
      fnSpan = en.value.e.span
    } else if (en.value.k === 'obj') {
      settings = en.value.entries.filter((x) => x.key !== 'tool')
      const t = en.value.entries.find((x) => x.key === 'tool')
      if (t && t.value.k === 'expr' && t.value.e.k === 'ident') {
        fn = t.value.e.name
        fnSpan = t.value.e.span
      }
    }
    if (!fn) fail(`clientTools.${en.key}: name the tool fn that runs it, e.g. ${en.key}: ${en.key === 'computer' ? '{ tool: act, width: 1280, height: 800 }' : 'myTool'}`, valueSpan(en.value))
    if (!tools.includes(fn!)) fail(`clientTools.${en.key}: '${fn}' is not in this agent's tools`, fnSpan, [`add it: tools: [${[...tools, fn].join(', ')}]`])
    let version = def.versions[0]
    const fields: [string, V][] = []
    for (const st of settings) {
      if (st.key === 'version') {
        const l = st.value.k === 'expr' ? literal(st.value.e) : undefined
        if (typeof l !== 'string' || !def.versions.includes(l)) fail(`clientTools.${en.key}: version is one of ${def.versions.map((v) => `"${v}"`).join(', ')}`, valueSpan(st.value))
        version = l as string
        continue
      }
      const f = def.fields[st.key]
      if (!f) fail(`clientTools.${en.key}: unknown setting '${st.key}'`, st.span, [`settings: tool, ${[...Object.keys(def.fields), 'version'].join(', ')}`])
      fields.push([f[0], f[1] === 'json' ? h.jsonV(st.value) : numV(st, true)])
    }
    for (const st of settings) {
      const f = def.fields[st.key]
      if (f?.[2] && version < f[2]) fail(`clientTools.${en.key}: ${st.key} needs version "${f[2]}" or later`, st.span)
    }
    if (en.key === 'computer' && !settings.some((x) => x.key === 'width') ) fail('clientTools.computer: give the screen size: { tool: …, width: 1280, height: 800 }', en.span)
    if (en.key === 'computer' && !settings.some((x) => x.key === 'height')) fail('clientTools.computer: give the screen size: { tool: …, width: 1280, height: 800 }', en.span)
    const beta = def.betas?.[version]
    if (beta && !betas.includes(beta)) betas.push(beta)
    ;(out.clientFns ??= []).push({ fn: fn!, tool: en.key, name: def.toolset ? '' : def.name(version), span: fnSpan })
    const name: [string, V][] = def.toolset ? [] : [['name', { c: def.name(version) }]]
    list.push(combine([['fn', { c: fn! }], ...(def.toolset ? [['toolset', { c: def.toolset }] as [string, V]] : []), ['def', combine([['type', { c: `${def.type}_${version}` }], ...name, ...fields], en.span)]], en.span))
  }
  return arrV(list, o.span)
}

const GEMINI_SERVER_TOOLS = ['webSearch', 'codeExecution', 'webFetch']

/** Lower serverTools / mcpServers / container / clientTools; provider is the literal model's provider, when known. */
export function lowerServerOpts(opts: AgentOpt[], provider: string | undefined, helpers: Helpers, agentTools: string[] = []): ServerToolsOut {
  h = helpers
  const out: ServerToolsOut = { entries: [], caps: [] }
  const tools: V[] = []
  const betas: string[] = []
  for (const o of opts) {
    // Gemini has three built-in tools, by the same names: Google Search, code execution and URL context
    const google = provider === 'gemini' || provider === 'vertex'
    const openai = provider === 'openai' || provider === 'openai-responses'
    if (openai && o.key === 'serverTools' && o.value.k === 'obj') {
      // OpenAI's built-in tools (the Responses API): these four, mapped by std/models/responses.tin
      for (const t of o.value.entries) if (!OPENAI_SERVER_TOOLS.includes(t.key)) fail(`serverTools.${t.key}: OpenAI has no such built-in tool`, t.span, [`OpenAI's: ${OPENAI_SERVER_TOOLS.join(', ')}`])
    } else if (openai && o.key === 'serverTools') {
      // the shape error below says what to write
    } else if ((provider === 'anthropic' || provider === 'bedrock-anthropic') && o.key === 'serverTools' && o.value.k === 'obj') {
      for (const t of o.value.entries) if (SERVER_TOOLS[t.key]?.versions[0] === 'openai') fail(`serverTools.${t.key} is OpenAI's (the Responses API), not the Anthropic API's`, t.span, ['use an openai: model for it'])
    } else if (google && o.key === 'serverTools' && o.value.k === 'obj') {
      for (const t of (o.value as { entries: AgentOpt[] }).entries) {
        if (!GEMINI_SERVER_TOOLS.includes(t.key)) fail(`serverTools: ${provider} has webSearch (Google Search), codeExecution and webFetch (URL context), not ${t.key}`, t.span)
        if (t.value.k !== 'obj' || t.value.entries.length) fail(`serverTools.${t.key}: ${provider} takes no settings here: write ${t.key}: {}`, valueSpan(t.value))
      }
    } else if (provider && provider !== 'anthropic' && provider !== 'bedrock-anthropic') {
      fail(`${o.key}: server tools, Anthropic-defined tools, MCP servers and containers are Anthropic Messages API features, not ${provider}'s`, o.span, ['use an anthropic: model, or give the agent tool fns'])
    }
    if (o.key === 'serverTools') {
      if (o.value.k !== 'obj' || !o.value.entries.length) fail('serverTools: expected { webSearch: { maxUses: 3 }, codeExecution: {}, ... }', valueSpan(o.value))
      const seen = new Set<string>()
      for (const t of (o.value as { entries: AgentOpt[] }).entries) {
        if (seen.has(t.key)) fail(`serverTools: '${t.key}' is given twice`, t.span)
        seen.add(t.key)
        const { tool, caps, beta, defer } = serverTool(t, agentTools)
        const api = t.key === 'toolSearch' ? toolSearchName(t) : SERVER_TOOLS[t.key].name
        ;(out.names ??= []).push({ name: api, option: 'serverTools', span: t.span })
        if (defer?.length) out.entries.push(['deferTools', { c: defer }])
        tools.push(tool)
        out.caps.push(...caps)
        if (beta && !betas.includes(beta)) betas.push(beta)
      }
    } else if (o.key === 'mcpServers') {
      const { servers, toolsets } = mcpServers(o)
      out.entries.push(['mcpServers', arrV(servers, o.span)])
      tools.push(...toolsets)
      betas.push(MCP_BETA)
      out.caps.push('net.fetch')
    } else if (o.key === 'clientTools') {
      out.entries.push(['clientTools', clientTools(o, agentTools, betas, out)])
    } else if (o.key === 'container') {
      if (o.value.k !== 'expr') fail('container: expected the id of a code execution container, e.g. "cntr_…"', valueSpan(o.value))
      out.entries.push(['container', strV((o.value as { e: Expr }).e)])
      out.caps.push('code')
    }
  }
  if (tools.length) out.entries.push(['serverTools', arrV(tools, opts[0].span)])
  if (betas.length) out.entries.push(['serverBetas', { c: betas }])
  out.caps = [...new Set(out.caps)].sort()
  return out
}

export const SERVER_OPTS = ['serverTools', 'mcpServers', 'container', 'clientTools']

/** Request fields, in some provider's own spelling, through which a request gets tools the API runs. */
const HOSTED_BODY_FIELDS = ['tools', 'mcp_servers', 'container', 'additionalModelRequestFields', 'web_search_options', 'search_parameters', 'plugins']

/**
 * What the options written as the API's own JSON may let the model do. `body:` is merged over the request, so a field
 * that carries tools (or a body computed at run time, which the compiler cannot read) may add any hosted tool; so may a
 * `toolFields` entry that changes a tool's `type`. Either counts as reaching the network and running code.
 */
export function rawToolCaps(o: AgentOpt): string[] {
  const any = ['code', 'net.fetch']
  if (o.key === 'body') return o.value.k !== 'obj' || o.value.entries.some((en) => HOSTED_BODY_FIELDS.includes(en.key)) ? any : []
  if (o.key !== 'toolFields' || o.value.k !== 'obj') return []
  const changed = o.value.entries.some((tool) => tool.value.k !== 'obj' || tool.value.entries.some((f) => f.key === 'type' && !(f.value.k === 'expr' && f.value.e.k === 'str' && f.value.e.parts.length === 1 && f.value.e.parts[0] === 'custom')))
  return changed ? any : []
}
