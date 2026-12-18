// Voice in the playground, in headless Chromium on the built site (dist/): a fake microphone, and a fake OpenAI Realtime
// and Gemini Live served over TLS on this machine. Chromium resolves the two provider hosts to that server and every
// other name to nothing, so no request can leave the machine. Checked: Talk, the transcript, the tool call and its
// Yes/No, barge-in, Stop (microphone released, socket closed), where the key goes, and that it goes nowhere else.
// Needs openssl (a throwaway certificate). SKIP_UI=1 skips it; SHOTS=<dir> also saves screenshots.
import { createServer } from 'node:http'
import { createServer as createTls } from 'node:https'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { chromium } from 'playwright'
import AxeBuilder from '@axe-core/playwright'
import { themed } from '../../site/theme.mjs'
import { offlineModels } from './offline-models.mjs'
import { nodeSocket } from '../../src/serve-node.ts'

if (process.env.SKIP_UI === '1') { console.log('check-voice: skipped (SKIP_UI=1)'); process.exit(0) }
const dist = new URL('../dist/', import.meta.url).pathname
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.json': 'application/json' }
const site = createServer(async (req, res) => {
  let path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  if (!path.startsWith('/docs/')) { res.writeHead(404).end(); return }
  path = join(dist, path.slice(5))
  try { if ((await stat(path)).isDirectory()) path = join(path, 'index.html') } catch {}
  let body; try { body = await readFile(path) } catch { if (!res.headersSent) res.writeHead(404).end('not found'); return }
  res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(body)
}).listen(0)
const root = `http://localhost:${site.address().port}/docs/`

