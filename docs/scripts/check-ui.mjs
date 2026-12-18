// Browser checks on the built site (dist/), served under /docs/ like https://tin.ad/docs/.
// Real clicks, not element.click(): a control covered by another element fails here.
//   - playground: Run is clickable, output appears; a guarded tool opens the in-page approval dialog,
//     Deny and Allow both work; a key is sent only to api.anthropic.com; #code= links load
//   - landing: the live race finishes with matching output; syntax tabs switch; Run-in-playground links open
//   - axe: no serious or critical accessibility violations on every kind of page, the approval dialog and an empty
//     search, in the dark theme (the default) and the light one (chosen; the system set to the other, so a page that
//     followed the system would fail)
//   - the theme: dark by default whatever the system says, the footer's switch by keyboard, remembered, hidden without JS
// Run with `npm run check:ui` (after a build). SKIP_UI=1 skips it inside `npm run build`.
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { chromium } from 'playwright'
import AxeBuilder from '@axe-core/playwright'
import { offlineModels } from './offline-models.mjs'
import { themed, THEME_KEY } from '../../site/theme.mjs'
import { COLORS } from '../../site/brand.mjs'
// a page that moved is only a meta refresh (docs/src/lib/moved.ts): nothing to check on it
const moved = (file) => readFileSync(file, 'utf8').includes('http-equiv="refresh"')

if (process.env.SKIP_UI === '1') { console.log('check-ui: skipped (SKIP_UI=1)'); process.exit(0) }
const dist = new URL('../dist/', import.meta.url).pathname
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.json': 'application/json' }
const server = createServer(async (req, res) => {
  let path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  if (!path.startsWith('/docs/')) { res.writeHead(404).end(); return }
  path = join(dist, path.slice(5))
  try { if ((await stat(path)).isDirectory()) path = join(path, 'index.html') } catch {}
  let body; try { body = await readFile(path) } catch { if (!res.headersSent) res.writeHead(404).end('not found'); return }
  res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(body)
}).listen(0)
const root = `http://localhost:${server.address().port}/docs/`

