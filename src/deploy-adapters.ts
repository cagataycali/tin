// The thin per-platform wrappers around one Tin server build (serve contract v1, /ref/server).
//
// `tin build --target server` writes dist/{app.wasm, server.js, worker.js, node.js, manifest.json}.
// Each function here returns the few extra files a platform needs around that, as text. Decisions:
// - Every adapter calls the same `createHandler({ wasm, manifest, env })` from server.js and hands
//   it a web `Request`; only the edges differ (how a platform delivers a request, holds a socket,
//   streams a body). Nothing about routing or agents lives here.
// - Secrets are names. Configs list which variables to set and how; values only ever go to the
//   platform's secret store through `tin deploy` (src/deploy-run.ts). tests/deploy-adapters.test.ts
//   builds every target with fake key values in the environment and greps the output for them.
// - Workers get the wasm as an imported module (no runtime compile there); Node targets compile it
//   once per process with `new WebAssembly.Module`. A fresh instance per request is createHandler's job.
// - Node 24+ everywhere a Node runs: that is where JSPI is on by default.
// Browser-safe (plain strings, no Node imports).

import { forTarget, TARGETS } from './deploy.ts'
import type { Manifest, Target } from './deploy.ts'

export interface OutFile {
  path: string
  content: string
}

/** Platform resource name: `tin-<name>`, lowercase letters, digits and dashes, at most 63 characters. */
export function resourceName(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-') || 'app'
  return ('tin-' + slug.replace(/^tin-/, '')).slice(0, 63).replace(/-+$/, '')
}

const requiredSecrets = (m: Manifest) => m.secrets.filter((s) => s.required).map((s) => s.name)
const allSecrets = (m: Manifest) => [...new Set(m.secrets.flatMap((s) => [s.name, ...(s.or ?? []).flat()]))]
const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n'
const methods = (m: Manifest) => [...new Set(['GET', 'POST', 'OPTIONS', ...m.routes.map((r) => r.method.toUpperCase())])]

/** The Node-side entry every Node function target shares: one compiled module per process. */
const nodeHandler = (up: string) => `import { readFileSync } from 'node:fs'
import { createHandler } from '${up}server.js'

const read = (f) => readFileSync(new URL('${up}' + f, import.meta.url))
const manifest = JSON.parse(read('manifest.json'))
const wasmBytes = read(manifest.files.wasm)
const wasm = new WebAssembly.Module(wasmBytes)
// secrets come from the platform's environment at run time; none are in this file.
// wasmBytes: plain routes reuse zeroed wasm memories (src/serve-pool.ts); each request is still a fresh instance
export const tin = createHandler({ wasm, wasmBytes, manifest, env: (name) => process.env[name] })
`

function cloudflare(m: Manifest): OutFile[] {
  const secrets = allSecrets(m)
  return [{
    path: 'wrangler.toml',
    content: `# Cloudflare Workers config for ${m.source}, written by tin build --target cloudflare.
# Deploy: tin deploy --target cloudflare   (or: npx wrangler deploy)
name = "${resourceName(m.name)}"
main = "worker.js"
compatibility_date = "2026-11-01"
workers_dev = true
${secrets.length ? `\n# Secrets (never in this file): tin deploy asks for them, or set each one with\n${secrets.map((s) => `#   npx wrangler secret put ${s}`).join('\n')}\n` : ''}`,
  }]
}

function vercel(m: Manifest): OutFile[] {
  const handlerFile = `// Vercel Function (Node runtime) for ${m.source}, written by tin build --target vercel.
${nodeHandler('../lib/')}
const handle = (req) => tin.fetch(req)
${methods(m).map((x) => `export const ${x} = handle`).join('\n')}
`
  return [
    { path: 'api/index.js', content: handlerFile },
    {
      path: 'vercel.json',
      content: json({
        $schema: 'https://openapi.vercel.sh/vercel.json',
        // no framework: only api/ functions (a detected 'Node server' preset wants a top-level server file)
        framework: null,
        rewrites: [{ source: '/(.*)', destination: '/api' }],
        functions: { 'api/index.js': { includeFiles: 'lib/**', maxDuration: Math.min(800, Math.ceil(m.limits.requestTimeoutMs / 1000)) } },
      }),
    },
    { path: 'package.json', content: json({ name: resourceName(m.name), private: true, type: 'module', engines: { node: '24.x' } }) },
  ]
}