// ── the fake providers ────────────────────────────────────────────────────
const OPENAI_KEY = 'sk-visitor-openai-0123456789', GEMINI_KEY = 'AIza-visitor-gemini-0123456789', SECRET = 'ek_short_lived_0123'
const HOSTS = ['api.openai.com', 'generativelanguage.googleapis.com']
let seen   // what reached the providers in this run
const reset = () => (seen = { http: [], upgrades: [], messages: [], closed: 0 })
reset()
const pcm = (seconds) => Buffer.from(new Int16Array(24000 * seconds).map((_, i) => Math.round(Math.sin(i / 9) * 3000)).buffer).toString('base64')
const dir = mkdtempSync(join(tmpdir(), 'tin-voice-'))
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=api.openai.com', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' })
const fake = createTls({ key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }, (req, res) => {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'POST' }
  if (req.method === 'OPTIONS') return void res.writeHead(204, cors).end()
  seen.http.push({ host: req.headers.host, url: req.url, auth: req.headers.authorization })
  if (req.url !== '/v1/realtime/client_secrets') return void res.writeHead(404, cors).end()
  if (req.headers.authorization !== `Bearer ${OPENAI_KEY}`) return void res.writeHead(401, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: `Incorrect API key provided: ${req.headers.authorization?.slice(7)}` } }))
  res.writeHead(200, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify({ value: SECRET, expires_at: 0 }))
}).listen(0)
fake.on('upgrade', (req, sock) => {
  const protocols = req.headers['sec-websocket-protocol']
  seen.upgrades.push({ host: req.headers.host, url: req.url, protocols })
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n${protocols ? 'sec-websocket-protocol: realtime\r\n' : ''}\r\n`)
  const ws = nodeSocket(sock)
  ws.onclose = () => seen.closed++
  const gemini = req.headers.host.startsWith('generativelanguage')
  const send = (e) => ws.send(gemini ? Buffer.from(JSON.stringify(e)) : JSON.stringify(e))
  let audio = 0, replies = 0
  ws.onmessage = (data) => {
    const m = JSON.parse(String(data))
    seen.messages.push(m)
    if (gemini) {
      if (m.setup) send({ setupComplete: {} })
      if (m.realtimeInput && ++audio === 3) {
        send({ serverContent: { inputTranscription: { text: 'a wake-up call for room 12 at seven' } } })
        send({ toolCall: { functionCalls: [{ id: 'call_g', name: 'wakeUpCall', args: { room: 12, time: '7:00' } }] } })
      }
      if (m.toolResponse) {
        send({ serverContent: { outputTranscription: { text: 'Booked for seven.' }, modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm(1) } }] } } })
        setTimeout(() => { send({ serverContent: { interrupted: true } }); send({ serverContent: { turnComplete: true } }) }, 300)
      }
      return
    }
    if (m.type === 'input_audio_buffer.append' && ++audio === 3) {
      send({ type: 'input_audio_buffer.speech_started', item_id: 'u1' })
      send({ type: 'input_audio_buffer.committed', item_id: 'u1' })
      send({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'a wake-up call for room 12 at seven' })
      send({ type: 'response.created', response: { id: 'r1' } })
      send({ type: 'response.output_item.done', response_id: 'r1', item: { type: 'function_call', status: 'completed', call_id: 'call_1', name: 'wakeUpCall', arguments: '{"room":12,"time":"7:00"}' } })
      send({ type: 'response.done', response: { id: 'r1', output: [] } })
    }
    if (m.type === 'response.create') {
      const id = `r${++replies + 1}`
      send({ type: 'response.created', response: { id } })
      send({ type: 'response.output_audio_transcript.delta', response_id: id, delta: 'All right, ' })
      send({ type: 'response.output_audio_transcript.delta', response_id: id, delta: 'noted.' })
      send({ type: 'response.output_audio.delta', response_id: id, delta: pcm(4) })
      // the guest talks over the reply
      setTimeout(() => {
        send({ type: 'input_audio_buffer.speech_started', item_id: 'u2' })
        send({ type: 'response.done', response: { id, status: 'cancelled', output: [] } })
      }, 300)
    }
  }
})
await new Promise((r) => fake.once('listening', r))

// ── the browser ───────────────────────────────────────────────────────────
const to = `127.0.0.1:${fake.address().port}`
const browser = await chromium.launch({ args: [
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--ignore-certificate-errors',
  `--host-resolver-rules=${HOSTS.map((h) => `MAP ${h}:443 ${to}`).join(', ')}, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1`,
] })
offlineModels(browser)
const fails = []
const expect = (cond, msg) => { if (!cond) throw new Error(msg) }
const check = async (name, fn) => {
  reset()
  try { await fn(); console.log(`  ✓ ${name}`) } catch (e) { fails.push(`${name}: ${e.message}`); console.log(`  ✗ ${name}: ${e.message.split('\n').slice(0, 4).join('\n    ')}`) }
}
const shots = process.env.SHOTS
if (shots) mkdirSync(shots, { recursive: true })
const shot = async (p, name) => { if (shots) await p.screenshot({ path: join(shots, name + '.png'), fullPage: true }) }

/** A fresh visitor on /play with the voice example; counts microphone requests and keeps the tracks. */
async function open({ viewport = { width: 1280, height: 900 }, delayMic = 0, theme = 'light' } = {}) {
  // a visitor who chose this theme (site/theme.mjs), the system set to the other
  const ctx = await themed(browser, { viewport, permissions: ['microphone'], ignoreHTTPSErrors: true }, theme)
  await ctx.addInitScript((delay) => {
    window.__mic = 0; window.__tracks = []
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async (c) => { window.__mic++; await new Promise((r) => setTimeout(r, delay)); const s = await real(c); window.__tracks.push(...s.getTracks()); return s }
  }, delayMic)
  const p = await ctx.newPage()
  p.logs = []; p.hosts = new Set()
  p.on('console', (m) => p.logs.push(m.text()))
  p.on('pageerror', (e) => p.logs.push('pageerror: ' + e.message))
  ctx.on('request', (r) => p.hosts.add(new URL(r.url()).hostname))
  await p.goto(root + 'play/#ex=' + encodeURIComponent('agents/14-call'))
  await p.waitForFunction(() => /voice agent/.test(document.querySelector('#source').value))
  return p
}
const text = (p, sel) => p.textContent(sel)
const until = (p, sel, re, timeout = 15000) => p.waitForFunction(([s, r]) => new RegExp(r).test(document.querySelector(s).textContent), [sel, re.source], { timeout })
  .catch(async () => { throw new Error(`${sel} never showed ${re}: ${(await text(p, sel)).slice(0, 300)} | output: ${(await text(p, '#output')).slice(-300)}`) })
const released = (p) => p.waitForFunction(() => window.__tracks.length > 0 && window.__tracks.every((t) => t.readyState === 'ended'), null, { timeout: 5000 })
const stored = (p) => p.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, url: location.href }))
const clean = async (p, key) => {
  const html = await p.content()
  expect(!html.includes(key) && !html.includes(SECRET), 'a key or secret is in the page')
  expect(!p.logs.join('\n').includes(key), 'the key is in the console')
  const s = await stored(p)
  expect(!s.includes(key), 'the key is stored or in the address: ' + s)
  await p.evaluate(() => document.getElementById('more').setAttribute('open', '')); await p.click('#share')
  expect(!Buffer.from(/code=([\w-]+)/.exec(p.url())?.[1] ?? '', 'base64url').toString().includes(key) && !p.url().includes(key), 'the key is in the share link')
}
const onlyHosts = (p, ...allowed) => {
  const other = [...p.hosts].filter((h) => h && h !== 'localhost' && !allowed.includes(h))
  expect(other.length === 0, 'requests went elsewhere: ' + other.join(', '))
}

await check('Talk is the button; the microphone is asked for only then; the mock hears and answers; Stop releases it', async () => {
  const p = await open()
  expect((await text(p, '#run')) === 'Talk' && await p.isVisible('#voice') && !(await p.isVisible('#v-key')), 'no Talk button, no voice section, or a key field for the mock')
  expect((await p.evaluate(() => window.__mic)) === 0, 'the microphone was asked for before Talk')
  await p.click('#run')
  await until(p, '#v-log', /you ?\(\d\.\d s of speech\)[\s\S]*agent ?mock: /)
  await until(p, '#v-state', /connected: mock.*microphone on/)
  expect((await text(p, '#output')).includes('not a real model'), 'the mock is not labelled')
  expect((await text(p, '#run')) === 'Stop', 'no Stop')
  await p.click('#run')
  await released(p)
  expect((await text(p, '#run')) === 'Talk', 'Talk did not come back')
  onlyHosts(p)
  await p.context().close()
})

await check('Stop while the permission prompt is open: the microphone is released when it arrives', async () => {
  const p = await open({ delayMic: 800 })
  await p.click('#run'); await p.waitForFunction(() => window.__mic === 1)
  await p.click('#run')
  await released(p)
  await p.context().close()
})

await check('a real provider without a key: says so, asks for no microphone, connects nowhere', async () => {
  const p = await open()
  await p.selectOption('#v-provider', 'openai')
  expect((await p.inputValue('#source')).includes('model: "openai-realtime:gpt-realtime-2.1"'), 'the code does not name the picked model')
  expect((await p.getAttribute('#v-key', 'type')) === 'password', 'the key field is not masked')
  expect((await text(p, '#v-where')).includes('only to api.openai.com'), 'the page does not say where the key goes')
  await p.click('#run')
  await until(p, '#v-state', /enter your OpenAI Realtime key/)
  expect((await p.evaluate(() => window.__mic)) === 0 && seen.upgrades.length + seen.http.length === 0, 'it started anyway')
  await p.context().close()
})

for (const answer of ['deny', 'allow']) {
  await check(`OpenAI Realtime: client secret, transcript, tool call, ${answer}, barge-in, Stop; the key only to api.openai.com`, async () => {
    const p = await open()
    await p.selectOption('#v-provider', 'openai')
    await p.fill('#v-key', OPENAI_KEY)
    await p.click('#run')
    await p.waitForSelector('#approve-dialog[open]')
    expect((await text(p, '#approve-tool')) === 'wakeUpCall' && /"room": 12/.test(await text(p, '#approve-args')), 'the dialog does not show the call')
    if (answer === 'allow') await shot(p, 'voice-openai-approve')
    await p.click(`#approve-dialog .${answer}`)
    await until(p, '#v-log', answer === 'allow' ? /wake-up call booked: room 12 at 7:00/ : /not run ?Tool call not approved/)
    await until(p, '#v-log', /you interrupted/)
    const log = await text(p, '#v-log')
    expect(/you ?a wake-up call for room 12/.test(log) && /tool ?wakeUpCall\(/.test(log) && /All right, noted\./.test(log), 'transcript or tool call missing: ' + log)
    await p.waitForTimeout(300)
    expect((await text(p, '#v-log')).split('All right, noted.').length === 2, 'the interrupted reply shows twice: ' + (await text(p, '#v-log')))
    if (answer === 'allow') await shot(p, 'voice-openai')
    // the documented browser way in: the key to the mint call, the short-lived secret to the socket
    expect(seen.http.length === 1 && seen.http[0].host === 'api.openai.com' && seen.http[0].auth === `Bearer ${OPENAI_KEY}`, 'mint: ' + JSON.stringify(seen.http))
    expect(seen.upgrades.length === 1 && seen.upgrades[0].url === '/v1/realtime?model=gpt-realtime-2.1' && seen.upgrades[0].protocols === `realtime, openai-insecure-api-key.${SECRET}`, 'socket: ' + JSON.stringify(seen.upgrades))
    expect(!JSON.stringify(seen.messages).includes(OPENAI_KEY), 'the key went over the socket')
    expect(seen.messages[0].session.tools.map((t) => t.name).join() === 'deskTime,wakeUpCall', 'tools: ' + JSON.stringify(seen.messages[0]).slice(0, 200))
    await p.click('#run')
    await released(p)
    for (let i = 0; i < 50 && !seen.closed; i++) await p.waitForTimeout(100)
    expect(seen.closed === 1, 'the socket stayed open after Stop')
    await clean(p, OPENAI_KEY)
    onlyHosts(p, 'api.openai.com')
    await p.context().close()
  })
}