const fails = []
const check = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`) } catch (e) { fails.push(`${name}: ${e.message.split('\n')[0]}`); console.log(`  ✗ ${name}: ${e.message.split('\n')[0]}`) }
}
const expect = (cond, msg) => { if (!cond) throw new Error(msg) }

const browser = await chromium.launch()
const unpicked = offlineModels(browser)   // a context with no stored model choice, for the download question
// opts.theme: a context that has chosen that theme (site/theme.mjs themed); without it, no choice and the system's default
const page = async (path, opts = {}) => {
  const { theme, ...rest } = opts
  const o = { viewport: { width: 1280, height: 800 }, ...rest }
  const ctx = theme ? await themed(browser, o, theme) : await browser.newContext(o)
  const p = await ctx.newPage()
  const errors = []
  p.on('pageerror', (e) => errors.push(e.message))
  await p.goto(root + path)
  // the playground keeps examples, sharing, approval mode and keys behind one More
  if (path.startsWith('play/')) await p.evaluate(() => document.getElementById('more')?.setAttribute('open', ''))
  p.errors = errors
  return p
}
const playOutput = (p) => p.textContent('#output')
const waitDone = (p) => p.waitForFunction(() => !document.querySelector('#run').dataset.running, null, { timeout: 30000 })

await check('playground: Run is on top and clickable', async () => {
  const p = await page('play/')
  const top = await p.evaluate(() => { const r = document.querySelector('#run').getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('#run') !== null })
  expect(top, '#run is covered by another element')
  await p.click('#run', { timeout: 3000 })
  await waitDone(p)
  expect((await playOutput(p)).includes('hello, Tin'), 'the starter program (start/hello) did not print hello, Tin')
  expect(p.errors.length === 0, 'page error: ' + p.errors[0])
})

await check('playground: guarded tool asks in a dialog; Deny and Allow work', async () => {
  const p = await page('play/#ex=' + encodeURIComponent('agents/04-approval'))
  await p.selectOption('#approve', 'ask')
  await p.click('#run')
  await p.waitForSelector('#approve-dialog[open]', { timeout: 10000 })
  expect((await p.textContent('#approve-tool')) === 'deleteFile', 'dialog does not name deleteFile')
  await p.click('#approve-dialog .deny')
  await p.waitForSelector('#approve-dialog[open]', { timeout: 10000 }) // the direct `approve deleteFile(...)` asks again
  await p.click('#approve-dialog .allow')
  await waitDone(p)
  const out = await playOutput(p)
  expect(out.includes('you denied deleteFile') && out.includes('you allowed'), 'deny/allow not reflected in output:\n' + out)
  expect(out.includes('deleted draft.md'), 'allowed call did not run')
})

await check('playground: a key goes only to api.anthropic.com, as x-api-key', async () => {
  const p = await page('play/#ex=' + encodeURIComponent('agents/01-tools')) // an example with agents to switch
  await p.waitForFunction(() => /agent /.test(document.querySelector('#source').value))
  const seen = []
  await p.route('**/*', (route) => {
    const u = new URL(route.request().url())
    if (u.hostname !== 'localhost') seen.push({ host: u.hostname, key: route.request().headers()['x-api-key'] })
    if (u.hostname === 'api.anthropic.com') return route.fulfill({ status: 401, contentType: 'application/json', body: '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' })
    return u.hostname === 'localhost' ? route.continue() : route.abort()
  })
  await p.click('#byok summary')
  await p.fill('#apikey', 'sk-ant-test-123')
  await p.click('#to-claude')
  await p.click('#run')
  await waitDone(p)
  const out = await playOutput(p)
  expect(seen.length > 0 && seen.every((s) => s.host === 'api.anthropic.com' && s.key === 'sk-ant-test-123'), 'requests: ' + JSON.stringify(seen))
  expect(/401|authori|api key/i.test(out), 'no auth error shown:\n' + out)
  expect(!p.url().includes('sk-ant'), 'key leaked into the URL')
  expect((await p.evaluate(() => localStorage.getItem('tin.anthropicKey'))) === null, 'key stored without "remember"')
})

await check('playground: another provider + base URL: requests go only there, with that key', async () => {
  const p = await page('play/#ex=' + encodeURIComponent('agents/01-tools')) // an example with agents to switch
  await p.waitForFunction(() => /agent /.test(document.querySelector('#source').value))
  const seen = []
  await p.route('**/*', (route) => {
    const u = new URL(route.request().url())
    if (u.hostname !== 'localhost') seen.push({ url: u.href, auth: route.request().headers()['authorization'] })
    if (u.hostname === 'llm.example.test') return route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":{"message":"bad key"}}' })
    return u.hostname === 'localhost' ? route.continue() : route.abort()
  })
  await p.click('#byok summary')
  await p.selectOption('#provider', 'openai')
  await p.fill('#apikey', 'sk-open-test')
  await p.fill('#baseurl', 'https://llm.example.test/v1')
  await p.click('#to-claude')
  expect((await p.inputValue('#source')).includes('model: "openai:gpt-5.1"'), 'agents were not switched to openai:gpt-5.1')
  await p.click('#run')
  await waitDone(p)
  const out = await playOutput(p)
  expect(seen.length > 0 && seen.every((s) => s.url === 'https://llm.example.test/v1/chat/completions' && s.auth === 'Bearer sk-open-test'), 'requests: ' + JSON.stringify(seen))
  expect(/did not accept the key.*bad key/.test(out), 'no auth error shown:\n' + out)
  expect((await p.evaluate(() => localStorage.getItem('tin.key.openai'))) === null, 'key stored without "remember"')
})

await check('playground: OpenTelemetry — ?otel=console prints spans in the trace pane; an OTLP endpoint gets the trace as JSON over fetch', async () => {
  const p = await page('play/?otel=console')
  const posts = []
  await p.route('**/*', (route) => {
    const u = new URL(route.request().url())
    if (u.hostname === 'otel.example.test') {
      posts.push({ url: u.href, auth: route.request().headers()['authorization'], body: route.request().postData() })
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}', headers: { 'access-control-allow-origin': '*' } })
    }
    return u.hostname === 'localhost' ? route.continue() : route.abort()
  })
  await p.evaluate(() => { localStorage.setItem('tin.otel.endpoint', 'https://otel.example.test'); localStorage.setItem('tin.otel.headers', 'authorization=Bearer%20page-token') })
  await p.fill('#source', 'agent A { model: "mock" }\nfn main() {\n  span("job") {\n    spanAttr("#n", "2")\n    print(A("hi"))\n  }\n}\n')
  await p.click('#run')
  await waitDone(p)
  expect((await playOutput(p)).includes('mock: hi'), 'program output missing')
  const trace = await p.textContent('#trace')
  expect(/\[otel\] \w{8} \w{16} ← \w{16} invoke_agent A/.test(trace) && /\[otel\] \w{8} \w{16} job [\d.]+ms .*n=2/.test(trace), 'no span lines in the trace pane:\n' + trace)
  const traces = posts.filter((x) => x.url === 'https://otel.example.test/v1/traces')
  const spans = traces.flatMap((x) => JSON.parse(x.body).resourceSpans[0].scopeSpans[0].spans.map((s) => s.name))
  expect(posts.every((x) => x.auth === 'Bearer page-token') && posts.some((x) => x.url === 'https://otel.example.test/v1/metrics'), 'posts: ' + JSON.stringify(posts.map((x) => x.url)))
  expect(spans.includes('job') && spans.includes('invoke_agent A') && spans.includes('chat mock'), 'spans: ' + spans.join(', '))
  await p.evaluate(() => { localStorage.removeItem('tin.otel.endpoint'); localStorage.removeItem('tin.otel.headers') })
})

await check('playground: Bedrock: requests go only to the runtime endpoint, as Bearer, and the refusal reads clearly', async () => {
  const p = await page('play/#ex=' + encodeURIComponent('agents/01-tools')) // an example with agents to switch
  await p.waitForFunction(() => /agent /.test(document.querySelector('#source').value))
  const seen = []
  await p.route('**/*', (route) => {
    const u = new URL(route.request().url())
    if (u.hostname !== 'localhost') seen.push({ url: u.href, auth: route.request().headers()['authorization'] })
    if (u.hostname === 'bedrock-runtime.us-west-2.amazonaws.com') return route.fulfill({ status: 403, contentType: 'application/json', headers: { 'x-amzn-errortype': 'AccessDeniedException:http://internal/' }, body: '{"message":"Authentication failed: Please make sure your API Key is valid."}' })
    return u.hostname === 'localhost' ? route.continue() : route.abort()
  })
  await p.click('#byok summary')
  await p.selectOption('#provider', 'bedrock')
  await p.fill('#apikey', 'br-test-key')
  await p.click('#to-claude')
  expect((await p.inputValue('#source')).includes('model: "bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0"'), 'agents were not switched to bedrock')
  await p.click('#run')
  await waitDone(p)
  const out = await playOutput(p)
  expect(seen.length > 0 && seen.every((s) => s.url.startsWith('https://bedrock-runtime.us-west-2.amazonaws.com/model/us.anthropic.claude-haiku-4-5-20251001-v1%3A0/converse-stream') && s.auth === 'Bearer br-test-key'), 'requests: ' + JSON.stringify(seen))
  expect(/Bedrock API key \(AWS_BEARER_TOKEN_BEDROCK\) was refused/.test(out), 'no auth error shown:\n' + out)
})

await check('playground: every error is underlined; hover shows types and docs; . completes members', async () => {
  const code = 'type P = {\n  /// Across.\n  x: int,\n}\n\nfn main() {\n  let p = P { x: 1 }\n  let s: string = 2\n  print(p.lenn)\n  print(p.x)\n}\n'
  const p = await page('play/#code=' + Buffer.from(code).toString('base64url'))
  await p.waitForFunction(() => document.querySelectorAll('#highlight .mark-error').length === 2, null, { timeout: 15000 })
  expect((await p.textContent('#status')).includes('(+1 more)'), 'status does not count the second error: ' + (await p.textContent('#status')))
  const marks = await p.evaluate(() => {
    const middle = (el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2 }
    const errors = [...document.querySelectorAll('#highlight .mark-error')]
    return [...document.querySelectorAll('#gutter .bad')].filter((el, i) => el.offsetHeight && Math.abs(middle(el) - middle(errors[i])) < 2).map((el) => el.textContent)
  })
  expect(marks.join() === '8,9', 'the line numbers beside the errors were ' + marks.join())
  // hover: find where `p` of `p.x` is drawn, and move the mouse there
  const at = async (needle, k) => p.evaluate(([needle, k]) => {
    const ta = document.querySelector('#source')
    const off = ta.value.lastIndexOf(needle) + k
    const before = ta.value.slice(0, off).split('\n')
    const cs = getComputedStyle(ta)
    const probe = document.createElement('span'); probe.textContent = 'M'.repeat(40); probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre'
    document.querySelector('#highlight').parentElement.appendChild(probe)
    const cw = probe.getBoundingClientRect().width / 40; probe.remove()
    const r = ta.getBoundingClientRect()
    return { x: r.x + parseFloat(cs.paddingLeft) + (before.at(-1).length + 0.5) * cw, y: r.y + parseFloat(cs.paddingTop) + (before.length - 0.5) * parseFloat(cs.lineHeight) }
  }, [needle, k])
  let pt = await at('p.x)', 0)
  await p.mouse.move(pt.x, pt.y)
  await p.waitForSelector('#tip:not([hidden])', { timeout: 5000 })
  expect(/let p: P/.test(await p.textContent('#tip')), 'hover on p: ' + (await p.textContent('#tip')))
  pt = await at('p.x)', 2)
  await p.mouse.move(pt.x, pt.y)
  await p.waitForFunction(() => /Across\./.test(document.querySelector('#tip').textContent), null, { timeout: 5000 })
  // completion: type `p.` on a new line and pick x with Enter
  await p.click('#source')
  await p.evaluate(() => { const ta = document.querySelector('#source'); const at = ta.value.lastIndexOf('}'); ta.setSelectionRange(at, at) })
  await p.keyboard.type('  print(p.')
  await p.waitForSelector('#complete:not([hidden])', { timeout: 5000 })
  const labels = await p.$$eval('#complete .c-label', (els) => els.map((e) => e.textContent))
  expect(labels[0] === 'x', 'completion list: ' + labels.join(','))
  await p.keyboard.press('Enter')
  expect((await p.inputValue('#source')).includes('print(p.x'), 'Enter did not insert the completion')
  expect(p.errors.length === 0, 'page error: ' + p.errors[0])
})

await check('learn: an output and its label are as wide as the program they belong to', async () => {
  for (const path of ['learn/tools/', 'learn/coder/']) for (const width of [390, 1280]) {
    const p = await page(path, { viewport: { width, height: 800 } })
    const short = await p.$$eval('figure.ex', (figs) => figs.flatMap((f) => { const code = f.querySelector(':scope > pre.code'); if (!code) return []; const w = code.getBoundingClientRect().width
      return [...f.querySelectorAll(':scope > .out-label, :scope > pre.out')].filter((e) => !e.classList.contains('is-mock') && e.getBoundingClientRect().width && Math.abs(e.getBoundingClientRect().width - w) > 1).map((e) => `${e.className}: ${Math.round(e.getBoundingClientRect().width)} of ${Math.round(w)}`) }))
    expect(short.length === 0, `${path} at ${width}: ${short.slice(0, 3).join(', ')}`)
    await p.context().close()
  }
})

await check('playground: #code= link loads the code', async () => {
  const code = 'fn main() { print("from a link") }\n'
  const p = await page('play/#code=' + Buffer.from(code).toString('base64url'))
  expect((await p.inputValue('#source')) === code, 'editor does not hold the linked code')
  await p.click('#run'); await waitDone(p)
  expect((await playOutput(p)).includes('from a link'), 'linked code did not run')
})

await check('benchmarks: every recorded program, the agent loop in its own table, nothing scrolls sideways on a phone, links open', async () => {
  const results = JSON.parse(readFileSync(new URL('../../bench/results/latest.json', import.meta.url), 'utf8'))
  for (const width of [320, 375, 1280]) {
    const p = await page('bench/', { viewport: { width, height: 800 } })
    expect((await p.locator('table.bench tbody tr').count()) === results.programs.length - 1, 'rows missing at ' + width)
    const agent = results.programs.find((q) => q.name === 'agent')
    expect((await p.locator('table.agent-bench tbody tr:visible').count()) === Object.keys(agent.run).length, 'agent runs missing at ' + width)
    const over = await p.evaluate(() => Math.max(document.documentElement.scrollWidth - innerWidth, ...[...document.querySelectorAll('table.bench, table.agent-bench')].map((t) => t.scrollWidth - t.clientWidth)))
    expect(over <= 0, `${over}px of sideways scroll at ${width}`)
    const files = await (await p.request.get(new URL('files.json', p.url()).href)).json()
    const first = results.programs.find(x => x.name !== 'agent')
    const bytes = files.programs.find(x => x.name === first.name).bytes['tin-native']
    const metrics = [
      ['memory', first.run['tin-native'].rssMB.toFixed(1)],
      ['size', (bytes / 1024).toLocaleString('en-US', { maximumFractionDigits: 1 })],
      ['time', await p.locator('table.bench tbody td').first().innerText()],
    ]
    await p.locator('#by-time').focus()
    for (const [id, text] of metrics) {
      await p.keyboard.press('ArrowRight')
      const view = p.locator('.bench-view.' + id)
      expect(await view.isVisible() && await p.locator('.bench-view:visible').count() === 1, 'metric switch ' + id)
      expect(await view.locator('tbody tr').count() === results.programs.length - 1, 'missing ' + id + ' row')
      expect(await view.locator('tbody td').first().textContent() === text, 'wrong Tin value in ' + id)
      expect(await view.evaluate(el => document.documentElement.scrollWidth <= innerWidth && el.scrollWidth <= el.clientWidth), id + ' overflow at ' + width)
    }
    await p.locator('#by-size').check()
    await p.locator('.file-comparison summary').click()
    const counts = await p.locator('.file-comparison p').innerText()
    for (const [id, name] of [['c', 'C'], ['rust', 'Rust'], ['zig', 'Zig'], ['go', 'Go']]) {
      const both = files.programs.filter(p => p.bytes['tin-native'] && p.bytes[id])
      const n = both.filter(p => p.bytes['tin-native'] < p.bytes[id]).length
      if (both.length) expect(counts.includes(`${n} of ${both.length} against ${name}`), 'wrong file comparison for ' + name)
    }
    await p.locator('a[href="#agent"]').first().click()
    expect(p.url().endsWith('#agent'), 'agent loop link')
    for (const f of ['method.txt', 'results.json']) expect((await p.request.get(new URL(f, p.url()).href)).ok(), f + ' does not open')
    await p.context().close()
  }
})

await check('benchmarks: changing the program clears the old result and every lane matches its own native output', async () => {
  const p = await page('bench/race/')
  const programs = await p.$$eval('input[name=race-prog]', (inputs) => inputs.map((i) => i.value))
  expect(programs.length > 1, 'the race needs multiple programs to switch between')
  // Hold the wasm download so the Stop click never competes with a fast finish.
  const wasm = '**/race/*.wasm'
  await p.route(wasm, () => {}) // Stop terminates the worker and cancels its pending request
  try {
    await p.click('#race-go')
    expect(await p.isDisabled('#race-seq'), 'race controls changed while workers were running')
    await p.click('#race-go')
    expect(await p.isEnabled('#race-seq'), 'Stop left the race controls disabled')
  } finally {
    await p.unroute(wasm)
  }
  for (const name of programs) {
    await p.check(`input[name=race-prog][value="${name}"]`)
    expect((await p.textContent('#race-out')) === '', name + ' still shows another program’s output')
    const lanes = p.locator('.lane:not([hidden])')
    expect((await lanes.locator('.t').allTextContents()).every((t) => t === '—'), name + ' kept old timings')
    expect((await lanes.locator('.st').allTextContents()).every((t) => t === 'ready'), name + ' kept old results')
    await p.click('#race-go')
    await p.waitForFunction(() => !document.querySelector('#race-go').dataset.running, null, { timeout: 60000 })
    const states = await lanes.locator('.st').allTextContents()
    expect(states.length === 2 && states.every((s) => s.includes('same output')), name + ' lanes: ' + states.join(' | '))
    expect((await p.textContent('#race-out')).trim(), name + ' printed nothing')
  }
  expect(p.errors.length === 0, 'page error: ' + p.errors[0])
})

for (const path of ['learn/thinks/', 'ref/language/']) {
  await check(`Run in playground on /${path}: every runnable snippet has one, and the first runs`, async () => {
    const p = await page(path)
    const runnable = await p.locator('figure[data-tin-play], figure[data-tin-ex]').count()
    const links = await p.locator('a.runplay').count()
    expect(runnable > 0 && links === runnable, `${links} links for ${runnable} snippets`)
    if (path.startsWith('learn/')) await p.locator('figure.learn-ex .learn-editbtn').first().click()   // Learn shows Playground once you edit
    await Promise.all([p.waitForEvent('load'), p.locator('a.runplay').first().click()])
    expect((await p.inputValue('#source')).trim().length > 0, 'playground editor is empty')
    await p.click('#run'); await waitDone(p)
    const out = await playOutput(p)
    expect(!/compile error|error\[|runtime error/.test(out) || path === 'ref/language/', 'snippet failed in the playground:\n' + out.slice(0, 300))
  })
}

// Every "Run in playground" link outside /learn on every page (tour, ref, examples, landing): open it, run, and compare with the output the page shows
// (some links only fail in the playground). Four playgrounds at a time.
await check('every Run in playground link runs and prints what its page shows', async () => {
  const { readdirSync, statSync } = await import('node:fs')
  const pages = []
  const walk = (d, rel = '') => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p, rel + f + '/'); else if (f === 'index.html' && !moved(p)) pages.push(rel) } }
  walk(dist)
  const jobs = new Map()
  for (const path of pages.filter((p) => !p.startsWith('play/'))) {
    const p = await page(path)
    const found = await p.$$eval('a.runplay', (as) => as.map((a) => {
      const fig = a.closest('figure')
      const out = fig.querySelector('pre.out:not(.err)')?.textContent ?? null
      const err = fig.querySelector('pre.out.err')?.textContent ?? null
      return { href: a.getAttribute('href'), out, err, outputOnly: !fig.querySelector('pre.code'), learn: fig.hasAttribute('data-tin-file'), mic: fig.hasAttribute('data-tin-mic') }
    }))
    // learn snippets (data-tin-file) are checked by check-learn-play.mjs, which knows --trace/--reach semantics
    // examples that listen to a microphone are checked by npm test with a scripted one; a headless browser has none
    for (const f of found) if (!f.learn && !f.mic && !jobs.has(f.href)) jobs.set(f.href, { ...f, where: path })
    await p.context().close()
  }
  const norm = (t) => t.replace(/\[[^\]\n]*\]\n?/g, '').replace(/\s*\(\d+(\.\d+)?\s*m?s\)/g, '').replace(/^(panic|runtime error): /gm, '').split('\n').filter((l) => l.trim()).join('\n').trim()
  const bad = []
  const list = [...jobs.values()]
  const worker = async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const p = await ctx.newPage()
    for (let job; (job = list.shift()); ) {
      await p.goto('about:blank') // a hash-only change would not reload the playground
      await p.goto(new URL(job.href, root + job.where).href)
      await p.waitForFunction(() => document.querySelector('#source').value.length > 0)
      await p.click('#run')
      const deadline = Date.now() + 30000
      while (await p.evaluate(() => !!document.querySelector('#run').dataset.running) && Date.now() < deadline) {
        if (await p.isVisible('#approve-dialog[open]')) await p.click('#approve-dialog .deny')
        await p.waitForTimeout(50)
      }
      const view = /[#&]view=(caps|tools)/.exec(job.href)?.[1]
      const got = norm(await p.textContent(view ? '#' + view : '#output'))
      if (job.err !== null) { if (!got.includes(norm(job.err).split('\n')[0])) bad.push(`${job.where} ${job.href.slice(0, 60)}…: expected the compile error, got:\n${got.slice(0, 200)}`) }
      else if (job.out !== null && got !== norm(job.out)) bad.push(`${job.where}: output differs\n--- page\n${norm(job.out).slice(0, 300)}\n--- playground\n${got.slice(0, 300)}`)
      else if (/^(runtime error|panic|error)/m.test(got) && job.out === null) bad.push(`${job.where}: failed in the playground:\n${got.slice(0, 200)}`)
    }
    await ctx.close()
  }
  const total = list.length
  await Promise.all([worker(), worker(), worker(), worker()])
  if (bad.length) { console.log(bad.join('\n\n')); throw new Error(`${bad.length} of ${total} links do not match`) }
  console.log(`    (${total} links)`)
})

await check('playground: no keyboard trap (Esc then Tab leaves the editor; Tab alone indents)', async () => {
  const p = await page('play/')
  await p.focus('#source')
  const before = (await p.inputValue('#source')).length
  await p.keyboard.press('Tab')
  expect((await p.inputValue('#source')).length === before + 2, 'Tab did not indent')
  expect(await p.evaluate(() => document.activeElement?.id === 'source'), 'Tab alone left the editor')
  await p.keyboard.press('Escape'); await p.keyboard.press('Tab')
  expect(await p.evaluate(() => document.activeElement?.id !== 'source'), 'Esc then Tab stayed in the editor')
  await p.focus('#source'); await p.keyboard.press('Escape'); await p.keyboard.press('Shift+Tab')
  expect(await p.evaluate(() => document.activeElement?.id !== 'source'), 'Esc then Shift+Tab stayed in the editor')
  expect(await p.evaluate(() => !!document.getElementById(document.querySelector('#source').getAttribute('aria-describedby'))?.textContent?.includes('Esc')), 'no visible hint for leaving the editor')
})

await check('manual: topic links switch programs, survive a reload and still work without scripts', async () => {
  const p = await page('')
  const menu = p.locator('.sampler .jump a')
  const visible = p.locator('.sampler .card:visible')
  expect(await menu.count() === 10, 'a program topic is missing')
  await p.click('.sampler a[href="#build-robot"]')
  expect(await visible.count() === 1 && await visible.getAttribute('id') === 'build-robot', 'Robots did not open its own program')
  await p.keyboard.press('ArrowDown')
  expect(await visible.getAttribute('id') === 'build-mesh' && p.url().endsWith('#build-mesh'), 'ArrowDown did not select the next program')
  await p.reload()
  expect(await visible.getAttribute('id') === 'build-mesh', 'the shared link lost the program')
  expect(!p.errors.length, 'page error: ' + p.errors[0])
  await p.context().close()

  const q = await page('', { javaScriptEnabled: false, viewport: { width: 360, height: 800 } })
  expect(await q.locator('.sampler .card:visible').count() === 10, 'a program is hidden without scripts')
  await q.click('.sampler a[href="#build-robot"]')
  expect(await q.isVisible('#build-robot pre') && q.url().endsWith('#build-robot'), 'the native link did not open the robot example')
  await q.context().close()
})

await check('manual: the outline follows the heading, copies its address and opens on a phone without scripts', async () => {
  const p = await page('learn/thinks/', { permissions: ['clipboard-read', 'clipboard-write'] })
  const outline = p.locator('.reader .jump')
  await outline.locator('a[href="#typed"]').click()
  await outline.locator('a[href="#typed"][aria-current="location"]').waitFor({ timeout: 3000 })
  await outline.locator('button').click()
  await p.waitForFunction(() => document.querySelector('.copy-section')?.textContent === 'Link copied', null, { timeout: 3000 })
  expect((await p.evaluate(() => navigator.clipboard.readText())) === p.url(), 'the copied section link did not match the address')
  await p.locator('#real').evaluate((e) => e.scrollIntoView())
  await outline.locator('a[href="#real"][aria-current="location"]').waitFor({ timeout: 3000 })
  expect(!p.errors.length, 'page error: ' + p.errors[0])
  await p.context().close()

  for (const javaScriptEnabled of [false, true]) {
    const q = await page('ref/language/', { javaScriptEnabled, viewport: { width: 375, height: 780 } })
    await q.click('.index-m summary')
    await q.click('.index-m a[href="#types"]')
    await q.waitForURL('**/ref/language/#types')
    const box = await q.locator('#types').boundingBox()
    expect(box && box.y >= 64 && box.y < 160, 'the phone contents missed the heading')
    if (javaScriptEnabled) expect(!(await q.isVisible('.index-m ol')), 'the phone contents stayed open')
    await q.context().close()
  }
})

await check('search: typing during a slow index download keeps the query, and suggested topics open results', async () => {
  const p = await page('ref/')
  const wait = Promise.withResolvers()
  await p.route('**/search.json', async (route) => { await wait.promise; await route.continue() })
  try {
    await p.click('[data-manual-search]')
    await p.fill('dialog.find input', 'guarded')
  } finally {
    wait.resolve()
  }
  await p.waitForSelector('#search-results li', { timeout: 5000 })
  expect(!p.errors.length && (await p.inputValue('dialog.find input')) === 'guarded', 'typing while loading: ' + p.errors[0])
  await p.fill('dialog.find input', 'agent a')
  const total = Number((await p.textContent('#search-status')).match(/of (\d+)/)?.[1])
  expect(total > await p.locator('#search-results li').count(), 'a common query should initially offer the best matches')
  await p.getByRole('button', { name: 'Show all', exact: true }).click()
  expect(total === await p.locator('#search-results li').count(), 'some sections are unreachable')
  expect(await p.locator('#search-results .sr-text mark').count() > 0 && !/ark>/.test(await p.textContent('#search-results')), 'a second term corrupted the highlight')
  await p.fill('dialog.find input', '')
  await p.getByRole('button', { name: 'sortBy', exact: true }).click()
  expect((await p.textContent('#search-results')).includes('sortBy'), 'no results for the selected topic')
  await p.click('dialog.find .sr-dismiss')
  expect(await p.evaluate(() => document.activeElement === document.querySelector('[data-manual-search]')), 'closing lost keyboard focus')
  await p.context().close()
})

await check('search: ⌘K opens it, results come from every part of the site, ↓ and Enter open a section, Esc closes', async () => {
  const p = await page('learn/thinks/')
  expect(await p.isVisible('.site-nav .find'), 'no search button in the header')
  await p.keyboard.press('Meta+k')
  await p.waitForSelector('dialog.find[open] input', { timeout: 5000 })
  await p.keyboard.type('guarded')
  await p.waitForFunction(() => document.querySelectorAll('#search-results li').length >= 3, null, { timeout: 5000 })
  const kinds = await p.$$eval('#search-results .sr-kind', (els) => [...new Set(els.map((e) => e.textContent))])
  expect(kinds.includes('Learn') && kinds.includes('Reference'), 'results for "guarded" miss learn or reference: ' + kinds.join(','))
  const r = await new AxeBuilder({ page: p }).include('dialog.find').analyze()
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')
  expect(bad.length === 0, 'axe in the search dialog: ' + bad.map((v) => v.id).join(', '))
  await p.keyboard.press('Escape')
  expect(!(await p.isVisible('dialog.find')), 'Esc did not close search')
  await p.click('.site-nav .find'); await p.waitForSelector('dialog.find[open]'); await p.keyboard.press('Escape')
  expect(await p.evaluate(() => document.activeElement?.classList.contains('find')), 'focus did not return to the search button')
  await p.keyboard.press('/'); await p.waitForSelector('dialog.find[open]')
  await p.keyboard.type('sortBy'); await p.waitForSelector('#search-results li')
  await p.keyboard.press('ArrowDown')
  expect(await p.evaluate(() => document.activeElement?.closest('#search-results') !== null), '↓ did not move focus into the results')
  const href = await p.evaluate(() => document.activeElement.getAttribute('href'))
  await Promise.all([p.waitForURL((u) => u.href.includes(href.split('#')[0]), { timeout: 5000 }), p.keyboard.press('Enter')])
  const hash = href.split('#')[1]
  if (hash) expect(await p.evaluate((h) => !!document.getElementById(h), hash), 'the result links to #' + hash + ', which does not exist')
  expect((await p.textContent('main')).includes('sortBy'), 'the page search opened does not mention sortBy')
})


await check('learn progress: chapters read are checked on /learn/, tasks tried are counted, continue and reset work', async () => {
  const p = await page('learn/thinks/')
  await p.$$eval('section.task details', (ds) => ds[0] && (ds[0].open = true))
  await p.waitForTimeout(100)
  await p.goto(root + 'learn/tools/')
  await p.goto(root + 'learn/')
  await p.waitForSelector('.progress:not([hidden])', { timeout: 3000 })
  expect((await p.textContent('.p-count')).startsWith('2 of '), 'progress count is not "2 of …": ' + (await p.textContent('.p-count')))
  expect((await p.$$('ol.chapters a.read')).length === 2, 'not exactly 2 chapters checked')
  expect((await p.textContent('.p-next')).startsWith('Continue: '), 'no Continue link')
  expect((await p.getAttribute('.p-next', 'href')).includes('/learn/basics/'), 'Continue does not point at the first unread chapter')
  expect((await p.$$('.tried-count')).length === 1, 'the tried task is not counted')
  await p.goto(root + 'learn/')
  p.once('dialog', (d) => d.accept())
  await Promise.all([p.waitForEvent('load'), p.click('.p-reset')])
  expect(await p.isHidden('.progress'), 'reset did not clear progress')
})

await check('markdown for agents: a Markdown twin linked from every page, llms-full.txt and sitemap.xml', async () => {
  const p = await page('learn/thinks/')
  const tw = p.locator('footer a', { hasText: 'This page as Markdown' })
  expect(await tw.count() === 1, 'no Markdown twin link in the footer')
  const md = await (await p.request.get(new URL(await tw.getAttribute('href'), p.url()).href)).text()
  expect(md.includes('# It thinks') && md.includes('```tin\nagent Helper {\n  model: "mock"'), 'the Markdown twin lacks the title or the indented code')
  expect(!md.includes('This page as Markdown') && !md.includes('<'.concat('div')), 'the Markdown has page chrome or HTML in it')
  const get = async (u) => { const r = await p.request.get(root + u); expect(r.ok(), u + ' is ' + r.status()); return r.text() }
  const full = await get('llms-full.txt')
  expect(full.indexOf('# Hello, Tin') < full.indexOf('# Functions') && full.includes('# The language'), 'llms-full.txt is not Learn then Reference in order')
  expect(full.includes('[1 Hello, Tin ') && !/^·\s*·$/m.test(full), 'Learn chapter labels ran together or included empty progress controls')
  expect(/^\[agent\]\([^)]+\) \S/m.test(await get('ref/glossary/index.md')), 'the glossary joined a term to its definition')
  expect((await get('play/index.md')).includes('ask me approve all deny all'), 'the playground joined the approval choices')
  expect((await get('sitemap.xml')).includes('<loc>https://tin.ad/docs/learn/thinks/</loc>'), 'sitemap lacks /learn/thinks/')
  expect((await get('llms.txt')).includes('llms-full.txt'), 'llms.txt does not point at llms-full.txt')
})