function cloudrun(m: Manifest): OutFile[] {
  const secrets = allSecrets(m)
  const required = requiredSecrets(m)
  return [
    {
      path: 'Dockerfile',
      content: `# Container for ${m.source}, written by tin build --target cloudrun. Runs anywhere a container runs
# (Cloud Run, Azure Container Apps, Fly, a VM). Listens on $PORT (Cloud Run sets it), default ${m.server.port}.
FROM node:24-slim
${m.needs.py ? 'RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/*\n' : ''}WORKDIR /app
COPY . .
ENV NODE_ENV=production PORT=${m.server.port}
EXPOSE ${m.server.port}
USER node
CMD ["node", "${m.files.node}"]
`,
    },
    { path: '.dockerignore', content: '.env\n.env.*\n*.tape.json\nnode_modules\n' },
    {
      // the "Run on Google Cloud" button reads app.json; it prompts for each env value at deploy time
      path: 'app.json',
      content: json({
        name: resourceName(m.name),
        env: Object.fromEntries(required.map((s) => [s, { description: `${s} for ${m.secrets.find((x) => x.name === s)?.for ?? 'the program'} (stored as a Cloud Run env var by the button; tin deploy uses Secret Manager)`, required: true }])),
        options: { 'allow-unauthenticated': true, memory: '512Mi', port: m.server.port },
      }),
    },
    {
      path: 'deploy.sh',
      content: `#!/bin/sh
# Deploy ${m.source} to Cloud Run with gcloud, secrets from Secret Manager (create each one once:
#   printf %s "$VALUE" | gcloud secrets create NAME --data-file=-   ).
set -e
gcloud run deploy ${resourceName(m.name)} --source . --allow-unauthenticated --port ${m.server.port} --timeout ${Math.ceil(m.limits.requestTimeoutMs / 1000)}s${secrets.length ? ` \\\n  --set-secrets ${secrets.filter((s) => required.includes(s)).map((s) => `${s}=${s}:latest`).join(',')}` : ''} "$@"
`,
    },
  ]
}

