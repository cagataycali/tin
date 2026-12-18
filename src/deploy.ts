// Deploy targets: where a Tin server can run, what each place can and cannot do, and the check that
// turns "this feature does not work there" into a compile error with a fix, before anything uploads.
//
// Decisions:
// - One handler, thin adapters. A program builds to a web-standard `fetch(Request) → Response`
//   handler plus a manifest (routes, agents, capabilities, secrets, needs). Each target is a small
//   wrapper around that handler (src/deploy-adapters.ts). Nothing here knows the server syntax: the
//   manifest is the contract between the language (SERVE) and the deploy lane.
// - The deploy target is a capability. `TARGETS` is the one truth table; `checkTarget` reads the
//   manifest's `needs` against it. A feature the target lacks is an error, never a silent downgrade:
//   a WebSocket route on Vercel would deploy, then fail on the first connection.
// - Auto endpoints bend, explicit routes don't (SERVE contract): an agent's automatic
//   `/agents/<Name>/ws` is dropped on a target without WebSockets; a `ws` route the program wrote is an error.
// - Secrets are names only. The manifest lists the environment variables the program reads
//   (model keys, mostly); `tin deploy` writes values to the platform's secret store. No value ever
//   appears in a manifest, a bundle or a generated config file (tests/deploy.test.ts checks this).
// - Browser-safe: no Node imports, so the docs can render the matrix from the same table.

import { providerInfo, voiceProviderInfo } from './provider-info.ts'

export type Target = 'cloudflare' | 'vercel' | 'cloudrun' | 'azure' | 'lambda' | 'pages'
export const TARGET_NAMES: Target[] = ['cloudflare', 'vercel', 'cloudrun', 'azure', 'lambda', 'pages']

/** What a program needs from the place it runs (manifest/1 `needs`). */
export interface Needs {
  listen: boolean
  /** Serves HTTP: a `server` with routes, or agents exposed as endpoints. */
  http: boolean
  /** Streams agent replies as server-sent events. */
  sse: boolean
  /** Holds WebSocket connections: explicit `ws` routes, `/agents/<Name>/ws`, voice agents. */
  ws: boolean
  /** A `voice agent` exposed over a WebSocket. */
  voice: boolean
  /** Serves `/mcp`. */
  mcp: boolean
  /** Pauses on model calls, fetch and sleep (WebAssembly JSPI). */
  jspi: boolean
  /** Calls out with fetch (models included). */
  fetch: boolean
  /** An agent with `code: true` compiles Tin at run time: Workers forbid compiling wasm from bytes. */
  codegen: boolean
  /** `import js/py/mcp`, `bedrock-sonic:` or anything else that needs Node itself. */
  node: boolean
  /** Raw TCP listening. */
  tcp: boolean
  /** `import py`: a python3 next to the program (additive to manifest/1; absent = false). */
  py?: boolean
}

export interface ManifestRoute {
  method: string
  path: string
  kind: 'http' | 'agent' | 'ws' | 'mcp'
  handler?: string
  agent?: string
  stream?: 'sse'
  voice?: boolean
  /** `ws "/p" { open/message/close }`: the program answers the socket itself (handler = __ws<i>) */
  handlers?: boolean
}

export interface ManifestAgent {
  name: string
  description: string
  voice: boolean
  model: string
  provider: string
  tools: string[]
  guarded: string[]
  endpoints: { http?: string; ws?: string; mcp?: string }
}

/** A secret the program reads at run time: a NAME, never a value. `or`: other sets of names that also work. */
export interface ManifestSecret {
  name: string
  for: string
  required: boolean
  or?: string[][]
}

/** manifest.json, written by `tin build --target server` next to the handler (serve contract v1). */
export interface Manifest {
  tin: 'manifest/1'
  name: string
  source: string
  compiler: string
  files: { wasm: string; server: string; worker: string; node: string }
  server: { name: string; declared: boolean; port: number }
  routes: ManifestRoute[]
  agents: ManifestAgent[]
  /** agents the program declares that this build gives no endpoint (not in a server's `agents: [...]`) */
  unlisted?: string[]
  capabilities: { granted: string[]; used: string[] }
  secrets: ManifestSecret[]
  env: string[]
  needs: Needs
  limits: { maxBodyBytes: number; requestTimeoutMs: number; maxConcurrent: number; memoryPages: number }
}

/** An agent's automatic WebSocket endpoint (dropped, not an error, where the target has no WebSockets). */
export function isAutoWs(m: Manifest, r: ManifestRoute): boolean {
  return r.kind === 'ws' && !r.voice && !!r.agent && m.agents.some((a) => a.name === r.agent && a.endpoints.ws === r.path) && r.path === `/agents/${r.agent}/ws`
}

/** The manifest a target actually serves: auto agent WebSocket endpoints removed where there are none. */
export function forTarget(m: Manifest, target: Target): Manifest {
  if (TARGETS[target].ws === 'yes') return m
  const routes = m.routes.filter((r) => !isAutoWs(m, r))
  const agents = m.agents.map((a) => (a.endpoints.ws === `/agents/${a.name}/ws` && !a.voice ? { ...a, endpoints: { ...a.endpoints, ws: undefined } } : a))
  return { ...m, routes, agents, needs: { ...m.needs, ws: routes.some((r) => r.kind === 'ws') } }
}

