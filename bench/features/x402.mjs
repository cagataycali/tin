#!/usr/bin/env node
// x402, as native executables on 127.0.0.1: the local facilitator (test USDC in SQLite, the real checks, no chain) and
// the shop of examples/x402, built with `tin build --native`.
//   node x402.mjs [--out=file.json]
//   purchase     a buyer process buying N jokes, each: quote (the 402), approve (TIN_APPROVE), sign, pay (the shop
//                asks the facilitator to verify, tells the joke, settles), the receipt. Per purchase: (T(50) − T(10)) / 40.
//   paid/s       2000 payments signed ahead (each its own nonce), sent to the shop 16 at a time by a Node client: paid
//                requests per second and their latency, each verified and settled on the ledger.
//   crypto       one EIP-3009 authorization signed as EIP-712 typed data and recovered (keccak256 + secp256k1), Tin
//                native and tin run against viem, which the x402 npm packages sign with. Per op: (T(2000) − T(200)) / 1800.
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, tmpdir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]))
const TIN = process.env.TIN ?? join(here, '../../bin/tin')
const repo = dirname(dirname(TIN))
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1] }
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))] }
const tmp = mkdtempSync(join(tmpdir(), 'tin-x402-bench-'))
const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', ADDR = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const SHOP = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'
const build = (src, out) => execFileSync(TIN, ['build', src, '--native', '-o', join(tmp, out)], { encoding: 'utf8' })
build(join(repo, 'examples/x402/facilitator.tin'), 'facilitator')
build(join(repo, 'examples/x402/shop.tin'), 'shop')
build(join(here, 'x402/buyloop.tin'), 'buyloop')
build(join(here, 'x402/signloop.tin'), 'signloop')
build(join(here, 'x402/crypto.tin'), 'crypto')

const FP = 18601, SP = 18602
const env = { ...process.env, X402_LEDGER: join(tmp, 'ledger.db'), X402_PAY_TO: SHOP, X402_FACILITATOR: `http://127.0.0.1:${FP}`, X402_BASE_URL: `http://127.0.0.1:${SP}` }
const serve = (exe, port) => new Promise((ok, fail) => {
  const p = spawn(join(tmp, exe), ['--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let seen = ''
  const look = (d) => { seen += d; if (/listening on/.test(seen)) ok(p) }
  p.stdout.on('data', look), p.stderr.on('data', look)
  p.on('exit', (c) => fail(new Error(`${exe} exited ${c}: ${seen}`)))
})
const fac = await serve('facilitator', FP)
const shop = await serve('shop', SP)
process.on('exit', () => { fac.kill(); shop.kill() })
const url = `http://127.0.0.1:${SP}/joke`
await fetch(`http://127.0.0.1:${FP}/faucet`, { method: 'POST', body: JSON.stringify({ address: ADDR, amount: '100.00' }) })

const timed = (exe, a, extra) => {
  const t0 = performance.now()
  const r = spawnSync(join(tmp, exe), a, { env: { ...env, TIN_WALLET_KEY: KEY, ...extra }, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] })
  if (r.status !== 0) throw new Error(`${exe}: ${r.stderr}`)
  return { ms: performance.now() - t0, out: r.stdout }
}
// purchases
const per = []
for (let rep = 0; rep < 3; rep++) {
  const small = timed('buyloop', [url], { N: '10', TIN_APPROVE: 'x402.pay' })
  const big = timed('buyloop', [url], { N: '50', TIN_APPROVE: 'x402.pay' })
  if (small.out.trim() !== '10' || big.out.trim() !== '50') throw new Error(`purchases: ${small.out} ${big.out}`)
  per.push((big.ms - small.ms) / 40)
}
// a GET after the event loop was held by spawnSync: Node's fetch may reuse a connection the server closed meanwhile (it
// could not see the close), so a reset is tried once more on a new connection
const balance = async (a) => {
  const get = async () => (await (await fetch(`http://127.0.0.1:${FP}/balance/${a}`)).json()).balance
  try { return await get() } catch (e) { if (e.cause?.code !== 'ECONNRESET') throw e; return await get() }
}

// paid requests per second: headers signed ahead, each sent once
const signed = timed('signloop', [url], { N: '2000', TIN_APPROVE: 'x402.sign' }).out.trim().split('\n')
if (signed.length !== 2000 || signed.some((h) => h === 'not signed')) throw new Error('signing failed')
const lat = []
let paid = 0, next = 0
const t0 = performance.now()
await Promise.all(Array.from({ length: 16 }, async () => {
  while (next < signed.length) {
    const h = signed[next++]
    const s = performance.now()
    const r = await fetch(url, { headers: { 'payment-signature': h } })
    const body = await r.text()
    lat.push(performance.now() - s)
    if (r.status === 200 && body.includes('Exact change') && r.headers.get('payment-response')) paid++
  }
}))
const paidSecs = (performance.now() - t0) / 1000

// crypto: Tin native, tin run, viem
const opMs = (run) => { const s = run(200), b = run(2000); return (b - s) / 1800 }
const tinNative = (n) => { const r = timed('crypto', [], { N: String(n) }); if (r.out.trim() !== String(n)) throw new Error('crypto'); return r.ms }
const tinRun = (n) => { const t = performance.now(); const r = spawnSync(TIN, ['run', join(here, 'x402/crypto.tin')], { env: { ...process.env, N: String(n) }, encoding: 'utf8' }); if (r.stdout.trim() !== String(n)) throw new Error(`tin run crypto: ${r.stderr}`); return performance.now() - t }
const viem = (n) => { const t = performance.now(); const r = spawnSync(process.execPath, [join(here, 'node/crypto-viem.mjs')], { env: { ...process.env, N: String(n) }, encoding: 'utf8' }); if (r.stdout.trim() !== String(n)) throw new Error(`viem: ${r.stderr}`); return performance.now() - t }
const crypto = { 'Tin native (ms per sign + recover)': median([0, 1, 2].map(() => opMs(tinNative))), 'tin run (ms)': median([0, 1, 2].map(() => opMs(tinRun))), 'viem on Node (ms)': median([0, 1, 2].map(() => opMs(viem))) }

const out = {
  date: new Date().toISOString(), tin: execFileSync(TIN, ['--version'], { encoding: 'utf8' }).trim(),
  purchase: { msPerPurchase: median(per), runs: per },
  paidPerSecond: { sent: signed.length, paid, perSec: paid / paidSecs, p50ms: median(lat), p99ms: pct(lat, 0.99) },
  ledger: { buyer: await balance(ADDR), shop: await balance(SHOP) },
  crypto,
}
writeFileSync(args.out ?? join(here, 'x402.json'), JSON.stringify(out, null, 2))
console.log(JSON.stringify(out, null, 1))

process.exit(0)