await check('playground: editor, output and examples by feature that all run; More opens the rest', async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } }); const p = await ctx.newPage()
  await p.goto(root + 'play/')
  expect(await p.isVisible('#source') && await p.isVisible('#run') && await p.isVisible('#output'), 'editor, Run or output is not on screen')
  expect(await p.isVisible('#example'), 'the example list is not on the first screen')
  expect(!(await p.isVisible('#share')) && !(await p.isVisible('#byok')) && !(await p.isVisible('#approve')), 'extra controls show before More')
  const names = await p.$$eval('#example option[value]:not([value=""])', (o) => o.map((x) => x.value))
  expect(names.length === 22 && (await p.$$('#example optgroup')).length === 5, 'the example list changed: ' + names.length)
  // every one of them runs here, offline, with no error: a program finishes, a server answers its first endpoint. Not here:
  // the call needs a microphone (below, and check-voice.mjs), the policy downloads a robot (npm run check:policy-play)
  for (const name of names.filter((n) => n !== 'agents/14-call' && n !== 'policies/walk')) {
    await p.selectOption('#example', name)
    await p.waitForFunction(() => document.querySelector('#source').value.length > 0)
    await p.waitForTimeout(100)
    await p.click('#run')
    const end = Date.now() + 30000
    while (await p.evaluate(() => !!document.querySelector('#run').dataset.running) && Date.now() < end) {
      if (await p.isVisible('#approve-dialog[open]')) await p.click('#approve-dialog .allow')
      if (await p.isVisible('#serve')) break
      await p.waitForTimeout(50)
    }
    if (await p.isVisible('#serve')) {
      expect(!(await p.isVisible('#voice')), name + ': a server shows the voice controls')
      await p.click('#s-send')
      const socket = (await p.inputValue('#s-endpoint')).startsWith('WS ')
      await p.waitForFunction((ws) => (ws ? /← welcome to 1/ : /← 200\n/).test(document.querySelector('#output').textContent), socket, { timeout: 10000 })
        .catch(async () => { throw new Error(name + ' did not answer:\n' + (await p.textContent('#output')).slice(-300)) })
      await p.click('#run')
      expect(!(await p.isVisible('#serve')), name + ': Stop leaves the request box')
      continue
    }
    const out = await p.textContent('#output')
    expect(/\[finished in/.test(out) && !/panic|runtime error|compile|no model/i.test(out), name + ' did not run:\n' + out.slice(0, 300))
  }
  // telemetry: a program with its own spans shows them in the trace pane
  await p.selectOption('#example', 'gallery/29-traced-checkout'); await p.click('#run'); await waitDone(p)
  await p.waitForFunction(() => /payment/.test(document.querySelector('#trace').textContent), null, { timeout: 5000 })
  // a file beside the example is imported, in the checker and in the run
  await p.goto('about:blank'); await p.goto(root + 'play/#ex=' + encodeURIComponent('gallery/39-money-module'))
  await p.waitForFunction(() => document.querySelector('#status').textContent === 'compiles', null, { timeout: 10000 })
  await p.click('#run'); await waitDone(p)
  expect((await p.textContent('#output')).includes('parts add back to 100.00 EUR'), 'an imported file did not run')
  // a program copied with no model: line runs: the mock answers and says so
  await p.fill('#source', 'agent Helper {}\n\nfn main() {\n  print(Helper("hi"))\n}\n')
  await p.click('#run'); await waitDone(p)
  const copied = await p.textContent('#output')
  expect(copied.includes('mock: hi') && copied.includes('not a real model'), 'a program with no model: line did not run on the mock:\n' + copied)
  // examples outside the list still open by their link, and one that needs a computer says so
  await p.goto('about:blank'); await p.goto(root + 'play/#ex=' + encodeURIComponent('net/tcp-echo'))
  await p.waitForFunction(() => /tcpListen/.test(document.querySelector('#source').value))
  expect((await p.textContent('#output')).includes('tin run'), 'net/tcp-echo does not say it needs tin run')
  // the phone width clips nothing in the bar and the tabs
  await p.setViewportSize({ width: 375, height: 740 })
  const clipped = await p.evaluate(() => [...document.querySelectorAll('.bar > *, .tabs > *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).map((e) => e.textContent.trim().slice(0, 30)))
  expect(clipped.length === 0, 'clipped at 375 px: ' + clipped.join(', '))

  await p.click('#more summary')
  expect(await p.isVisible('#gallery-open') && await p.isVisible('#approve') && await p.isVisible('#share'), 'More does not open the controls')
  await ctx.close()
})

await check('playground: gallery filters and loads an example; arrow keys move tabs; the tab rides in the shared link', async () => {
  const p = await page('play/', { permissions: ['clipboard-read', 'clipboard-write'] })
  await p.click('#gallery-open')
  await p.waitForSelector('dialog#gallery[open]')
  await p.keyboard.type('fizz')
  const shown = await p.$$eval('.g-list li:not([hidden])', (l) => l.length)
  expect(shown >= 1 && shown < 5, 'filter "fizz" shows ' + shown + ' examples')
  await p.keyboard.press('ArrowDown'); await p.keyboard.press('Enter')
  expect(await p.isHidden('dialog#gallery'), 'choosing an example did not close the gallery')
  expect((await p.inputValue('#example')) === '02-fizzbuzz', 'the gallery did not load 02-fizzbuzz: ' + (await p.inputValue('#example')))
  await p.click('[data-tab=output]'); await p.keyboard.press('ArrowRight'); await p.keyboard.press('ArrowRight')
  expect(await p.evaluate(() => document.activeElement?.getAttribute('data-tab') === 'caps' && document.activeElement.getAttribute('aria-selected') === 'true'), 'ArrowRight twice from Output does not select Capabilities')
  await p.click('#share')
  const url = await p.evaluate(() => navigator.clipboard.readText())
  expect(url.includes('&tab=caps'), 'the shared link lacks &tab=caps: ' + url.slice(-40))
  const q = await page(url.replace(/^https?:\/\/[^/]+\/docs\//, ''))
  expect((await q.getAttribute('[data-tab=caps]', 'aria-selected')) === 'true', 'opening the link does not show the Capabilities tab')
})

// No page is wider than the screen at phone, tablet or desktop width (the header at 768, tables and the
// reference sidebar at 390/768), and nothing moves after load: CLS < 0.02
await check('every page fits 375, 768 and 1440 px without sideways scrolling', async () => {
  const { readdirSync, statSync } = await import('node:fs')
  const pages = []
  const walk = (d, rel = '') => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p, rel + f + '/'); else if (f === 'index.html' && !moved(p)) pages.push(rel) } }
  walk(dist)
  const bad = []
  for (const vw of [375, 768, 1440]) {
    const ctx = await browser.newContext({ viewport: { width: vw, height: 800 } }); const p = await ctx.newPage()
    for (const path of pages) {
      await p.goto(root + path)
      let sw = await p.evaluate(() => document.documentElement.scrollWidth)
      // a loaded machine can measure before the inline styles apply; a real overflow survives a fresh load
      if (sw > vw) { await p.reload({ waitUntil: 'load' }); sw = await p.evaluate(() => document.documentElement.scrollWidth) }
      if (sw > vw) bad.push(`/${path} @${vw}: ${sw}px`)
    }
    await ctx.close()
  }
  expect(bad.length === 0, bad.slice(0, 6).join('; '))
})
await check('no layout shift after load (CLS < 0.02) on home, a chapter, a reference page and the playground', async () => {
  const bad = []
  for (const path of ['', 'learn/thinks/', 'learn/basics/', 'ref/cli/', 'play/', 'bench/']) for (const vw of [375, 768, 1440]) {
    const ctx = await browser.newContext({ viewport: { width: vw, height: 900 } }); const p = await ctx.newPage()
    await p.addInitScript(() => { window.__cls = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__cls += e.value }).observe({ type: 'layout-shift', buffered: true }) })
    await p.goto(root + path, { waitUntil: 'networkidle' }); await p.waitForTimeout(500)
    const cls = await p.evaluate(() => window.__cls)
    if (cls >= 0.02) bad.push(`/${path} @${vw}: ${cls.toFixed(3)}`)
    await ctx.close()
  }
  expect(bad.length === 0, bad.join('; '))
})

