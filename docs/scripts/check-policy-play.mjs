// The live walking demo in the playground: Chromium opens /play/#ex=policies/walk, presses Run, and the output must say
// the G1 walked (onnxruntime-web + MuJoCo wasm, the holosoma weights fetched from the Hub by hash). Needs the network
// on a fresh profile, so it is not part of the build: npm run check:policy-play (after astro build). Screenshot → $SHOT.
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { chromium } from 'playwright'
const dist = process.argv[2] ?? new URL('../dist/', import.meta.url).pathname
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.json': 'application/json', '.mjs': 'text/javascript' }
const server = createServer(async (req, res) => {
  let path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  if (!path.startsWith('/docs/')) { res.writeHead(404).end(); return }
  path = join(dist, path.slice(5))
  try { if ((await stat(path)).isDirectory()) path = join(path, 'index.html') } catch {}
  try { res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(await readFile(path)) } catch { res.writeHead(404).end('nf') }
}).listen(0)
const url = process.argv[3] ?? `http://localhost:${server.address().port}/docs/play/#ex=policies/walk`
const b = await chromium.launch()
const p = await b.newPage()
p.on('console', (m) => console.log('console:', m.text().slice(0, 200)))
p.on('pageerror', (e) => console.log('pageerror', e.message))
const t0 = Date.now()
await p.goto(url)
await p.waitForTimeout(1500)
await p.click('#run')
await p.waitForFunction(() => /pelvis at|panic|error/i.test(document.querySelector('#output')?.textContent ?? ''), null, { timeout: 240000 }).catch((e) => console.log('timeout', e.message))
console.log('state', await p.getAttribute('#status', 'data-state'), ((Date.now() - t0) / 1000).toFixed(1), 's')
if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT })
const out = await p.textContent('#output')
await b.close(); server.close()
const m = /pelvis at ([\d.]+) m, ([\d.-]+) m forward/.exec(out ?? '')
if (!m || Number(m[1]) < 0.7 || Number(m[2]) < 2.5) { console.error('check-policy-play: the G1 did not walk:', out); process.exit(1) }
console.log(`check-policy-play: ok (pelvis ${m[1]} m, ${m[2]} m forward)`)
