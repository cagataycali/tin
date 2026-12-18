// The agent on tin.ad's front page (/docs/live/, framed), driven in a browser: nothing heavy before a click, the mock
// labelled, a guarded call that waits for a Yes or a No, the compiler's message, the playground link, and no scrolling of
// the page around it at any state. A second part runs the in-browser model path with a scripted engine standing in for
// WebLLM (no download); it needs a browser with WebGPU (Google Chrome) and says so when there is none.
// Needs the built docs and site (npm --prefix docs run build, npm run site:build) and playwright from docs/node_modules.
// With DEPS=<a node_modules holding axe-core> every state is also checked with axe.
//   node site/demo-check.mjs [--shots DIR]
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { mkdirSync, readFileSync } from 'node:fs'
import { join, extname } from 'node:path'
import assert from 'node:assert/strict'
import { themed } from './theme.mjs'

const root = join(import.meta.dirname, '..')
const i = process.argv.indexOf('--shots'), shots = i < 0 ? undefined : process.argv[i + 1]
if (shots) mkdirSync(shots, { recursive: true })
const { chromium } = await import(process.env.PLAYWRIGHT ?? join(root, 'docs/node_modules/playwright/index.mjs'))
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm', '.json': 'application/json', '.ico': 'image/x-icon' }
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  let file = path.startsWith('/docs/') ? join(root, 'docs/dist', path.slice(5)) : join(root, 'site/dist', path)
  try {
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html')
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(await readFile(file))
  } catch { res.writeHead(404).end('not found') }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://localhost:${server.address().port}`
const program = readFileSync(join(root, 'site/snippets/live.tin'), 'utf8')

/** Opens the home page and returns the page and the demo frame, with every request and error noted. */
async function open(browser, { width = 1280, scheme = 'light', context } = {}) {
  // a visitor who chose this theme (site/theme.mjs), the system set to the other: the frame follows the page's choice
  const ctx = context ?? await themed(browser, { viewport: { width, height: 900 } }, scheme)
  const page = await ctx.newPage()
  const requests = [], problems = []
  ctx.on('request', (r) => requests.push(r.url()))
  page.on('pageerror', (e) => problems.push(e.message))
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  await page.goto(base + '/')
  await page.locator('iframe.live').scrollIntoViewIfNeeded() // the browser waits to load this frame until it is near the viewport
  const frame = await (await page.$('iframe.live')).contentFrame()
  await frame.waitForFunction(() => !document.querySelector('#run').disabled)
  return { ctx, page, frame, requests, problems }
}
const text = (f) => f.$eval('#trace', (e) => e.innerText)
const ended = (f) => f.waitForFunction(() => !/Stop/.test(document.querySelector('#run').textContent) && /Done|says no|did not/.test(document.querySelector('#status').textContent), null, { timeout: 30000 })
  .catch(async (e) => { console.error(await f.textContent('#run'), '|', await f.textContent('#status'), '|', await text(f)); throw e })
