// The console pictures on the home page (site/public/console{,-phone}-{light,dark}.png): the real console, served by
// cloud/console-check.mjs from its example data with every request succeeding, cut to the deployments list; the phone
// one is the console at a phone's width, so its text stays readable. The home page reserves 552 × 187 and 358 × 187 CSS
// px for them (site/pages/index.html, tests/site.test.ts) and draws the ink outline, corners and shadow around them
// itself (.shot, site/site.css), so the picture is the table's rows without its own outline: each viewport gives the
// table that width, and the picture is that box from the table's top-left corner, the panel colour under the outline and
// below the last row. Only the screenshot's page skips the console's style policy, for that one rule. A table taller
// than the box stops the script: change the page, the test and this file together.
//   node site/console-shot.mjs          (playwright from docs/node_modules, or PLAYWRIGHT=/path/to/index.mjs)
import { spawn } from 'node:child_process'
import { join } from 'node:path'

const here = import.meta.dirname
const { chromium } = await import(process.env.PLAYWRIGHT ?? join(here, '../docs/node_modules/playwright/index.mjs'))
const { themed } = await import('./theme.mjs')
const port = 8791
const server = spawn(process.execPath, [join(here, '../cloud/console-check.mjs')], { env: { ...process.env, SERVE: String(port), HEALTHY: '1' }, stdio: ['ignore', 'pipe', 'inherit'] })
await new Promise((ready, failed) => { server.stdout.on('data', (d) => { if (String(d).includes('console fixture')) ready() }); server.on('exit', () => failed(new Error('the console fixture did not start'))) })
const browser = await chromium.launch()
// [file, viewport width, the box the home page reserves]; the console's gutters are 32 px, 16 px from 480 px down
const SHOTS = [['console', 616, 552, 187], ['console-phone', 390, 358, 187]]
try {
  for (const [name, viewport, width, height] of SHOTS) for (const scheme of ['light', 'dark']) {
    // the console in that theme, chosen as a visitor chooses it (site/theme.mjs)
    const ctx = await themed(browser, { viewport: { width: viewport, height: 700 }, deviceScaleFactor: 2, bypassCSP: true }, scheme)
    const page = await ctx.newPage()
    await page.goto(`http://localhost:${port}/console`)
    await page.addStyleTag({ content: 'main table{border:0;border-radius:0}body{background:var(--panel)}' })
    const box = await page.locator('main table').boundingBox()
    if (Math.round(box.width) !== width || box.height > height) throw new Error(`${name}: the deployments table is ${box.width} × ${box.height}, the home page reserves ${width} × ${height}`)
    await page.screenshot({ path: join(here, `public/${name}-${scheme}.png`), clip: { x: box.x, y: box.y, width, height } })
    console.log(name, scheme, `${box.width} × ${box.height.toFixed(1)} in ${width} × ${height}`)
    await ctx.close()
  }
} finally {
  await browser.close()
  server.kill()
}