function azure(m: Manifest): OutFile[] {
  const required = requiredSecrets(m)
  const fn = `// Azure Functions (Node v4 programming model) for ${m.source}, written by tin build --target azure.
import { app } from '@azure/functions'
${nodeHandler('../../')}
app.setup({ enableHttpStream: true })
app.http('tin', {
  methods: ${JSON.stringify(methods(m).filter((x) => ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'].includes(x)))},
  authLevel: 'anonymous',
  route: '{*path}',
  handler: async (req) => {
    const init = { method: req.method, headers: req.headers }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      init.body = req.body
      init.duplex = 'half'
    }
    const res = await tin.fetch(new Request(req.url, init))
    return { status: res.status, headers: Object.fromEntries(res.headers), body: res.body ?? undefined }
  },
})
`
  const params = required.map((s) => `@secure()\nparam ${bicepName(s)} string`).join('\n')
  const settings = required.map((s) => `        { name: '${s}', value: ${bicepName(s)} }`).join('\n')
  return [
    { path: 'src/functions/tin.js', content: fn },
    { path: 'host.json', content: json({ version: '2.0', extensions: { http: { routePrefix: '' } }, functionTimeout: '00:10:00' }) },
    { path: 'package.json', content: json({ name: resourceName(m.name), private: true, type: 'module', main: 'src/functions/*.js', engines: { node: '>=24' }, dependencies: { '@azure/functions': '^4.7.0' } }) },
    {
      path: 'azuredeploy.bicep',
      content: `// Azure Functions app for ${m.source} (Linux consumption plan, Node 24), written by tin build --target azure.
// Secrets are @secure() parameters: the portal's Deploy to Azure form asks for them, they become app settings.
// Deploy: az deployment group create -g <group> -f azuredeploy.bicep, then func azure functionapp publish <name>
param name string = '${resourceName(m.name)}'
param location string = resourceGroup().location
${params}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: take(replace('st\${uniqueString(resourceGroup().id, name)}', '-', ''), 24)
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
}

resource plan 'Microsoft.Web/serverfarms@2023-12-01' = {
  name: '\${name}-plan'
  location: location
  sku: { name: 'Y1', tier: 'Dynamic' }
  properties: { reserved: true }
}

resource site 'Microsoft.Web/sites@2023-12-01' = {
  name: name
  location: location
  kind: 'functionapp,linux'
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: 'Node|24'
      appSettings: [
        { name: 'AzureWebJobsStorage', value: 'DefaultEndpointsProtocol=https;AccountName=\${storage.name};AccountKey=\${storage.listKeys().keys[0].value}' }
        { name: 'FUNCTIONS_EXTENSION_VERSION', value: '~4' }
        { name: 'FUNCTIONS_WORKER_RUNTIME', value: 'node' }
${settings}
      ]
    }
  }
}

output url string = 'https://\${site.properties.defaultHostName}'
`,
    },
  ]
}
const bicepName = (s: string) => s.toLowerCase().replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase())

function lambda(m: Manifest): OutFile[] {
  const required = requiredSecrets(m)
  const fn = `// AWS Lambda handler (Function URL, response streaming) for ${m.source}, written by tin build --target lambda.
${nodeHandler('./')}
// a Function URL event (payload 2.0) → a web Request; the Response body streams back as it is written
export const handler = awslambda.streamifyResponse(async (event, out) => {
  const h = event.headers ?? {}
  const url = \`https://\${h.host ?? event.requestContext?.domainName ?? 'localhost'}\${event.rawPath ?? '/'}\${event.rawQueryString ? '?' + event.rawQueryString : ''}\`
  const method = event.requestContext?.http?.method ?? 'GET'
  const headers = new Headers(h)
  if (event.cookies?.length) headers.set('cookie', event.cookies.join('; '))
  const body = event.body === undefined || method === 'GET' || method === 'HEAD' ? undefined : event.isBase64Encoded ? Buffer.from(event.body, 'base64') : event.body
  const res = await tin.fetch(new Request(url, { method, headers, body }))
  const stream = awslambda.HttpResponseStream.from(out, { statusCode: res.status, headers: Object.fromEntries(res.headers) })
  if (res.body) for await (const chunk of res.body) stream.write(chunk)
  stream.end()
})
`
  const params = required.map((s) => `  ${cfnName(s)}:\n    Type: String\n    NoEcho: true\n    Description: ${s} (kept as a function environment variable)`).join('\n')
  const env = required.map((s) => `          ${s}: !Ref ${cfnName(s)}`).join('\n')
  return [
    { path: 'index.mjs', content: fn },
    {
      path: 'template.yaml',
      content: `# AWS SAM template for ${m.source}, written by tin build --target lambda.
# Deploy: sam deploy --guided  (asks for each NoEcho parameter; values never go in this file)
AWSTemplateFormatVersion: '2010-09-09'
Transform: AWS::Serverless-2016-10-31
Description: ${resourceName(m.name)}, a Tin server
${params ? `Parameters:\n${params}\n` : ''}Resources:
  TinFunction:
    Type: AWS::Serverless::Function
    Properties:
      FunctionName: ${resourceName(m.name)}
      CodeUri: .
      Handler: index.handler
      Runtime: nodejs24.x
      Architectures: [arm64]
      MemorySize: 512
      Timeout: ${Math.min(900, Math.ceil(m.limits.requestTimeoutMs / 1000))}
${env ? `      Environment:\n        Variables:\n${env}\n` : ''}      FunctionUrlConfig:
        AuthType: NONE
        InvokeMode: RESPONSE_STREAM
Outputs:
  Url:
    Value: !GetAtt TinFunctionUrl.FunctionUrl
`,
    },
  ]
}
const cfnName = (s: string) => s.toLowerCase().split('_').map((w) => w[0].toUpperCase() + w.slice(1)).join('')