export type Support = 'yes' | 'no' | 'partial'

export interface TargetInfo {
  label: string
  /** How a person deploys it with one click (a Deploy button, a quick-create link), if there is one. */
  oneClick: string
  http: Support
  ws: Support
  /** Runs Node (so `import js` modules and Node-only providers work). */
  node: Support
  /** A python3 can live next to the program. */
  python: boolean
  /** Where the platform keeps secrets, and the command that writes one. */
  secrets: string
  /** What `tin build --target` writes. */
  output: string
  note: string
  /** Verified by a real deploy from this repo (true), or built and run locally only (false). */
  live: boolean
}

export const TARGETS: Record<Target, TargetInfo> = {
  cloudflare: {
    label: 'Cloudflare Workers',
    oneClick: 'Deploy to Cloudflare button',
    http: 'yes',
    ws: 'yes',
    node: 'partial',
    python: false,
    secrets: 'Worker secrets (wrangler secret put NAME)',
    output: 'worker.js, app.wasm, wrangler.toml',
    note: 'WebAssembly with JSPI runs in Workers, so agents pause on model calls the same way they do in Node. WebSockets are held by the Worker; Durable Objects when a connection must outlive one request.',
    live: true,
  },
  vercel: {
    label: 'Vercel Functions',
    oneClick: 'Deploy with Vercel button',
    http: 'yes',
    ws: 'no',
    node: 'yes',
    python: false,
    secrets: 'Environment variables, encrypted (vercel env add NAME production)',
    output: 'api/index.js, app.wasm, vercel.json',
    note: 'Streaming responses (SSE) work. Functions do not hold WebSockets.',
    live: true,
  },
  cloudrun: {
    label: 'Google Cloud Run',
    oneClick: 'Run on Google Cloud button',
    http: 'yes',
    ws: 'yes',
    node: 'yes',
    python: true,
    secrets: 'Secret Manager, mounted as env (gcloud run deploy --set-secrets NAME=NAME:latest)',
    output: 'Dockerfile, server.js, app.wasm',
    note: 'A container running Node. WebSockets and voice agents work; requests time out after 60 minutes.',
    live: false,
  },
  azure: {
    label: 'Azure Functions',
    oneClick: 'Deploy to Azure button (Bicep template)',
    http: 'yes',
    ws: 'no',
    node: 'yes',
    python: false,
    secrets: 'App settings, or Key Vault references (az functionapp config appsettings set)',
    output: 'host.json, src/functions/tin.js, app.wasm, azuredeploy.bicep',
    note: 'HTTP functions stream responses. Functions do not hold WebSockets; the same container as cloudrun runs on Azure Container Apps and does.',
    live: false,
  },
  lambda: {
    label: 'AWS Lambda (Function URL)',
    oneClick: 'CloudFormation quick-create link',
    http: 'yes',
    ws: 'no',
    node: 'yes',
    python: false,
    secrets: 'Function environment variables from a NoEcho template parameter',
    output: 'index.mjs, app.wasm, template.yaml',
    note: 'A Function URL with response streaming carries SSE. WebSockets on API Gateway are a different model (one invocation per message), so Tin does not target them.',
    live: false,
  },
  pages: {
    label: 'GitHub Pages (static)',
    oneClick: '',
    http: 'no',
    ws: 'no',
    node: 'no',
    python: false,
    secrets: 'none: a static site has no secrets; visitors bring their own model key',
    output: 'index.html, page.js, app.wasm, tin/ (the runtime)',
    note: 'A static page that runs main() in the visitor\'s browser. No server, no routes; a model key is typed in by the visitor, kept in the page\'s memory only and sent only to that model\'s API. Agents, sleep and fetch need Chrome or Edge 137+ (JSPI).',
    live: false,
  },
}

export interface TargetError {
  code: 'target-http' | 'target-ws' | 'target-ws-handlers' | 'target-tcp' | 'target-voice' | 'target-codegen' | 'target-py' | 'target-node' | 'target-model' | 'target-agents'
  message: string
  /** What to do instead: a target that works, or a change to the program. */
  fix: string
}