// Type: one text family plus one mono, body line-height >= 1.5, and prose at most 80 characters a line
await check('type: two families, line-height >= 1.5, prose <= 80 characters a line', async () => {
  const bad = []
  const p = await page('', { viewport: { width: 1440, height: 900 } })
  for (const path of ['', 'learn/thinks/', 'learn/tools/', 'ref/language/', 'ref/cli/', 'bench/']) {
    await p.goto(root + path)
    const r = await p.evaluate(() => {
      const fams = new Set(), wide = []
      for (const e of document.querySelectorAll('body *')) { if (e.closest('svg') || !e.childNodes.length) continue; const has = [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()); if (has) fams.add(getComputedStyle(e).fontFamily.split(',')[0].trim()) }
      const lh = parseFloat(getComputedStyle(document.body).lineHeight) / parseFloat(getComputedStyle(document.body).fontSize)
      for (const e of document.querySelectorAll('main p, main li')) {
        if (e.closest('table, nav, figure, pre, .hd-panel')) continue
        const l = parseFloat(getComputedStyle(e).lineHeight); if (!l) continue
        const lines = Math.round(e.getBoundingClientRect().height / l); if (lines < 3) continue
        const per = e.innerText.replace(/\s+/g, ' ').trim().length / lines
        if (per > 80) wide.push(`${Math.round(per)}: ${e.textContent.trim().slice(0, 30)}`)
      }
      return { fams: [...fams], lh, wide }
    })
    if (r.fams.length > 2) bad.push(`/${path} uses ${r.fams.length} families: ${r.fams.join(' | ')}`)
    if (r.lh < 1.5) bad.push(`/${path} body line-height ${r.lh}`)
    if (r.wide.length) bad.push(`/${path} lines too long: ${r.wide.slice(0, 2).join('; ')}`)
  }
  expect(bad.length === 0, bad.slice(0, 4).join(' · '))
})

