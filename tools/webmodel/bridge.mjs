// node tools/webmodel/bridge.mjs [port] — headless Chrome (WebGPU) + WebLLM behind POST /complete {prompt,max_tokens}.
import http from 'node:http';
const { chromium } = await import(process.env.PLAYWRIGHT || new URL('../../docs/node_modules/playwright/index.mjs', import.meta.url).href);
const PORT = +(process.argv[2] || 8797), PAGE = process.env.PAGE || 'http://127.0.0.1:8790/bridge.html';
// a persistent profile: incognito contexts have a small Cache API quota (the 1.4 GB f16 build fails there), and the
// cache survives restarts like a returning visitor's
const ctx = await chromium.launchPersistentContext(process.env.PROFILE || '/tmp/tin-webmodel-profile', { channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu'] });
const p = ctx.pages()[0] || await ctx.newPage();
p.on('pageerror', e => console.error('[pageerror]', e.message));
p.on('requestfailed', r => console.error('[requestfailed]', r.url(), r.failure()?.errorText));
p.on('response', r => { if (r.status() >= 400) console.error('[http]', r.status(), r.url()) });
await p.goto(PAGE);
await p.waitForFunction(() => window.complete, null, { timeout: 600000 });
console.log('ready LOAD_MS', await p.evaluate(() => Math.round(window.LOAD_MS)));
let busy = Promise.resolve();
http.createServer((req, res) => {
  let body = ''; req.on('data', c => body += c); req.on('end', () => {
    busy = busy.then(async () => {
      try { const { prompt, max_tokens } = JSON.parse(body);
        const r = await p.evaluate(([a, m]) => window.complete(a, m), [prompt, max_tokens]);
        res.end(JSON.stringify(r));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: String(e) })); }
    });
  });
}).listen(PORT, '127.0.0.1', () => console.log('listening', PORT));
