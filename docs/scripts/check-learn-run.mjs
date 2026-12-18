// Presses Run on every runnable snippet of every /learn chapter, in the chapter itself (LearnRun.astro), and
// requires the in-page result to match the output the build verified against the real CLI. Also checks Edit:
// a change runs and is labelled "edited", and Reset brings back the verified output. SKIP_UI=1 skips it.
import { createServer } from 'node:http'
import { readFile, readdir, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { chromium } from 'playwright'
import { offlineModels } from './offline-models.mjs'

if (process.env.SKIP_UI === '1') { console.log('check-learn-run: skipped (SKIP_UI=1)'); process.exit(0) }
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
offlineModels(browser)
// removed chapters are meta-refresh pages (docs/src/lib/moved.ts): skip them
const { readFileSync: readMoved } = await import('node:fs')
const chapters = (await readdir(join(dist, 'learn'), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name)
  .filter((d) => !readMoved(join(dist, 'learn', d, 'index.html'), 'utf8').includes('http-equiv="refresh"')).sort()
const fails = []
let total = 0, asked = 0

async function chapter(ctx, ch) {
  const p = await ctx.newPage()
  p.on('dialog', (d) => d.dismiss())   // prompts answered empty
  p.on('pageerror', (e) => fails.push(`${ch}: page error ${e.message}`))
  await p.goto(`${root}learn/${ch}/`)
  await p.$$eval('details', (ds) => ds.forEach((d) => (d.open = true)))   // task solutions run too
  const n = await p.$$eval('figure.learn-ex .learn-run', (b) => b.length)
  for (let i = 0; i < n; i++) {
    total++
    const fig = p.locator('figure.learn-ex:has(.learn-run)').nth(i)
    const file = await fig.getAttribute('data-tin-file')
    await fig.locator('.learn-run').click()
    try {
      // a guarded call asks under the snippet: answer No, like the build without --yes
      const deadline = Date.now() + 30000
      while (!(await fig.locator('.learn-status[data-state]').count()) && Date.now() < deadline) {
        if (await fig.locator('.learn-ask').count()) {
          asked++
          if (!(await p.evaluate(() => document.activeElement?.classList.contains('learn-no')))) fails.push(`${ch} ${file}: "No" does not have the focus`)
          // answer as the build did: Yes for a --yes snippet (which asks all the same), else No
          await fig.locator((await fig.getAttribute('data-tin-approve')) === 'yes' ? '.learn-yes' : '.learn-no').click()
        }
        await p.waitForTimeout(50)
      }
      await fig.locator('.learn-status[data-state]').waitFor({ timeout: 1000 })
      const state = await fig.locator('.learn-status').getAttribute('data-state')
      if (state !== 'same') fails.push(`${ch} ${file}: ${state}: ${await fig.locator('.learn-status').textContent()}\n      shown: ${JSON.stringify((await fig.locator('pre.out').textContent())?.slice(0, 240))}`)
    } catch (e) { fails.push(`${ch} ${file}: no result (${e.message.split('\n')[0]})`) }
  }
  await p.close()
}
const ctx = await browser.newContext()
const queue = [...chapters]
await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await chapter(ctx, queue.shift()) }))

// Edit → run → "edited"; Reset → the verified output again
{
  const p = await ctx.newPage()
  await p.goto(`${root}learn/thinks/`)
  const fig = p.locator('figure.learn-ex:has(.learn-run)').first()
  const verified = await fig.locator('pre.out').textContent()
  await fig.locator('.learn-editbtn').click()
  const ta = fig.locator('textarea.learn-edit')
  await ta.fill('fn main() {\n  print("changed in the page")\n}\n')
  await ta.press('Meta+Enter')
  await fig.locator('.learn-status[data-state=edited]').waitFor({ timeout: 15000 })
  if (!(await fig.locator('pre.out').textContent()).includes('changed in the page')) fails.push('edit: the edited code did not run')
  await ta.press('Escape'); await ta.press('Tab')
  if (await p.evaluate(() => document.activeElement?.classList.contains('learn-edit'))) fails.push('edit: Esc then Tab did not leave the editor')
  await fig.locator('.learn-editbtn').click()
  if ((await fig.locator('pre.out').textContent()) !== verified) fails.push('edit: Reset did not restore the verified output')
  if (await fig.locator('textarea.learn-edit').count()) fails.push('edit: Reset left the editor open')
  await p.close()
}
await browser.close()
server.close()
if (!asked) fails.push('no snippet asked for approval: a guarded tool must ask Yes / No in the page')
if (fails.length) {
  console.error(`check-learn-run: ${fails.length} problems in ${total} in-page runs on ${chapters.length} chapters:\n` + fails.map((f) => '  ✗ ' + f).join('\n'))
  process.exit(1)
}
console.log(`check-learn-run: all ${total} snippets on ${chapters.length} learn pages run in the page and match their verified output; Edit and Reset work`)