await check('a refused key reads clearly and is not printed', async () => {
  const p = await open()
  await p.selectOption('#v-provider', 'openai')
  await p.fill('#v-key', 'sk-wrong-key-0123456789')
  await p.click('#run')
  await until(p, '#output', /no client secret from api\.openai\.com \(HTTP 401: Incorrect API key provided: \[key\]\)/)
  expect(seen.upgrades.length === 0, 'a socket was opened anyway')
  await released(p)
  await clean(p, 'sk-wrong-key-0123456789')
  await p.context().close()
})

await check('Gemini Live: setup, transcript, tool call, Yes, barge-in; the key only to generativelanguage.googleapis.com', async () => {
  const p = await open()
  await p.selectOption('#v-provider', 'gemini')
  expect((await p.inputValue('#source')).includes('model: "gemini-live:gemini-3.8-live"'), 'the code does not name the picked model')
  await p.fill('#v-key', GEMINI_KEY)
  // "approve all" (a link can set it) does not apply to a real voice model: it asks
  await p.evaluate(() => { document.getElementById('approve').value = 'yes' })
  await p.click('#run')
  await p.waitForSelector('#approve-dialog[open]')
  await p.click('#approve-dialog .allow')
  await until(p, '#v-log', /you ?a wake-up call for room 12[\s\S]*tool ?wakeUpCall[\s\S]*wake-up call booked/)
  await until(p, '#v-log', /Booked for seven\./)
  await until(p, '#v-log', /you interrupted/)
  expect(seen.http.length === 0 && seen.upgrades.length === 1, 'unexpected requests')
  expect(seen.upgrades[0].host === 'generativelanguage.googleapis.com' && seen.upgrades[0].url.endsWith(`BidiGenerateContent?key=${GEMINI_KEY}`) && !seen.upgrades[0].protocols, 'socket: ' + JSON.stringify(seen.upgrades))
  expect(seen.messages[0].setup.model === 'models/gemini-3.8-live', 'setup: ' + JSON.stringify(seen.messages[0]).slice(0, 200))
  expect(seen.messages.some((m) => m.realtimeInput?.audio?.mimeType === 'audio/pcm;rate=16000'), 'mic audio did not arrive at 16 kHz')
  await shot(p, 'voice-gemini')
  await p.click('#run')
  await released(p)
  await clean(p, GEMINI_KEY)
  onlyHosts(p, 'generativelanguage.googleapis.com')
  await p.context().close()
})

