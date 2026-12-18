// Runs the landing page's agent (/docs/live/, framed by tin.ad) on the real in-browser model, in Google Chrome with
// WebGPU, and writes down what happened: what each message made the model call, and what it answered. Right or wrong.
// Needs the built docs and site (npm --prefix docs run build, npm run site:build), Google Chrome, and playwright from
// docs/node_modules. The first run on a new profile downloads the model from huggingface.co; the download size the page
// states (site/data/live-demo.json, "downloadedMB") is measured then and kept otherwise.
//   node site/live-check.mjs [--model tin:0.8b] [--profile DIR] [--out site/data/live-demo.json] [--shots DIR]
// The browser check that downloads nothing is site/demo-check.mjs.
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join, extname, dirname } from 'node:path'
import { tmpdir, cpus, release } from 'node:os'

const root = join(import.meta.dirname, '..')
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1] }
const model = arg('--model', 'tin:0.8b'), profile = arg('--profile', join(tmpdir(), 'tin-live-profile')), out = arg('--out'), shots = arg('--shots')
const { chromium } = await import(process.env.PLAYWRIGHT ?? join(root, 'docs/node_modules/playwright/index.mjs'))
/** What a visitor might type; "answer" is what they press if the model asks to pay. */
const PROMPTS = [
  { message: "Check the price of 'bread', then pay 'bakery' 4 euros.", answer: 'Yes' },
  { message: 'How much is a bread?', answer: 'Yes' },
  { message: 'Pay the florist 25 euros.', answer: 'No' },
  { message: "Check the price of 'bread', then pay 'bakery' 4 euros.", answer: 'No' }, // the other branch of the replay
]

const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm', '.json': 'application/json' }
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  let file = path.startsWith('/docs/') ? join(root, 'docs/dist', path.slice(5)) : join(root, 'site/dist', path)
  try {
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html')
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(await readFile(file))
  } catch { res.writeHead(404).end('not found') }
})
await new Promise((r) => server.listen(Number(process.env.PORT ?? 8793), '127.0.0.1', r)) // a fixed port keeps the cache
const base = `http://localhost:${server.address().port}`

const ctx = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: !process.env.HEADFUL, args: ['--enable-unsafe-webgpu'], viewport: { width: 1100, height: 700 } })
const page = ctx.pages()[0] ?? await ctx.newPage()
const problems = [], hosts = new Set()
page.on('pageerror', (e) => problems.push('page error: ' + e.message))
let bytes = 0
ctx.on('request', (r) => { const u = new URL(r.url()); if (u.protocol.startsWith('http') && u.hostname !== 'localhost') hosts.add(u.hostname) })
ctx.on('requestfinished', async (r) => { if (new URL(r.url()).hostname !== 'localhost') bytes += (await r.sizes().catch(() => ({ responseBodySize: 0 }))).responseBodySize })

const runs = []
for (const [n, { message, answer }] of PROMPTS.entries()) {
  await page.goto(base + '/docs/live/')
  await page.waitForFunction(() => !document.querySelector('#run').disabled, null, { timeout: 15000 })
  if (hosts.size && !n) problems.push('requests before any click: ' + [...hosts].join(', '))
  const options = await page.$$eval('.model-pick option', (os) => os.filter((o) => !o.disabled).map((o) => o.value))
  if (!options.includes(model)) throw new Error(`${model} cannot run here: ${await page.textContent('#status')}`)
  await page.selectOption('.model-pick', model)
  await page.fill('#message', message)
  const button = await page.textContent('#run'), started = Date.now()
  await page.click('#run')
  let asked, pressed
  for (;;) {
    const s = await page.evaluate(() => ({ ask: document.querySelector('.ask p')?.textContent, run: document.querySelector('#run').textContent, status: document.querySelector('#status').textContent }))
    if (s.ask) {
      asked ??= s.ask
      if (shots && !pressed) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: join(shots, `real-${n + 1}-asks.png`) }) }
      pressed = answer
      await page.click(`.ask button:text-is("${answer}")`)
    } else if (s.run !== 'Stop' && /Done|says no|did not/.test(s.status)) break
    if (Date.now() - started > 480_000) { problems.push(`run ${n + 1} did not end in 8 minutes: ${s.status}`); break }
    await new Promise((r) => setTimeout(r, 250))
  }
  const trace = await page.$eval('#trace', (e) => [...e.querySelectorAll('.e')].map((r) => `${r.firstElementChild.textContent}: ${r.lastElementChild.textContent}`))
  const run = { message, button, asked: asked ?? null, pressed: pressed ?? null, seconds: (Date.now() - started) / 1000, status: await page.textContent('#status'), trace }
  runs.push(run)
  console.log(JSON.stringify(run, null, 1))
  if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: join(shots, `real-${n + 1}.png`) }) }
}
const gpu = await page.evaluate(async () => { const a = await navigator.gpu?.requestAdapter(); return a ? `${a.info?.vendor ?? ''} ${a.info?.architecture ?? ''}`.trim() : 'none' })
const before = (() => { try { return JSON.parse(readFileSync(join(root, 'site/data/live-demo.json'), 'utf8')) } catch { return {} } })()
const downloadedMB = bytes > 100e6 ? Math.round(bytes / 1e6) : before.downloadedMB
const result = { date: new Date().toLocaleDateString('sv'), model, downloadedMB, machine: `${cpus()[0].model}, ${process.platform} ${release()}`, browser: `Chrome ${ctx.browser()?.version() ?? ''}`.trim(), gpu, hosts: [...hosts], problems, runs }
console.log(JSON.stringify({ ...result, runs: runs.length, downloadedThisTime: Math.round(bytes / 1e6) }))
if (out) { mkdirSync(dirname(join(root, out)), { recursive: true }); writeFileSync(join(root, out), JSON.stringify(result, null, 1) + '\n') }
await ctx.close()
server.close()