/** The frame never scrolls as a whole: everything that grows scrolls inside it. */
async function fits(f, state) {
  const [content, frame] = await f.evaluate(() => [document.documentElement.scrollHeight, innerHeight])
  assert.ok(content <= frame, `${state}: the demo is ${content} px in a ${frame} px frame`)
}
const axe = process.env.DEPS ? readFileSync(join(process.env.DEPS, 'axe-core/axe.min.js'), 'utf8') : undefined
async function accessible(f, state) {
  if (!axe) return
  // the state at rest: a question pops in (live.css, 240 ms), and a half-faded word is not what a reader is left with
  await f.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().endTime !== Infinity).map((a) => a.finished)))
  await f.evaluate(axe)
  const found = await f.evaluate(async () => (await window.axe.run(document, { resultTypes: ['violations'] })).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`))
  assert.deepEqual(found, [], `${state}: axe`)
}
async function shot(page, name) {
  if (shots) await (await page.$('iframe.live')).screenshot({ path: join(shots, name + '.png') })
}

// ---- without WebGPU (the bundled headless Chromium has none): the mock, said to be one
const plain = await chromium.launch()
for (const [width, scheme] of [[1280, 'light'], [1280, 'dark'], [390, 'light'], [390, 'dark'], [320, 'light'], [800, 'light']]) {
  const tag = `${width}-${scheme}`
  const { ctx, page, frame: f, requests, problems } = await open(plain, { width, scheme })
  assert.ok(!requests.some((u) => /play-worker|huggingface|\.wasm/.test(u)), `${tag}: nothing heavy before a click:\n${requests.join('\n')}`)
  const mocked = program.replace('model: "tin:0.8b"', 'model: "mock"')   // the code names what answers
  assert.equal(await f.inputValue('#source'), mocked)
  assert.equal(await f.inputValue('.model-pick'), 'mock')
  assert.deepEqual(await f.$$eval('.model-pick option', (os) => os.map((o) => [o.value, o.disabled])), [['tin:0.8b', true], ['tin:2b', true], ['mock', false]])
  assert.match(await f.textContent('#status'), /^Mock model: no usable GPU\.$/)
  assert.equal(await f.textContent('#run'), 'Run the mock')
  assert.equal(await f.isVisible('#trace'), false, 'the trace shows with the first run')
  await fits(f, tag + ' idle'); await accessible(f, tag + ' idle'); await shot(page, `idle-${tag}`)

  // the mock takes preset messages, not free text; by keyboard the button runs it
  assert.deepEqual([await f.isVisible('#message'), await f.isVisible('#preset'), await f.$$eval('#preset option', (o) => o.length)], [false, true, 3])
  assert.equal(await f.isVisible('#mock-run'), false, 'one mock button is enough')
  await f.focus('#run'); await page.keyboard.press('Enter')
  await f.waitForSelector('.ask', { timeout: 30000 })
  assert.equal(await f.evaluate(() => document.activeElement.textContent), 'No', 'the safe answer has the focus')
  let said = await text(f)
  assert.match(said, /Not a model/); assert.match(said, /mock \(not a model\)/); assert.match(said, /tool call\s+price\(\{"item":"bread"\}\)/); assert.match(said, /result\s+price: 4/)
  assert.doesNotMatch(said, /paid 4 euros/, 'the guarded tool waits')
  await fits(f, tag + ' asking'); await accessible(f, tag + ' asking'); await shot(page, `asking-${tag}`)
  await f.click('.ask button.go'); await ended(f)
  said = await text(f)
  assert.match(said, /printed \(mock\)\s+mock: 4; paid 4 euros to bakery/)
  assert.match(await f.textContent('#status'), /That was the mock, not a model/)
  await fits(f, tag + ' done'); await accessible(f, tag + ' done'); await shot(page, `done-${tag}`)

  // No: the tool does not run
  await f.click('#run'); await f.waitForSelector('.ask'); await page.keyboard.press('Enter'); await ended(f)
  assert.doesNotMatch(await text(f), /paid 4 euros/)

  // a program that does not compile says what the compiler says; Reset brings the first one back
  await f.fill('#source', program.replace('guarded tool fn pay', 'guarded tool fn pay2'))
  await f.click('#run'); await ended(f)
  assert.match(await text(f), /does not compile\s+error: [\s\S]*pay/)
  await fits(f, tag + ' error'); await accessible(f, tag + ' error'); await shot(page, `error-${tag}`)
  const href = await f.getAttribute('#open', 'href')
  assert.equal(Buffer.from(href.split('#code=')[1], 'base64url').toString(), await f.inputValue('#source'), 'the playground link carries the code as it is now')
  assert.equal(await f.getAttribute('#open', 'target'), '_top')
  await f.click('#reset'); assert.equal(await f.inputValue('#source'), mocked)
  // the highlighted copy lies exactly under the text
  assert.deepEqual(await f.evaluate(() => { const [a, b] = ['#highlight', '#source'].map((s) => document.querySelector(s)); return [a.parentElement.clientWidth, a.parentElement.scrollHeight] }), await f.evaluate(() => { const b = document.querySelector('#source'); return [b.clientWidth, b.scrollHeight] }), `${tag}: the editor's two layers wrap alike`)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0)
  assert.deepEqual(problems, [], tag)
  // the other presets make sense too
  for (const [n, says] of [[1, /printed \(mock\)\s+mock: 4\b/], [2, /mock: paid 20 euros to florist/]]) {
    await f.selectOption('#preset', { index: n }); await f.click('#run')
    if (n === 2) { await f.waitForSelector('.ask'); await f.click('.ask button.go') }
    await ended(f); assert.match(await text(f), says)
  }
  console.log(`ok mock ${tag}`)
  await ctx.close()
}
// a browser that cannot run agents (no JSPI): a recorded run, said to be one, with its Yes or No; nothing to type
for (const [pick, says] of [['Yes', /result\s+pay: paid 4 euros to bakery/], ['No', /tool error\s+pay: Tool call not approved/]]) {
  const ctx = await plain.newContext({ viewport: { width: 390, height: 900 } })
  await ctx.addInitScript(() => { delete WebAssembly.Suspending; delete WebAssembly.promising })
  const page = await ctx.newPage(), requests = []
  ctx.on('request', (r) => requests.push(r.url()))
  await page.goto(base + '/')
  await page.locator('iframe.live').scrollIntoViewIfNeeded() // the browser waits to load this frame until it is near the viewport
  const f = await (await page.$('iframe.live')).contentFrame()
  await f.waitForSelector('.ask', { timeout: 30000 })
  assert.match(await text(f), /recording\s+tin:0\.8b on \d{4}-\d\d-\d\d, on another machine\. Nothing is running here\./)
  assert.doesNotMatch(await text(f), /paid 4 euros|in this tab/)
  assert.deepEqual([await f.isVisible('#message'), await f.isVisible('#preset'), await f.isVisible('.model-pick'), await f.isVisible('#mock-run')], [false, false, false, false])
  assert.equal(await f.textContent('#run'), 'Play the recording again', 'nothing to download here')
  await fits(f, 'recording asking'); await accessible(f, 'recording asking'); if (pick === 'Yes') await shot(page, 'recording-asking-390')
  await f.click(`.ask button:text-is("${pick}")`)
  await f.waitForFunction(() => /The end\./.test(document.querySelector('#trace').innerText), null, { timeout: 30000 })
  assert.match(await text(f), says)
  assert.ok(!requests.some((u) => /play-worker|huggingface|\.wasm/.test(u)), 'a recording loads nothing heavy')
  if (pick === 'No') await shot(page, 'recording-done-390')
  console.log(`ok recording ${pick}`)
  await ctx.close()
}
await plain.close()