await check('keep for this tab uses sessionStorage only and survives a reload; Forget key removes it', async () => {
  const p = await open()
  await p.selectOption('#v-provider', 'gemini')
  await p.fill('#v-key', GEMINI_KEY)
  let s = JSON.parse(await stored(p))
  expect(!JSON.stringify(s).includes(GEMINI_KEY), 'kept without being asked')
  await p.check('#v-keep')
  s = JSON.parse(await stored(p))
  expect(s.session['tin.voice.key.gemini'] === GEMINI_KEY && !JSON.stringify(s.local).includes(GEMINI_KEY), 'not in sessionStorage only: ' + JSON.stringify(s))
  await p.reload()
  await p.waitForFunction(() => /voice agent/.test(document.querySelector('#source').value))
  await p.selectOption('#v-provider', 'gemini')
  expect((await p.inputValue('#v-key')) === GEMINI_KEY && await p.isChecked('#v-keep'), 'not kept across a reload')
  await p.click('#v-forget')
  expect((await p.inputValue('#v-key')) === '' && !(await stored(p)).includes(GEMINI_KEY), 'Forget key left it')
  await p.context().close()
})

await check('the voice section fits a phone and has no serious accessibility violation, light and dark', async () => {
  for (const theme of ['light', 'dark']) {
    const p = await open({ viewport: { width: 375, height: 800 }, theme })
    await p.selectOption('#v-provider', 'openai')
    await p.fill('#v-key', OPENAI_KEY)
    const wide = await p.evaluate(() => [...document.querySelectorAll('.bar > *, #voice > *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).map((e) => e.textContent.trim().slice(0, 30)))
    expect(wide.length === 0 && await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'clipped at 375 px: ' + wide.join(', '))
    await shot(p, `voice-phone-${theme}`)
    await p.click('#run'); await p.waitForSelector('#approve-dialog[open]'); await p.click('#approve-dialog .allow')
    await until(p, '#v-log', /you interrupted/)
    const bad = (await new AxeBuilder({ page: p }).analyze()).violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')
    expect(bad.length === 0, bad.map((v) => `${v.id}: ${v.nodes[0].target.join(' ')}`).join('; '))
    await p.context().close()
  }
})

await browser.close()
site.close()
fake.closeAllConnections()
fake.close()
rmSync(dir, { recursive: true, force: true })
if (fails.length) { console.error(`check-voice: ${fails.length} failing`); process.exit(1) }
console.log('check-voice: all browser checks pass')
process.exit(0)
