// Clicks every "Run in playground" link on every /learn page of the built site, presses Run, and
// compares the playground's output with the output the page shows (which the build already checked
// against the real CLI). So a snippet that runs in the docs but not in the playground fails the build
// Guarded tools are denied unless the snippet runs with --yes, as on the CLI.
// Run after a build: node scripts/check-learn-play.mjs. SKIP_UI=1 skips it.
import { createServer } from 'node:http'
import { readFile, readdir, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { chromium } from 'playwright'
import { offlineModels } from './offline-models.mjs'

if (process.env.SKIP_UI === '1') { console.log('check-learn-play: skipped (SKIP_UI=1)'); process.exit(0) }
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

// 1. collect every link with the output its page shows
// removed chapters are meta-refresh pages (docs/src/lib/moved.ts): skip them
const { readFileSync: readMoved } = await import('node:fs')
const chapters = (await readdir(join(dist, 'learn'), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name)
  .filter((d) => !readMoved(join(dist, 'learn', d, 'index.html'), 'utf8').includes('http-equiv="refresh"')).sort()
const jobs = []
{
  const ctx = await browser.newContext()
  const p = await ctx.newPage()
  for (const ch of chapters) {
    await p.goto(`${root}learn/${ch}/`)
    const found = await p.$$eval('figure.learn-ex', (figs) => figs.map((f) => ({
      href: f.querySelector('a.runplay')?.getAttribute('href') ?? null,
      file: f.dataset.tinFile,
      cmd: f.querySelector('figcaption .cmd')?.textContent ?? '',
      out: f.querySelector('pre.out')?.textContent ?? null,
      err: f.querySelector('pre.out.err') !== null,
    })))
    for (const j of found) if (j.href) jobs.push({ ...j, page: ch })
  }
  await ctx.close()
}

// 2. run them, a few at a time
const norm = (s) => s.replace(/\r\n/g, '\n').split('\n').map((l) => l.trimEnd()).join('\n').trim()
const clean = (s) => s.replace(/\[(replaying|mock output)[^\]]*\]\n?/g, '').replace(/\n?\[finished in [^\]]*\]\s*$/, '')
const fails = []
let n = 0
async function runOne(ctx, j) {
  const p = await ctx.newPage()
  try {
    await p.goto(new URL(j.href, `${root}learn/${j.page}/`).href.replace('#', `?n=${++n}#`))
    await p.waitForFunction(() => document.querySelector('#source')?.value?.length > 0, null, { timeout: 10000 })
    await p.evaluate(() => document.getElementById('more')?.setAttribute('open', ''))
    if ((await p.inputValue('#approve')) === 'ask') await p.selectOption('#approve', 'no')
    await p.click('#run')
    await p.waitForFunction(() => !document.querySelector('#run').dataset.running, null, { timeout: 30000 })
    // a tin caps / tin tools snippet: the report is in its tab
    const view = /^tin (caps|tools) /.exec(j.cmd)?.[1]
    const out = view ? await p.textContent(view === 'caps' ? '#caps' : '#tools') : clean(await p.textContent('#output'))
    const trace = await p.textContent('#trace')
    if (j.out === null) return
    if (j.err) {
      // a snippet that teaches a compile error: the playground shows the same first line
      const first = norm(j.out).split('\n')[0]
      if (!out.includes(first)) throw new Error(`expected the compile error "${first}"`)
    } else if (/--reach /.test(j.cmd)) {
      // --reach answers one question about the report; the tab shows the whole report
      const fn = /--reach (\w+)/.exec(j.cmd)[1]
      if (!out.includes(`needs approval:  ${fn}`)) throw new Error(`the Capabilities tab doesn't mention ${fn}`)
    } else if (/--trace/.test(j.cmd)) {
      // the trace goes to its own tab in the playground; every line must be in output or trace
      for (const line of norm(j.out).split('\n')) if (line.trim() && !out.includes(line.trim()) && !trace.includes(line.trim())) throw new Error(`missing line "${line}"`)
    } else {
      // a runtime panic is shown as "panic: …" in both, with a blank line before it in the playground
      const one = (t) => norm(t).replace(/(^|\n)\n?(panic|runtime error): /, '$1stopped: ')
      const got = one(out)
      const want = one(j.out)
      if (got !== want) throw new Error(`output differs\n      page:       ${JSON.stringify(want).slice(0, 300)}\n      playground: ${JSON.stringify(got).slice(0, 300)}`)
    }
  } catch (e) {
    fails.push(`${j.page} ${j.file}: ${e.message}`)
  } finally {
    await p.close()
  }
}
const ctx = await browser.newContext()
const queue = [...jobs]
await Promise.all(Array.from({ length: 6 }, async () => { while (queue.length) await runOne(ctx, queue.shift()) }))
await browser.close()
server.close()
if (fails.length) {
  console.error(`check-learn-play: ${fails.length} of ${jobs.length} Run-in-playground links don't reproduce their page:\n` + fails.map((f) => '  ✗ ' + f).join('\n'))
  process.exit(1)
}
console.log(`check-learn-play: all ${jobs.length} Run-in-playground links on ${chapters.length} learn pages reproduce their output`)