// Chapter template: every Learn chapter has a title and a way to the previous and next one
await check('every Learn chapter has a title and prev/next', async () => {
  const { readdirSync } = await import('node:fs')
  const bad = []
  let n = 0
  for (const d of readdirSync(join(dist, 'learn'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)) {
    const file = join(dist, 'learn', d, 'index.html')
    if (moved(file)) continue
    n++
    const html = readFileSync(file, 'utf8')
    if (!/<h1>[^<]+<\/h1>/.test(html)) bad.push(`${d}: no title`)
    if (!html.includes('class="pager"')) bad.push(`${d}: no prev/next`)
  }
  expect(n >= 4, `only ${n} chapters`)
  expect(bad.length === 0, bad.join('; '))
})

// A first visit: Run on an agent never fetches weights by itself. It asks (with WebGPU) or says why the mock answers.
await check('model: the code names the picked model, no mock stands as its answer, and a first Run asks before any download', async () => {
  const ctx = await unpicked({ viewport: { width: 1280, height: 800 } })
  const p = await ctx.newPage()
  const weights = []
  p.context().on('request', (r) => { if (/huggingface|\.hf\.co/.test(r.url())) weights.push(r.url()) })
  await p.goto(root + 'learn/tools/')
  const fig = p.locator('figure.learn-ex:has(.model-pick)').first()
  const code = () => fig.locator('pre.code').first().textContent()
  const out = () => fig.locator('pre.out').textContent()
  expect((await fig.locator('.model-pick').inputValue()) === 'tin:0.8b' && (await code()).includes('model: "tin:0.8b"'), 'the switch and the code do not start at tin:0.8b')
  expect((await out()).trim() === 'Run to ask tin:0.8b.', 'an output stands before the model was asked: ' + (await out()))
  await fig.locator('.model-pick').selectOption('tin:2b')
  expect((await code()).includes('model: "tin:2b"') && !(await code()).includes('"mock"'), 'the code does not name tin:2b: ' + (await code()))
  expect((await out()).trim() === 'Run to ask tin:2b.', 'the line does not name tin:2b: ' + (await out()))
  await p.waitForTimeout(50)
  expect((await p.locator('figure.learn-ex:has(.model-pick) pre.code').allTextContents()).every((t) => !t.includes('"mock"')), 'another snippet on the page still says mock')
  const link = await fig.locator('a.runplay').getAttribute('href')
  expect(Buffer.from(/#code=([\w-]+)/.exec(link)[1], 'base64url').toString().includes('model: "tin:2b"'), 'the playground link does not carry the picked model')
  await fig.locator('.learn-editbtn').click()
  expect((await fig.locator('textarea.learn-edit').inputValue()).includes('model: "tin:2b"'), 'the editor does not show the picked model')
  await fig.locator('.learn-editbtn').click()
  await fig.locator('.learn-run').click()
  await p.waitForSelector('.model-no, .model-notrun', { timeout: 30000 })
  if (await p.locator('.model-no').count()) {
    expect(/1,087 MB download/.test(await p.textContent('.model-ask p')), 'the question does not show the download size')
    expect(await p.evaluate(() => document.activeElement?.classList.contains('model-no')), '"Cancel" does not have the focus')
    await p.click('.model-no')
  }
  await p.waitForSelector('.model-notrun', { timeout: 10000 })
  expect(/tin:2b did not run/.test(await p.textContent('.model-notrun')), 'the notice does not say what did not run')
  expect((await fig.locator('pre.out').isHidden()) && !(await fig.textContent()).includes('mock:'), 'a mock answered without being asked for')
  await p.click('.model-mock')
  await fig.locator('.learn-status[data-state=same]').waitFor({ timeout: 30000 })
  expect(/MOCK, not tin:2b/.test(await fig.locator('.out-label').textContent()), 'the mock result is not labelled: ' + (await fig.locator('.out-label').textContent()))
  expect((await code()).includes('model: "mock"'), 'the code does not say mock while the mock answered')
  expect((await fig.locator('.learn-live .live-row').count()) >= 2, 'the run shows no tool call and reply as they happen')
  await fig.locator('.model-pick').selectOption('mock')
  await p.goto(root + 'ref/agents/')
  expect((await p.locator('.model-pick').first().inputValue()) === 'mock', 'the pick is not remembered on another page')
  const ref = p.locator('figure.tin[data-tin-run]').first()
  expect((await ref.locator('pre.code').textContent()).includes('model: "mock"'), 'the reference code does not name the pick')
  await ref.locator('.learn-run').click()
  await ref.locator('.learn-status[data-state=same]').waitFor({ timeout: 30000 })
  expect(weights.length === 0, 'weights were requested: ' + weights[0])
  await ctx.close()
})

// The model menu in the Start page's agent: the string in the code is the control; Copy copies what it shows.
await check('start: the model in the agent is a menu; picking rewrites the code, Copy and the commands; remembered', async () => {
  const p = await page('start/', { permissions: ['clipboard-read', 'clipboard-write'] })
  const menu = p.locator('.model-code select')
  expect((await menu.inputValue()) === 'tin:2b', 'the menu does not start at tin:2b')
  const commands = () => p.textContent('.model-cmd code')
  const copied = async () => { await p.locator('.copyable:has(select) .copy').click(); return p.evaluate(() => navigator.clipboard.readText()) }
  expect((await copied()).includes('model: "tin:2b"\n'), 'Copy lacks model: "tin:2b": ' + (await copied()))
  await menu.focus()
  expect(await p.evaluate(() => document.activeElement?.matches('.model-code select')), 'the menu cannot take the keyboard focus')
  for (const [id, model, variable] of [['anthropic', 'claude-', 'ANTHROPIC_API_KEY'], ['openai', 'openai:', 'OPENAI_API_KEY'], ['bedrock', 'bedrock:', 'AWS_BEARER_TOKEN_BEDROCK']]) {
    await menu.selectOption(id)
    const text = await copied()
    expect(text.includes(`model: "${model}`) && !text.includes('Custom') && !text.includes('tin:'), `${id}: copied ${text}`)
    expect((await commands()).includes(`export ${variable}=your-key`), `${id}: commands ${await commands()}`)
  }
  await menu.selectOption('custom')
  await p.fill('.model-custom [name=base]', 'http://my-host:9000/v1')
  await p.fill('.model-custom [name=model]', 'qwen3:8b')
  expect((await copied()).includes('model: "openai:qwen3:8b"'), 'custom: the model string was not filled')
  expect((await commands()).startsWith("export OPENAI_BASE_URL='http://my-host:9000/v1'"), 'custom: ' + (await commands()))
  expect(await p.locator('.model-code input[type=password]').count() === 0, 'the page asks for a key')
  await p.reload()
  await p.waitForSelector('.model-code select')
  expect((await p.locator('.model-code select').inputValue()) === 'custom' && (await p.inputValue('.model-custom [name=model]')) === 'qwen3:8b', 'the choice was not remembered')
  expect(p.errors.length === 0, 'page error: ' + p.errors[0])
})

// Checked exercises: an answer that prints what the solution prints is "Solved" (and saved), a wrong one is "Not yet"
await check('tasks: Check solves a right answer, says Not yet to a wrong one, and remembers it', async () => {
  const sol = readFileSync(new URL('../../examples/learn/37-todo/task-1.solution.tin', import.meta.url), 'utf8').replace(/^\/\/ run:[^\n]*\n/, '')
  const p = await page('learn/thinks/')
  const box = p.locator('#task-1 .task-check')
  expect(await box.count() === 1, 'task 1 on /learn/thinks/ has no Check box')
  expect(await p.locator('.task-check').count() >= 2, 'fewer than two checkable tasks on /learn/thinks/')
  await box.locator('textarea').fill('fn main() {\n  print("nope")\n}\n')
  await box.locator('.tc-go').click()
  await p.waitForFunction(() => document.querySelector('#task-1 .tc-result')?.dataset.state, null, { timeout: 30000 })
  expect(await box.locator('.tc-result').getAttribute('data-state') === 'not-yet', 'a wrong answer was not "Not yet"')
  await box.locator('textarea').fill(sol)
  await box.locator('.tc-go').click()
  await p.waitForFunction(() => document.querySelector('#task-1 .tc-result')?.dataset.state === 'solved', null, { timeout: 30000 }).catch(() => {})
  expect(await box.locator('.tc-result').getAttribute('data-state') === 'solved', 'the solution itself is not "Solved": ' + await box.locator('.tc-result').textContent())
  const st = await p.evaluate(() => JSON.parse(localStorage.getItem('tin-learn') || '{}'))
  expect((st.solved?.thinks ?? []).includes(1), 'solving task 1 was not saved in tin-learn')
})

// ...and every checkable task accepts its own solution (so the tape, input, --yes and test mode are wired right)
await check('tasks: every checkable task says Solved to its own solution', async () => {
  const { readdirSync } = await import('node:fs')
  const bad = []; let n = 0
  for (const d of readdirSync(join(dist, 'learn'))) {
    let html; try { html = readFileSync(join(dist, 'learn', d, 'index.html'), 'utf8') } catch { continue }
    if (!html.includes('task-check')) continue
    const p = await page(`learn/${d}/`)
    for (const id of await p.$$eval('section.task:has(.task-check)', (ts) => ts.map((t) => t.id))) {
      n++
      const sol = await p.evaluate((id) => document.querySelector(`#${id} details script[data-tin-src]`)?.textContent?.replace(/<\\\//g, '</').replace(/^\/\/ run:[^\n]*\n/, ''), id)
      if (!sol) { bad.push(`${d}#${id}: no solution source`); continue }
      await p.locator(`#${id} .task-check textarea`).fill(sol)
      await p.locator(`#${id} .tc-go`).click()
      await p.waitForFunction((id) => document.querySelector(`#${id} .tc-result`)?.dataset.state, id, { timeout: 30000 }).catch(() => {})
      const st = await p.locator(`#${id} .tc-result`).getAttribute('data-state')
      if (st !== 'solved') bad.push(`${d}#${id}: ${(await p.locator(`#${id} .tc-result`).textContent()).slice(0, 120)}`)
    }
    await p.context().close()
  }
  console.log(`    (${n} checkable tasks)`)
  expect(bad.length === 0, bad.slice(0, 5).join(' · '))
})

// Reference symbol template: one page per standard-library module, every symbol with a signature and a
// deep link, an example with its output, see-also; and glossary hovers that define Tin's own words where they are used
await check('stdlib: one page per module, every symbol listed with a signature and an anchor, example + see-also', async () => {
  const { readdirSync } = await import('node:fs')
  const mods = readdirSync(join(dist, 'ref/std'))
  expect(mods.length >= 10, `only ${mods.length} module pages`)
  const index = readFileSync(join(dist, 'ref/stdlib/index.html'), 'utf8')
  for (const m of mods) {
    const html = readFileSync(join(dist, 'ref/std', m, 'index.html'), 'utf8')
    const syms = html.match(/<section class="sym" id="/g)?.length ?? 0
    expect(syms > 0, `/ref/std/${m}/ lists no symbols`)
    expect((html.match(/class="code sig-code"/g)?.length ?? 0) === syms, `/ref/std/${m}/: a symbol without a signature`)
    expect(html.includes('id="see-also"'), `/ref/std/${m}/ has no See also`)
    expect(index.includes(`/ref/std/${m}/`), `/ref/stdlib/ does not link /ref/std/${m}/`)
  }
})
await check('glossary: /ref/glossary lists Tin\'s own words with anchors', async () => {
  const g = readFileSync(join(dist, 'ref/glossary/index.html'), 'utf8')
  for (const w of ['capability', 'guarded', 'tape', 'taint']) expect(g.includes(`id="${w}"`), `/ref/glossary/ has no ${w}`)
})

// The home page shows only what runs while it is built
await check('home: no claims about live tests, no voice section', async () => {
  const html = readFileSync(join(dist, 'index.html'), 'utf8')
  expect(!/id="voice"|Agents that talk/.test(html), 'the voice section is back on the home page')
  expect(!/Tested live/.test(html), 'the home page claims a live test again; the proof lives in the tests')
})

// the theme: dark whatever the system says, until the reader picks light with the footer's switch (site/theme.mjs)
const ground = (p) => p.evaluate(() => getComputedStyle(document.body).backgroundColor)
const rgb = (hex) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`
await check('theme: dark by default on a light system; the switch works by keyboard, is named, ringed and remembered', async () => {
  const p = await page('learn/', { colorScheme: 'light' })
  expect(await ground(p) === rgb(COLORS.dark.ground), `a light system got ${await ground(p)}`)
  const sw = p.locator('.site-foot .theme')
  expect(await sw.isVisible(), 'the switch is not shown')
  expect(await p.evaluate(() => document.querySelector('meta[name=theme-color]').content) === COLORS.dark.ground, 'theme-color is not the dark ground')
  // keyboard: Tab reaches it (it is the last control of the page), Enter switches, Space switches back
  await p.locator('.site-foot a').last().focus()
  await p.keyboard.press('Tab')
  expect(await p.evaluate(() => document.activeElement?.classList.contains('theme')), 'Tab after the last footer link does not reach the switch')
  const ring = await p.evaluate(() => { const s = getComputedStyle(document.activeElement); return `${s.outlineStyle} ${s.outlineWidth}` })
  expect(ring === 'solid 3px', `the focused switch has no 3 px ring: ${ring}`)
  // its name is what it switches to (the visible word, then " theme"); a button whose words change has no aria-pressed
  const named = async (n) => (await p.locator('.site-foot').getByRole('button', { name: n, exact: true }).count()) === 1 && !(await sw.getAttribute('aria-pressed'))
  expect(await named('Light theme'), 'the switch is not named "Light theme"')
  await p.keyboard.press('Enter')
  expect(await ground(p) === rgb(COLORS.light.ground), 'Enter did not switch to light')
  expect(await named('Dark theme'), 'the switch is not named "Dark theme" once light is on')
  expect(await p.evaluate((k) => localStorage.getItem(k), THEME_KEY) === 'light', 'the choice is not stored')
  await p.reload()
  expect(await ground(p) === rgb(COLORS.light.ground) && await p.evaluate(() => document.querySelector('meta[name=theme-color]').content) === COLORS.light.ground, 'light was not remembered')
  await sw.focus(); await p.keyboard.press('Space')
  expect(await ground(p) === rgb(COLORS.dark.ground), 'Space did not switch back to dark')
  // the frame tin.ad shows follows the same choice (same origin)
  await p.goto(root + 'live/')
  expect(await ground(p) === rgb(COLORS.dark.ground), '/live/ does not follow the choice')
  await p.context().close()
  // without JavaScript: dark, the switch hidden (its space kept, so nothing moves when it appears)
  const q = await page('learn/', { colorScheme: 'light', javaScriptEnabled: false })
  expect(await ground(q) === rgb(COLORS.dark.ground), 'no JS: not dark')
  expect(!(await q.locator('.site-foot .theme').isVisible()), 'no JS: the switch is shown but cannot work')
  await q.context().close()
})

// axe on every kind of page, the dark theme (the default) and the light one (chosen), desktop and phone width (some
// issues only show at 390 px); live/ is the frame tin.ad shows, ref/agents/ draws diagrams
const axePaths = ['', 'play/', 'bench/', 'compare/', 'bench/race/', 'learn/', 'learn/thinks/', 'start/', 'ref/language/', 'ref/providers/', 'ref/agents/', 'live/', '404.html']
const serious = (vs) => vs.filter((v) => v.impact === 'serious' || v.impact === 'critical' || ['landmark-unique', 'heading-order', 'td-has-header', 'target-size'].includes(v.id))
for (const scheme of ['light', 'dark']) {
  await check(`axe ${scheme}: the playground with the approval dialog open`, async () => {
    const p = await page('play/#ex=' + encodeURIComponent('agents/04-approval'), { theme: scheme })
    await p.selectOption('#approve', 'ask')
    await p.click('#run')
    await p.waitForSelector('#approve-dialog[open]', { timeout: 10000 })
    await p.waitForTimeout(400) // it pops in
    const bad = serious((await new AxeBuilder({ page: p }).analyze()).violations)
    await p.context().close()
    expect(bad.length === 0, bad.map((v) => `${v.id} (${v.nodes.length}): ${v.nodes[0].target.join(' ')}`).join('; '))
  })
  await check(`axe ${scheme}: search with nothing found`, async () => {
    const p = await page('learn/', { theme: scheme })
    await p.click('.site-nav .find')
    await p.waitForSelector('dialog.find[open] input')
    await p.keyboard.type('zqxwv')
    await p.waitForSelector('dialog.find.none .canny', { state: 'visible', timeout: 5000 })
    const bad = serious((await new AxeBuilder({ page: p }).analyze()).violations)
    await p.context().close()
    expect(bad.length === 0, bad.map((v) => `${v.id} (${v.nodes.length}): ${v.nodes[0].target.join(' ')}`).join('; '))
  })
}
for (const scheme of ['light', 'dark']) for (const [vw, tag] of [[1280, ''], [768, ' tablet'], [390, ' mobile']]) {
  for (const path of axePaths) {
    await check(`axe ${scheme}${tag}: /${path} has no serious or critical violations`, async () => {
      const p = await page(path, { theme: scheme, viewport: { width: vw, height: 800 } })
      // a loaded machine (10 loops) sometimes hands axe a half-painted page (html-has-lang on <html>, a tabindexed pre called
      // unfocusable); a real violation survives a second look on a fresh load, so only a repeat fails
      const scan = async (pg) => serious((await new AxeBuilder({ page: pg }).analyze()).violations)
      let bad = await scan(p)
      if (bad.length) { await p.reload({ waitUntil: 'load' }); await p.waitForTimeout(500); bad = await scan(p) }
      await p.context().close()
      expect(bad.length === 0, bad.map((v) => `${v.id} (${v.nodes.length}): ${v.nodes[0].target.join(' ')}`).join('; '))
    })
  }
}

// talking agents in the page: the browser's fake microphone (a beep each second) reaches the program
// in the worker, the mock answers, and its audio plays without an error
await check('playground: a voice agent hears the microphone and answers (fake device)', async () => {
  const b = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] })
  offlineModels(b)
  try {
    const ctx = await b.newContext({ permissions: ['microphone'] })
    const p = await ctx.newPage()
    const errors = []
    p.on('pageerror', (e) => errors.push(String(e)))
    await p.goto(root + 'play/#ex=' + encodeURIComponent('agents/14-call'))
    await p.waitForFunction(() => document.querySelector('#source').value.length > 0)
    await p.click('#run')
    await p.waitForFunction(() => /desk: {2}mock: \(\d\.\d s of speech\)/.test(document.querySelector('#output').textContent), null, { timeout: 15000 })
    const out = await p.textContent('#output')
    expect(/listening/.test(out) && /guest: \(\d\.\d s of speech\)/.test(out), 'no heard/said lines:\n' + out.slice(0, 300))
    await p.click('#run') // Stop hangs up
    expect(errors.length === 0, errors.join('\n'))
  } finally {
    await b.close()
  }
})

await browser.close()
server.close()
if (fails.length) { console.error(`check-ui: ${fails.length} failing`); process.exit(1) }
console.log('check-ui: all browser checks pass')