const wsTargets = () => TARGET_NAMES.filter((t) => TARGETS[t].ws === 'yes')
const list = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`)

/** Every feature the program needs that the target lacks. Empty = it can deploy there. */
export function checkTarget(manifest: Manifest, target: Target): TargetError[] {
  const t = TARGETS[target]
  const m = forTarget(manifest, target)
  const errs: TargetError[] = []
  const name = t.label
  const routes = m.routes.filter((r) => r.kind === 'http').length
  if (target === 'pages') {
    // a page runs main() in the visitor's browser; anything that answers requests is a server
    const served = m.routes.filter((r) => !(r.kind === 'http' && r.handler === 'main'))
    if (m.server.declared || served.length) errs.push({ code: 'target-http', message: `GitHub Pages serves static files; this program is a server (${m.server.declared ? `server ${m.server.name}, ` : ''}${served.length} route${served.length === 1 ? '' : 's'}${m.agents.length ? `, ${m.agents.length} agent endpoint${m.agents.length === 1 ? '' : 's'}` : ''})`, fix: "deploy the server with --target cloudflare (or vercel, cloudrun, azure, lambda); pages is for a program whose main() runs in the visitor's browser" })
    if (m.needs.node) errs.push({ code: 'target-node', message: 'this program needs Node itself (`import js`, `import py`, `import mcp` or a bedrock-sonic: voice model), and a web page has no Node', fix: 'deploy it as a server: --target cloudrun or vercel' })
    if (m.needs.codegen) errs.push({ code: 'target-codegen', message: 'an agent with `code: true` compiles the Tin it writes, and the page ships the runtime without the compiler', fix: 'open it in the playground (which has the compiler), or deploy with --target vercel or cloudrun' })
    return errs
  }
  if (m.needs.tcp) errs.push({ code: 'target-tcp', message: `${name} cannot listen on raw TCP; only HTTP${t.ws === 'yes' ? ' and WebSockets' : ''} reach the program`, fix: target === 'cloudrun' ? 'Cloud Run only routes HTTP and WebSockets to a container; run it on a VM' : 'serve it over HTTP or WebSockets, or run it on a VM' })
  if (m.needs.ws && t.ws !== 'yes') {
    const ws = m.routes.filter((r) => r.kind === 'ws')
    const voice = ws.some((r) => r.voice)
    const why = target === 'vercel' ? 'Vercel functions do not hold WebSockets' : target === 'azure' ? 'Azure Functions do not hold WebSockets (Azure Container Apps do: build --target cloudrun and run that image there)' : target === 'lambda' ? 'a Lambda Function URL does not hold WebSockets, and API Gateway WebSockets call a function once per message, which a Tin ws route does not fit' : `${name} does not hold WebSockets`
    errs.push({ code: voice ? 'target-voice' : 'target-ws', message: `${voice ? 'a voice agent talks over a WebSocket' : 'this program has WebSocket routes'} (${ws.map((r) => `ws "${r.path}"`).join(', ')}), and ${why}`, fix: `use --target ${ws.some((r) => r.handlers) ? 'cloudrun' : list(wsTargets())}; or remove the ws route${ws.length === 1 ? '' : 's'}` })
  }
  // ws "/p" { ... }: every connection of the server in one process (its topics, each connection's data, the hub)
  const handlers = m.routes.filter((r) => r.kind === 'ws' && r.handlers)
  if (handlers.length && t.ws === 'yes' && target !== 'cloudrun') errs.push({ code: 'target-ws-handlers', message: `this program answers WebSockets itself (${handlers.map((r) => `ws "${r.path}"`).join(', ')}), which keeps every connection of the server in one process (its topics and each connection's data); ${name} spreads connections over isolates that share nothing (Durable Objects are not wired to Tin yet)`, fix: 'use --target cloudrun (one container; set max instances to 1, topics do not cross instances), or tin build --native and run it on a VM' })
  if (m.needs.codegen && target === 'cloudflare') errs.push({ code: 'target-codegen', message: 'an agent with `code: true` compiles the Tin it writes at run time, and Cloudflare Workers forbid compiling WebAssembly from bytes', fix: 'use --target vercel, cloudrun, azure or lambda (all run Node), or drop `code: true` and give the agent tools instead' })
  if (m.needs.py && !t.python) errs.push({ code: 'target-py', message: `\`import py\` starts a python3 process, and ${name} has none next to the program`, fix: 'use --target cloudrun (the container installs python3), or move the Python part behind an HTTP endpoint and call it with fetch' })
  if (m.needs.node && t.node !== 'yes') errs.push({ code: 'target-node', message: `this program needs Node itself (\`import js\`, \`import py\`, \`import mcp\` or a bedrock-sonic: voice model), and ${name} runs only the parts of Node its compatibility layer has`, fix: 'use --target cloudrun (a container, also holds WebSockets) or vercel, azure, lambda (HTTP only); for a voice agent on Workers pick openai-realtime: or gemini-live:' })
  return errs
}

/** Render target errors the way compile errors read: what, why, fix. */
export function formatTargetErrors(file: string, target: Target, errs: TargetError[]): string {
  return errs.map((e) => `error[${e.code}]: ${e.message}\n  --> ${file} (--target ${target})\n  = fix: ${e.fix}`).join('\n\n')
}

/** Environment variables a model string reads: the key first. `provider:model`, `a | b`, `route(...)`. */
export function secretsForModel(model: string): string[] {
  const out: string[] = []
  for (const m of model.match(/[a-z][a-z0-9-]*:[^\s|;(),"]+|\bclaude[-\w.]*/g) ?? []) {
    const prefix = m.startsWith('claude') ? 'anthropic' : m.slice(0, m.indexOf(':'))
    const p = providerInfo.find((x) => x.prefix === prefix)
    if (p && !p.local) out.push(p.env[0])
    const v = voiceProviderInfo.find((x) => x.example.startsWith(prefix + ':'))
    if (v) out.push(...v.env)
  }
  return [...new Set(out)]
}