// ---- the model path, with a scripted engine in place of WebLLM
const SCRIPTED = `export async function CreateMLCEngine(id, o) {
  o.initProgressCallback({ progress: 0.4, text: '' }); await new Promise((r) => setTimeout(r, 200)); o.initProgressCallback({ progress: 1, text: '' })
  const call = (f, args) => '<tool_call>\\n<function=' + f + '>\\n' + Object.entries(args).map(([k, v]) => '<parameter=' + k + '>\\n' + v + '\\n</parameter>\\n').join('') + '</function>\\n</tool_call>'
  return { completions: { create: async (req) => (async function* () {
    const asked = (req.prompt.match(/<tool_response>/g) || []).length
    if (!asked) { yield { choices: [{ text: call('pay', { shop: 'florist', euros: 7 }), finish_reason: 'stop' }] }; return }
    // the answer in pieces: the page shows it growing
    for (const piece of ['scripted ', 'answer ', 'from ', id]) { await new Promise((r) => setTimeout(r, 60)); yield { choices: [{ text: piece, finish_reason: piece === id ? 'stop' : null }] } }
  })() } }
}`
const chrome = await chromium.launch({ channel: 'chrome', args: ['--enable-unsafe-webgpu'] }).catch(() => undefined)
if (!chrome) console.log('skip model path: no Google Chrome')
else {
  const ctx = await chrome.newContext({ viewport: { width: 1280, height: 900 } })
  const outside = []
  await ctx.route(/^https?:\/\/(?!localhost)/, (r) => { outside.push(r.request().url()); return r.abort() })
  await ctx.route(/\/_astro\/lib-[\w-]+\.js$/, (r) => r.fulfill({ contentType: 'text/javascript', body: SCRIPTED }))
  const { page, frame: f, problems } = await open(chrome, { context: ctx })
  if (await f.inputValue('.model-pick') === 'mock') console.log('skip model path: this Chrome has no usable WebGPU')
  else {
    assert.equal(await f.inputValue('.model-pick'), 'tin:0.8b')
    assert.match(await f.textContent('#run'), /^Download \d+ MB and run$/)
    // beside the download, the mock is one press away
    assert.equal(await f.isVisible('#mock-run'), true); assert.equal(await f.isVisible('#message'), true)
    await fits(f, 'model idle'); await shot(page, 'model-idle')
    await f.click('#mock-run'); await f.waitForSelector('.ask', { timeout: 30000 })
    assert.match(await text(f), /Not a model/); assert.equal(await f.inputValue('.model-pick'), 'mock')
    await f.click('.ask button.go'); await ended(f)
    await f.selectOption('.model-pick', 'tin:0.8b')
    await f.selectOption('.model-pick', 'tin:2b'); await f.waitForFunction(() => /1,087 MB/.test(document.querySelector('#run').textContent))
    for (const [model, answer] of [['tin:0.8b', false], ['tin:2b', true]]) {
      await f.selectOption('.model-pick', model)
      await f.click('#run'); await f.waitForSelector('.ask', { timeout: 30000 })
      assert.equal(await f.evaluate(() => document.activeElement.textContent), 'No')
      assert.match(await text(f), new RegExp(`turn 1: ${model.replace('.', '\\.')} \\(in this tab\\)[\\s\\S]*tool call\\s+pay\\(\\{"shop":"florist","euros":7\\}\\)`))
      assert.doesNotMatch(await text(f), /paid 7/, 'a model waits like the mock')
      await shot(page, `model-asking-${model.slice(4)}`)
      await f.click(answer ? '.ask button.go' : '.ask button:not(.go)'); await ended(f)
      const said = await text(f)
      assert.match(said, new RegExp(`printed\\s+scripted answer from tin-${model.slice(4).replace('.', '\\.')}`))
      assert.equal(/result\s+pay: paid 7 euros to florist/.test(said), answer, said)
      assert.doesNotMatch(said, /mock/i, 'nothing here is the mock')
      console.log(`ok model ${model} ${answer ? 'yes' : 'no'}`)
    }
    assert.deepEqual(outside, [], 'the scripted engine downloads nothing')
    assert.deepEqual(problems, [])
  }
  await chrome.close()
}
server.close()
console.log('PASS: the demo')
