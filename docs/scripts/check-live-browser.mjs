// Live browser check (opt in, never part of the build): the playground runs an agent example
// against a REAL model from headless Chromium (JSPI, Chrome >= 137), with a key you bring.
//   TIN_LIVE_BROWSER_KEY=<key> TIN_LIVE_BROWSER_PROVIDER=<playground provider> \
//   [TIN_LIVE_BROWSER_MODEL=<provider:model>] [TIN_LIVE_BROWSER_BASE=<base URL>] npm --prefix docs run check:live-browser
// Needs a built site (npm run docs:build). Without a key it skips. The key is typed into the page
// only: it is never printed, and the check fails if it shows up in the URL or in localStorage.
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { chromium } from 'playwright'

const E = process.env
const key = E.TIN_LIVE_BROWSER_KEY
if (!key) { console.log('check-live-browser: no TIN_LIVE_BROWSER_KEY; skipping'); process.exit(0) }
const provider = E.TIN_LIVE_BROWSER_PROVIDER || 'openai'
const scrub = (s) => String(s).split(key).join('***')

const dist = new URL('../dist/', import.meta.url).pathname
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.json': 'application/json' }
const server = createServer(async (req, res) => {
  let path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  if (!path.startsWith('/docs/')) { res.writeHead(404).end(); return }
  path = join(dist, path.slice(5))
  try { if ((await stat(path)).isDirectory()) path = join(path, 'index.html') } catch {}
  try { res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(await readFile(path)) }
  catch { res.writeHead(404).end('not found') }
}).listen(0)
const root = `http://localhost:${server.address().port}/docs/`

const browser = await chromium.launch()
console.log(`check-live-browser: ${browser.version()} (${provider})`)
const fails = []
const run = async (example, expect) => {
  const ctx = await browser.newContext()
  const p = await ctx.newPage()
  const errors = [], hosts = new Set(), cors = []
  p.on('pageerror', (e) => errors.push(e.message))
  p.on('console', (m) => { if (/CORS|Access-Control/i.test(m.text())) cors.push(m.text()) })
  p.on('request', (r) => { const u = new URL(r.url()); if (u.hostname !== 'localhost') hosts.add(u.hostname) })
  await p.goto(root + 'play/#ex=' + encodeURIComponent(example))
  await p.click('#more summary')
  await p.selectOption('#approve', 'yes')
  await p.click('#byok summary')
  await p.selectOption('#provider', provider)
  await p.fill('#apikey', key)
  if (E.TIN_LIVE_BROWSER_BASE) await p.fill('#baseurl', E.TIN_LIVE_BROWSER_BASE)
  await p.click('#to-claude')
  if (E.TIN_LIVE_BROWSER_MODEL) await p.fill('#source', (await p.inputValue('#source')).replace(/model:\s*"[^"]*"/g, `model: "${E.TIN_LIVE_BROWSER_MODEL}"`))
  const t0 = Date.now()
  await p.click('#run')
  await p.waitForFunction(() => !document.querySelector('#run').dataset.running, null, { timeout: 120000 })
  const out = await p.textContent('#output')
  const problems = []
  if (!expect.test(out)) problems.push('unexpected output')
  if (/mock:/.test(out)) problems.push('the mock answered')
  if (p.url().includes(key)) problems.push('key in the URL')
  if (await p.evaluate((k) => Object.values(localStorage).some((v) => v.includes(k)), key)) problems.push('key in localStorage without "remember"')
  if (errors.length) problems.push('page error: ' + errors[0])
  console.log(`  ${problems.length ? '✗' : '✓'} ${example}: ${Date.now() - t0} ms, hosts ${[...hosts].join(', ') || 'none'}${cors.length ? ', CORS: ' + scrub(cors[0]).slice(0, 160) : ''}`)
  console.log(scrub(out).trim().split('\n').slice(-6).map((l) => '      ' + l.slice(0, 160)).join('\n'))
  if (problems.length) fails.push(`${example}: ${problems.join('; ')}`)
  await ctx.close()
}
await run('agents/01-tools', /42/)
await run('agents/02-typed', /^(?![\s\S]*panic)[\s\S]*Order \{/)
await browser.close()
server.close()
if (fails.length) { console.log('check-live-browser: FAIL\n  ' + fails.join('\n  ')); process.exit(1) }
console.log('check-live-browser: pass')