// GitHub Pages: a page that runs main() in the visitor's browser. Keys are typed by the visitor, kept in
// a JS variable (not localStorage, not the URL) and handed to the model provider only.
function pages(m: Manifest): OutFile[] {
  const keys = m.secrets.map((s) => s.name)
  const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(m.name)}</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 46rem; margin: 2rem auto; padding: 0 1rem; color: #1c1b19; background: #fbfaf7 }
  @media (prefers-color-scheme: dark) { body { color: #ecebe6; background: #161513 } input { background: #222; color: inherit } }
  pre { background: rgba(127,127,127,.12); padding: 1rem; border-radius: 6px; white-space: pre-wrap; min-height: 3rem }
  label { display: block; margin: .5rem 0 } input { font: inherit; width: 100%; padding: .3rem; box-sizing: border-box }
  button { font: inherit; padding: .4rem 1rem } .note { color: #77736a; font-size: .9rem }
</style>
</head>
<body>
<main>
<h1>${esc(m.name)}</h1>
<p class="note">A <a href="https://tin.ad/docs/">Tin</a> program, running in this page as WebAssembly. Nothing is sent to a server except the model calls the program makes.</p>
${keys.length ? `<form id="keys">
${keys.map((k) => `<label>${esc(k)} <input name="${esc(k)}" type="password" autocomplete="off" spellcheck="false"></label>`).join('\n')}
<p class="note">Your key stays in this tab's memory and goes only to that model's API. It is not saved.</p>
</form>
` : ''}<button id="run" type="button">Run</button>
<p id="jspi" class="note" hidden>This browser cannot pause WebAssembly (JSPI), so agents, sleep and fetch will not run. Chrome or Edge 137+ can.</p>
<pre id="out" aria-live="polite"></pre>
</main>
<script type="module" src="./page.js"></script>
</body>
</html>
`
  const js = `// Runs ${m.source} in the page: a fresh instance per Run, output into #out.
import { instantiate, describeError, hasJSPI } from './tin/runtime.js'
import { envModels } from './tin/env-models.js'

const out = document.getElementById('out')
const button = document.getElementById('run')
if (!hasJSPI) document.getElementById('jspi').hidden = false
const module = WebAssembly.compileStreaming(fetch('./${m.files.wasm}'))

button.addEventListener('click', async () => {
  const form = document.getElementById('keys')
  const keys = form ? Object.fromEntries(new FormData(form)) : {}
  const env = (name) => keys[name] || undefined
  out.textContent = ''
  button.disabled = true
  try {
    const instance = await instantiate(await module, { write: (t) => (out.textContent += t), env, models: envModels(env, { browser: true }), approve: async (tool, input) => confirm(\`Allow \${tool}(\${JSON.stringify(input)})?\`) })
    await instance.run()
  } catch (e) {
    out.textContent += '\\n' + describeError(e)
  } finally {
    button.disabled = false
  }
})
`
  return [{ path: 'index.html', content: html }, { path: 'page.js', content: js }, { path: '.nojekyll', content: '' }]
}

/** Where the server build sits inside dist/ for a target. Vercel treats a top-level server.js as a
 *  whole-app entry (and rejects ours: "the default export must be a function or server", found live),
 *  so there it lives under lib/ and api/index.js imports it. */
export function baseDir(target: Target): string {
  return target === 'vercel' ? 'lib/' : ''
}

/** The extra files for a target. Call only after checkTarget(m, target) is empty. */
export function adapterFiles(manifest: Manifest, target: Target, repo?: RepoRef): OutFile[] {
  const m = forTarget(manifest, target)
  const files = target === 'cloudflare' ? cloudflare(m) : target === 'vercel' ? vercel(m) : target === 'cloudrun' ? cloudrun(m) : target === 'azure' ? azure(m) : target === 'lambda' ? lambda(m) : pages(m)
  return [...files, { path: baseDir(target) + 'manifest.json', content: json(m) }, { path: 'DEPLOY.md', content: deployNotes(m, target, repo) }]
}

/** A GitHub repo URL and the folder in it that holds this build: `https://github.com/o/r/tree/main/deploy/vercel`. */
export interface RepoRef {
  repo: string
  branch?: string
  dir?: string
}

const treeUrl = (r: RepoRef) => {
  const base = r.repo.replace(/\.git$/, '').replace(/\/+$/, '')
  return r.dir ? `${base}/tree/${r.branch ?? 'main'}/${r.dir.replace(/^\/+|\/+$/g, '')}` : base
}

/** The one-click button for a target, as Markdown, or why there is none. The build must be committed at r.dir. */
export function deployButton(m: Manifest, target: Target, r: RepoRef): { markdown?: string; why?: string } {
  const url = encodeURIComponent(treeUrl(r))
  const secrets = requiredSecrets(m)
  if (target === 'cloudflare') return { markdown: `[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=${url})` }
  if (target === 'vercel') {
    const q = [`repository-url=${url}`, `project-name=${resourceName(m.name)}`, `repository-name=${resourceName(m.name)}`]
    if (secrets.length) q.push(`env=${secrets.join(',')}`, `envDescription=${encodeURIComponent('Model keys, stored as encrypted environment variables')}`)
    return { markdown: `[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?${q.join('&')})` }
  }
  if (target === 'cloudrun') {
    const base = encodeURIComponent(r.repo.replace(/\.git$/, ''))
    return { markdown: `[![Run on Google Cloud](https://deploy.cloud.run/button.svg)](https://deploy.cloud.run/?git_repo=${base}${r.dir ? `&dir=${encodeURIComponent(r.dir)}` : ''}${r.branch ? `&revision=${encodeURIComponent(r.branch)}` : ''})` }
  }
  if (target === 'azure') return { why: 'the Deploy to Azure button needs an ARM JSON template at a public raw URL plus a code package URL; this build has a Bicep template: az deployment group create -f azuredeploy.bicep, then func azure functionapp publish' }
  if (target === 'lambda') return { why: 'a CloudFormation quick-create link needs the template and code in an S3 bucket; with the SAM CLI: sam deploy --guided' }
  return { why: 'GitHub Pages has no deploy button: push the folder to a gh-pages branch or a Pages workflow' }
}

function deployNotes(m: Manifest, target: Target, r?: RepoRef): string {
  const t = TARGETS[target]
  const secrets = requiredSecrets(m)
  const button = r ? deployButton(m, target, r) : undefined
  return `# ${m.name} on ${t.label}

Built by \`tin build ${m.source} --target ${target}\`. Files: ${t.output}.
${button?.markdown ? `\n${button.markdown}\n` : button?.why ? `\nNo one-click button: ${button.why}.\n` : ''}
- Deploy: \`tin deploy ${m.source} --target ${target}\`${t.oneClick ? ` or the ${t.oneClick}` : ''}.
- Secrets: ${secrets.length ? secrets.map((s) => `\`${s}\``).join(', ') : 'none'}. They go to ${t.secrets}. They are not in any file here.
- ${t.note}
- Verified ${t.live ? 'by a real deploy from the Tin repo' : 'locally only (built and run with a stand-in for the platform); not yet deployed for real from the Tin repo'}.
`
}
