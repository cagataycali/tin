// End-to-end check of the playground's in-tab Tin model: headless Chrome with WebGPU opens /docs/play/ with an agent
// program, picks tin:0.8b, runs it (confirming the download), and waits for the tool call + answer.
//   node tools/webmodel/play-check.mjs [base=http://127.0.0.1:4399] [shot.png]
const { chromium } = await import(process.env.PLAYWRIGHT || new URL('../../docs/node_modules/playwright/index.mjs', import.meta.url).href)
const base = process.argv[2] || 'http://127.0.0.1:4399', shot = process.argv[3] || 'play-check.png'
const SRC = `/// Add two integers.
tool fn add(a: int, b: int): int => a + b

agent Calc { model: "tin:0.8b", tools: [add] }

fn main() {
  print(Calc("What is 17 + 25? Use the add tool, then answer with the number."))
}
`
const enc = Buffer.from(SRC).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const ctx = await chromium.launchPersistentContext(process.env.PROFILE || '/tmp/tin-webmodel-play-profile', { channel: 'chrome', headless: !process.env.HEADFUL, args: process.env.NOGPU ? ['--disable-webgpu', '--disable-gpu'] : ['--enable-unsafe-webgpu'], viewport: { width: 1280, height: 900 } })
const p = ctx.pages()[0] || await ctx.newPage()
await p.addInitScript(() => localStorage.setItem('tin.model', 'tin:0.8b'))
p.on('pageerror', (e) => console.log('[pageerror]', e.message))
p.on('console', (m) => { if (m.type() === 'error') console.log('[console]', m.text().slice(0, 300)) })
const t0 = Date.now()
await p.goto(process.env.EX ? `${base}/docs/play/#ex=${encodeURIComponent(process.env.EX)}` : `${base}/docs/play/#code=${enc}`)
await p.click('#run')
await p.click('.model-yes', { timeout: 5000 }).catch(() => {})   // asked once per browser profile
let seenBar = false
for (;;) {
  await p.waitForTimeout(1000)
  if (!seenBar && await p.isVisible('#model-load')) { seenBar = true; await p.screenshot({ path: shot.replace('.png', '-loading.png') }); console.log('progress:', await p.textContent('#model-text')) }
  const out = await p.textContent('#output')
  if (/\[finished|runtime error|panic|compile/.test(out) || Date.now() - t0 > 280000) break
}
await p.click('[data-tab="trace"]'); const trace = await p.textContent('#trace'); await p.click('[data-tab="output"]')
await p.screenshot({ path: shot })
const barHiddenAtEnd = !(await p.isVisible('#model-load'))
console.log(JSON.stringify({ barHiddenAtEnd, seconds: (Date.now() - t0) / 1000, sawProgressBar: seenBar, output: await p.textContent('#output'), trace: trace.slice(0, 1500) }, null, 1))
await ctx.close()
