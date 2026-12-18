// std/x402 and std/x402/facilitator: money, offers and the wallet's choice, what a person is asked, what the compiler
// refuses (paying without approve, a seller without its grants, request text in a header), and the whole flow through
// the real programs of examples/x402 run in process: the buyer (tin run's runtime) → the shop (a server handler) → the
// local facilitator (a server handler on a SQLite ledger), each http() call handed to the next one, no ports.
// The keys are the public Hardhat/Anvil test keys: well known, holding nothing.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile, CompileError } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { instantiate } from '../src/runtime.ts'
import type { RuntimeOptions } from '../src/runtime.ts'
import { createHandler } from '../src/serve.ts'
import { nodeFs } from '../src/fs-node.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'tin-x402-'))
const example = (f: string) => readFileSync(join(root, 'examples/x402', f), 'utf8')

// Hardhat/Anvil's public test accounts
const KEY1 = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
const ADDR1 = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const SHOP = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'
const KEY3 = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6'
const OTHER = '0x90F79bf6EB2c4f870365E785982E1f101E93b906'
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'

function built(file: string, src: string) {
  const j = bundle(join(dir, file), src)
  return compile(j.src, join(dir, file), { segments: j.segments })
}

/** a program with std imports: its output, and the error if it failed */
async function run(src: string, opts: RuntimeOptions = {}): Promise<string> {
  let out = ''
  const instance = await instantiate(built('main.tin', src).wasm, { write: (t) => (out += t), compile, ...opts })
  await instance.run()
  return out
}

function compileError(src: string, file = 'main.tin'): string {
  try {
    built(file, src)
  } catch (e) {
    if (e instanceof CompileError) return e.message
    throw e
  }
  throw new Error('compiled')
}

const b64json = (s: string | null) => JSON.parse(Buffer.from(s ?? '', 'base64').toString('utf8'))

test('usd and usdc are exact atomic units, shown as people read them', async () => {
  const out = await run(`import "std/x402"
fn main() {
  print(x402.usd(0.01).atomic)
  print(x402.usd(0.001))
  print(x402.usd(2.5))
  print(x402.usdc("12.345678"))
  print(x402.usdc("1"))
  print(x402.usdc("0.0000001"))
  print(x402.usdc("-1"))
  print(x402.usdc("1."))
  print(x402.usdc("2000000000"))
  print(x402.usd(0.1).atomic + x402.usd(0.2).atomic == x402.usd(0.3).atomic)
}`)
  assert.deepEqual(out.trimEnd().split('\n'), [
    '10000', '0.001 USDC', '2.50 USDC', 'Ok(12.345678 USDC)', 'Ok(1.00 USDC)',
    `Err("'0.0000001' is not an amount of USDC: digits, a point and at most 6 decimals")`,
    `Err("'-1' is not an amount of USDC: digits, a point and at most 6 decimals")`,
    `Err("'1.' is not an amount of USDC: digits, a point and at most 6 decimals")`,
    `Err("'2000000000' is over a billion dollars")`,
    'true',
  ])
  await assert.rejects(run(`import "std/x402"\nfn main() { print(x402.usd(0.0000001)) }`), /USDC has 6 decimals/)
})

test('a wallet prints its address and networks, never its key', async () => {
  const out = await run(`import "std/x402"
fn main() {
  let w = x402.wallet("${KEY1}").unwrap()
  print(w)
  print([w])
  print(w.addNetwork("eip155:8453").unwrap())
  print(w.addNetwork("eip155:1"))
  print(x402.wallet(""))
  print(x402.wallet("0x1234"))
}`)
  assert.ok(!out.includes(KEY1.slice(2)), 'the key is never printed')
  assert.deepEqual(out.trimEnd().split('\n'), [
    `wallet ${ADDR1} on Base Sepolia`, `[wallet ${ADDR1} on Base Sepolia]`, `wallet ${ADDR1} on Base Sepolia, Base`,
    `Err("x402 does not know the network 'eip155:1' (known: eip155:84532, eip155:8453)")`,
    'Err("no wallet key: the variable holding it is empty or not set")',
    'Err("a secret key is 32 bytes of hex (0x and 64 digits), not 2 bytes")',
  ])
})

test('the wallet pays only exact USDC on its networks, under its maximum, in the authorization flow, and as offered', async () => {
  const out = await run(`import "std/x402"
fn base(): x402.Offer => x402.Seller { payTo: "${SHOP}", network: "eip155:84532", facilitator: "", baseUrl: "", description: "", maxTimeoutSeconds: 60 }.offers(x402.usd(0.01), "http://shop.test/joke").unwrap()[0]
fn with(o: x402.Offer, key: string, value: string): x402.Offer => x402.Offer { url: o.url, method: o.method, body: o.body, price: o.price, payTo: o.payTo, network: o.network, scheme: o.scheme, amount: o.amount, asset: o.asset, maxTimeoutSeconds: o.maxTimeoutSeconds, description: o.description, accepted: parseJson(o.accepted).unwrap().with(key, Str(value)).stringify(), resource: o.resource, version: o.version }
fn extra(o: x402.Offer, key: string, value: string): x402.Offer {
  let a = parseJson(o.accepted).unwrap()
  x402.Offer { url: o.url, method: o.method, body: o.body, price: o.price, payTo: o.payTo, network: o.network, scheme: o.scheme, amount: o.amount, asset: o.asset, maxTimeoutSeconds: o.maxTimeoutSeconds, description: o.description, accepted: a.with("extra", a.field("extra").with(key, Str(value))).stringify(), resource: o.resource, version: o.version }
}
fn main() {
  let w = x402.wallet("${KEY1}").unwrap()
  let o = base()
  print(o)
  print(w.choose([o], x402.usd(0.01)).isOk())
  print(w.choose([o], x402.usd(0.009)))
  print(w.refuses(x402.Offer { url: o.url, method: o.method, body: o.body, price: o.price, payTo: o.payTo, network: o.network, scheme: "upto", amount: o.amount, asset: o.asset, maxTimeoutSeconds: 60, description: "", accepted: o.accepted, resource: o.resource, version: 2 }))
  print(w.refuses(x402.Offer { url: o.url, method: o.method, body: o.body, price: o.price, payTo: o.payTo, network: "eip155:8453", scheme: o.scheme, amount: o.amount, asset: o.asset, maxTimeoutSeconds: 60, description: "", accepted: o.accepted, resource: o.resource, version: 2 }))
  print(w.refuses(x402.Offer { url: o.url, method: o.method, body: o.body, price: o.price, payTo: o.payTo, network: o.network, scheme: o.scheme, amount: o.amount, asset: "${OTHER}", maxTimeoutSeconds: 60, description: "", accepted: o.accepted, resource: o.resource, version: 2 }))
  print(w.refuses(extra(o, "paymentFlow", "upfront")))
  print(w.refuses(extra(o, "assetTransferMethod", "permit2")))
  print(w.refuses(x402.Offer { url: o.url, method: o.method, body: o.body, price: "0.0001 USDC", payTo: o.payTo, network: o.network, scheme: o.scheme, amount: o.amount, asset: o.asset, maxTimeoutSeconds: 60, description: "", accepted: o.accepted, resource: o.resource, version: 2 }))
  print(w.refuses(x402.Offer { url: o.url, method: o.method, body: o.body, price: o.price, payTo: "${OTHER}", network: o.network, scheme: o.scheme, amount: o.amount, asset: o.asset, maxTimeoutSeconds: 60, description: "", accepted: o.accepted, resource: o.resource, version: 2 }))
  print(w.refuses(with(o, "amount", "1")))
  print(w.addNetwork("eip155:8453").unwrap().refuses(x402.Offer { url: o.url, method: o.method, body: o.body, price: o.price, payTo: o.payTo, network: "eip155:8453", scheme: o.scheme, amount: o.amount, asset: o.asset, maxTimeoutSeconds: 60, description: "", accepted: o.accepted, resource: o.resource, version: 2 }))
}`)
  assert.deepEqual(out.trimEnd().split('\n'), [
    `0.01 USDC to ${SHOP} on Base Sepolia (eip155:84532, test money) for GET http://shop.test/joke`,
    'true',
    'Err("no offer this wallet would pay: 0.01 USDC is more than 0.009 USDC")',
    `Err("the scheme 'upto' is not one this wallet pays (exact)")`,
    'Err("this wallet does not pay on Base (eip155:8453): w.addNetwork(\\"eip155:8453\\") to allow it")',
    `Err("the token ${OTHER} is not USDC on Base Sepolia")`,
    `Err("the payment flow 'upfront' is not one this wallet knows (authorization: verify, run, settle)")`,
    `Err("the transfer method 'permit2' is not one this wallet signs (eip3009)")`,
    'Err("the offer says 0.0001 USDC but its amount is 0.01 USDC: it was changed")',
    `Err("the offer's fields and the seller's requirement disagree: it was changed")`,
    `Err("the offer's fields and the seller's requirement disagree: it was changed")`,
    `Err("the token ${USDC} is not USDC on Base")`,
  ])
})

test('paying is guarded: approve x402.pay compiles, a call without it does not, and an agent pays only through a guarded tool', () => {
  const head = `import "std/x402"\n`
  assert.match(compileError(head + `fn main() {\n  let w = x402.wallet("${KEY1}").unwrap()\n  let o = w.quote("http://shop.test/joke", x402.usd(0.01)).unwrap()\n  print(x402.pay(w, o))\n}\n`), /'x402\.pay' is a guarded tool, and this call skips approval[\s\S]*path: main → x402\.pay[\s\S]*approve x402\.pay\(/)
  built('ok.tin', head + `fn main() {\n  let w = x402.wallet("${KEY1}").unwrap()\n  let o = w.quote("http://shop.test/joke", x402.usd(0.01)).unwrap()\n  print(approve x402.pay(w, o))\n}\n`)
  assert.match(compileError(head + `agent A { model: "mock", tools: [x402.pay] }\nfn main() { print(A("x")) }\n`), /'x402\.pay' is a guarded fn of the standard library, not a tool[\s\S]*write a guarded tool fn of your own that takes plain data/)
  const wrapper = (guard: string) => head + `/// Buy what the offer sells.\n${guard}tool fn buy(offer: x402.Offer): string => match x402.wallet(env("TIN_WALLET_KEY")) {\n  Ok(w) => match x402.pay(w, offer) { Ok(p) => p.body, Err(e) => e },\n  Err(e) => e,\n}\nagent A { model: "mock", tools: [buy] }\nfn main() { print(A("x")) }\n`
  assert.match(compileError(wrapper('')), /tool 'buy' can run 'x402\.pay', which is guarded, without anyone approving it/)
  built('agent.tin', wrapper('guarded '))
  assert.match(compileError(head + `fn main() {\n  let w = x402.wallet("${KEY1}").unwrap()\n  print(approve w.quote("http://x.test/", x402.usd(1.0)))\n}\n`), /`approve` takes a call to a guarded tool by name: `approve deleteFile\(path\)`, or `approve m\.deleteFile\(path\)` for one of module m/)
  assert.match(compileError(head + `fn main() { print(approve x402.usd(1.0)) }\n`), /`approve` is for calling a `guarded tool fn` directly/)
})

test('a seller needs net.fetch for its facilitator and env for its settings, and says so', () => {
  const route = `  get "/joke" (req) => x402.paid(req, x402.usd(0.001), () => "a joke")\n`
  assert.match(compileError(`import "std/x402"\nserver S grants [net.listen, env] {\n${route}}\n`), /the handler of GET \/joke needs 'net\.fetch', which server 'S' does not grant[\s\S]*grants \[net\.listen, env, net\.fetch\]/)
  assert.match(compileError(`import "std/x402"\nserver S grants [net.listen, net.fetch] {\n${route}}\n`), /the handler of GET \/joke needs 'env', which server 'S' does not grant/)
  // settings in code instead of the environment: no env grant
  built('code.tin', `import "std/x402"\nfn shop(): x402.Seller => x402.Seller { payTo: "${SHOP}", network: "eip155:84532", facilitator: "http://127.0.0.1:8403", baseUrl: "", description: "", maxTimeoutSeconds: 60 }\nserver S grants [net.listen, net.fetch] {\n  get "/joke" (req) => shop().paid(req, x402.usd(0.001), () => "a joke")\n}\n`)
})

// ── the whole flow, in process ──────────────────────────────────────────────

/** a server handler for one of examples/x402 (or a program given as text) */
function handler(file: string, env: Record<string, string>, fetchOut?: (r: Request) => Promise<Response>, src?: string) {
  const { wasm } = built(file, src ?? example(file))
  return createHandler({ wasm: new WebAssembly.Module(wasm), log: () => {}, env, fs: nodeFs, ...(fetchOut ? { runtime: { fetch: ((u: string | URL | Request, init?: RequestInit) => fetchOut(new Request(u, without(init)))) as typeof fetch } } : {}) })
}
/** a GET or HEAD request takes no body, whatever the caller passes */
const without = (init?: RequestInit) => (init && /^(GET|HEAD)$/i.test(init.method ?? 'GET') ? { ...init, body: undefined } : init)

function flow() {
  const ledger = join(mkdtempSync(join(tmpdir(), 'tin-x402-ledger-')), 'ledger.db')
  const facilitator = handler('facilitator.tin', { X402_LEDGER: ledger })
  const toFacilitator = (r: Request) => facilitator.fetch(r)
  const shop = handler('shop.tin', { X402_PAY_TO: SHOP, X402_FACILITATOR: 'http://facilitator.test', X402_BASE_URL: 'http://shop.test' }, toFacilitator)
  const paidHeaders: string[] = []
  let strip = false
  const toShop = async (r: Request) => {
    const h = r.headers.get('payment-signature') ?? r.headers.get('x-payment')
    if (h) paidHeaders.push(h)
    const res = await shop.fetch(r)
    if (!strip || res.status !== 402) return res
    // a seller of version 1 only: the 402 has the JSON body and no PAYMENT-REQUIRED header
    const headers = new Headers(res.headers)
    headers.delete('payment-required')
    return new Response(await res.text(), { status: 402, headers })
  }
  const post = async (path: string, body: unknown) => (await facilitator.fetch(new Request('http://facilitator.test' + path, { method: 'POST', body: JSON.stringify(body) }))).json()
  const balance = async (a: string) => (await (await facilitator.fetch(new Request('http://facilitator.test/balance/' + a))).json()).balance
  const asked: [string, unknown][] = []
  const buy = (key: string, yes: boolean, url = 'http://shop.test/joke') =>
    run(example('buy.tin'), {
      env: (n) => ({ TIN_WALLET_KEY: key })[n],
      args: [url],
      fetch: ((u: string | URL | Request, init?: RequestInit) => toShop(new Request(u, without(init)))) as typeof fetch,
      approve: async (tool, input) => (asked.push([tool, input]), yes),
    })
  return { facilitator, shop, toShop, post, balance, asked, buy, paidHeaders, v1: (on: boolean) => (strip = on) }
}

test('the shop asks for payment with a 402: PAYMENT-REQUIRED for version 2, the JSON body for version 1', async () => {
  const f = flow()
  const r = await f.shop.fetch(new Request('http://shop.test/joke'))
  assert.equal(r.status, 402)
  const req = b64json(r.headers.get('payment-required'))
  assert.deepEqual(req, {
    x402Version: 2, error: 'PAYMENT-SIGNATURE header is required', resource: { url: 'http://shop.test/joke' },
    accepts: [{ scheme: 'exact', network: 'eip155:84532', amount: '1000', asset: USDC, payTo: SHOP, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } }],
  })
  const v1 = await r.json()
  assert.equal(v1.x402Version, 1)
  assert.equal(v1.accepts[0].network, 'base-sepolia')
  assert.equal(v1.accepts[0].maxAmountRequired, '1000')
  assert.equal((await f.shop.fetch(new Request('http://shop.test/'))).status, 200)
  assert.deepEqual(await (await f.facilitator.fetch(new Request('http://facilitator.test/supported'))).json(), {
    kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:84532' }, { x402Version: 1, scheme: 'exact', network: 'base-sepolia' }],
    extensions: [], signers: { 'eip155:*': ['0xA4F75b64c592151d86c7829351D435344b1726A1'] },
  })
})

test('a purchase: the person is asked with the price, payee, network and URL, the joke comes with a receipt, the USDC moves', async () => {
  const f = flow()
  assert.deepEqual(await f.post('/faucet', { address: ADDR1, amount: '0.01' }), { address: ADDR1, balance: '0.01 USDC' })
  const out = await f.buy(KEY1, true)
  assert.deepEqual(f.asked, [['x402.pay', { call: `x402.pay(wallet ${ADDR1} on Base Sepolia, 0.001 USDC to ${SHOP} on Base Sepolia (eip155:84532, test money) for GET http://shop.test/joke)` }]])
  const lines = out.trimEnd().split('\n')
  assert.equal(lines[2], 'Why do robots pay in USDC? Exact change.')
  assert.match(lines[3], /^paid 0\.001 USDC in 0x[0-9a-f]{64} on eip155:84532$/)
  assert.equal(await f.balance(ADDR1), '0.009 USDC')
  assert.equal(await f.balance(SHOP), '0.001 USDC')
  // the receipt the shop sent: PAYMENT-RESPONSE
  const again = await f.shop.fetch(new Request('http://shop.test/joke', { headers: { 'payment-signature': f.paidHeaders[0] } }))
  assert.equal(again.status, 402, 'the same payment twice is refused')
  assert.equal(b64json(again.headers.get('payment-required')).error, 'invalid_exact_evm_nonce_already_used')
  assert.equal(await f.balance(ADDR1), '0.009 USDC', 'and moves nothing')
})

test('saying no pays nothing: no payment is sent and the balance stays', async () => {
  const f = flow()
  await f.post('/faucet', { address: ADDR1, amount: '0.01' })
  const out = await f.buy(KEY1, false)
  assert.match(out, /not approved: nothing was paid\n$/)
  assert.equal(f.paidHeaders.length, 0)
  assert.equal(await f.balance(ADDR1), '0.01 USDC')
})

test('an empty wallet, an expired authorization, a payment to someone else and a malformed header are refused', async () => {
  const f = flow()
  assert.match(await f.buy(KEY3, true), /not paid: the payment was refused: invalid_exact_evm_insufficient_balance\n$/)
  await f.post('/faucet', { address: ADDR1, amount: '1.00' })
  // the facilitator's clock an hour ahead: the 60-second authorization has run out by the time it is checked
  assert.deepEqual(await f.post('/clock', { skew: 3600 }), { skew: 3600 })
  assert.match(await f.buy(KEY1, true), /not paid: the payment was refused: invalid_exact_evm_payload_authorization_valid_before\n$/)
  await f.post('/clock', { skew: 0 })
  // signed to another payee but claiming this shop's requirement: the facilitator compares the signed recipient
  const forged = (await run(`import "std/eth"
import "std/x402"
fn main() {
  let w = x402.wallet("${KEY1}").unwrap()
  let o = x402.Seller { payTo: "${SHOP}", network: "eip155:84532", facilitator: "", baseUrl: "", description: "", maxTimeoutSeconds: 60 }.offers(x402.usd(0.001), "http://shop.test/joke").unwrap()[0]
  let now = i64(unixMillis()) / i64(1000)
  let auth = eth.Authorization { from: w.address, to: "${OTHER}", value: "1000", validAfter: "0", validBefore: "{now + i64(60)}", nonce: eth.hexOf(randomBytes(32)) }
  let digest = eth.typedDigest(eth.domainSeparator("USDC", "2", i64(84532), "${USDC}").unwrap(), eth.authorizationHash(auth).unwrap())
  let a = Obj([("from", Str(auth.from)), ("to", Str(auth.to)), ("value", Str(auth.value)), ("validAfter", Str(auth.validAfter)), ("validBefore", Str(auth.validBefore)), ("nonce", Str(auth.nonce))])
  let payload = Obj([("x402Version", Num(2.0)), ("accepted", parseJson(o.accepted).unwrap()), ("payload", Obj([("signature", Str(eth.hexOf(w.account.sign(digest)))), ("authorization", a)]))])
  print(payload.stringify().bytes().base64())
}`)).trim()
  const r = await f.shop.fetch(new Request('http://shop.test/joke', { headers: { 'payment-signature': forged } }))
  assert.equal(r.status, 402)
  assert.equal(b64json(r.headers.get('payment-required')).error, 'invalid_exact_evm_recipient_mismatch')
  const bad = await f.shop.fetch(new Request('http://shop.test/joke', { headers: { 'payment-signature': 'not base64 json' } }))
  assert.equal(bad.status, 400)
  assert.match((await bad.json()).error, /^the payment header is not base64 JSON/)
  assert.equal(await f.balance(ADDR1), '1.00 USDC')
})

test('a payment for one route does not buy another, and the JSON route answers with its own content type and a receipt', async () => {
  const f = flow()
  await f.post('/faucet', { address: ADDR1, amount: '1.00' })
  assert.match(await f.buy(KEY1, true), /Exact change/)
  const joke = f.paidHeaders[0]
  const other = await f.shop.fetch(new Request('http://shop.test/fortune', { headers: { 'payment-signature': joke } }))
  assert.equal(other.status, 402)
  assert.match(b64json(other.headers.get('payment-required')).error, /^the payment is not for what this route asks/)
  const out = await f.buy(KEY1, true, 'http://shop.test/fortune')
  assert.match(out, /"lucky":7/)
  assert.match(out, /paid 0\.01 USDC in 0x/)
  assert.equal(await f.balance(ADDR1), '0.989 USDC')
})

test('a version 1 seller: the offer comes from the JSON body and the payment goes in X-PAYMENT', async () => {
  const f = flow()
  await f.post('/faucet', { address: ADDR1, amount: '0.01' })
  f.v1(true)
  const out = await f.buy(KEY1, true)
  assert.match(out, /offer: 0\.001 USDC to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC on Base Sepolia/)
  assert.match(out, /paid 0\.001 USDC in 0x[0-9a-f]{64} on base-sepolia/)
  assert.equal(b64json(f.paidHeaders[0]).x402Version, 1)
  assert.equal(await f.balance(SHOP), '0.001 USDC')
})

test('a route whose body fails is not settled: the payment is verified, then dropped', async () => {
  const f = flow()
  await f.post('/faucet', { address: ADDR1, amount: '0.01' })
  const broken = handler('broken.tin', { X402_PAY_TO: SHOP, X402_FACILITATOR: 'http://facilitator.test' }, (r) => f.facilitator.fetch(r), `import "std/x402"
server S grants [net.listen, net.fetch, env] {
  get "/joke" (req) => x402.paidResponse(req, x402.usd(0.001), () => respond(500, "the joke machine broke"))
}`)
  const out = await run(example('buy.tin'), {
    env: (n) => ({ TIN_WALLET_KEY: KEY1 })[n],
    args: ['http://broken.test/joke'],
    fetch: ((u: string | URL | Request, init?: RequestInit) => broken.fetch(new Request(u, without(init)))) as typeof fetch,
    approve: async () => true,
  })
  assert.match(out, /not paid: GET http:\/\/broken\.test\/joke answered 500: the joke machine broke\n$/)
  assert.equal(await f.balance(ADDR1), '0.01 USDC')
})

test('examples/x402/flow.test.tin runs the flow in one process under tin test', async () => {
  const { spawnSync } = await import('node:child_process')
  const r = spawnSync(process.execPath, [join(root, 'bin/tin'), 'test', join(root, 'examples/x402/flow.test.tin')], { encoding: 'utf8', env: { ...process.env, TIN_APPROVE: 'x402.sign' } })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /2 passed, 0 failed/)
})

test('one authorization settled 8 times at once moves the money once: the nonce is checked inside the transaction', async () => {
  const ledger = join(mkdtempSync(join(tmpdir(), 'tin-x402-ledger-')), 'ledger.db')
  const facilitator = handler('facilitator.tin', { X402_LEDGER: ledger })
  // the shop's own settle is held back and kept, so the authorization is still unused
  let held = ''
  const toFacilitator = async (r: Request) => {
    if (new URL(r.url).pathname !== '/settle') return facilitator.fetch(r)
    held = await r.text()
    return new Response(JSON.stringify({ success: false, errorReason: 'held_by_the_test', transaction: '', network: '' }), { headers: { 'content-type': 'application/json' } })
  }
  const shop = handler('shop.tin', { X402_PAY_TO: SHOP, X402_FACILITATOR: 'http://facilitator.test', X402_BASE_URL: 'http://shop.test' }, toFacilitator)
  const post = async (path: string, body: string) => (await facilitator.fetch(new Request('http://facilitator.test' + path, { method: 'POST', body }))).json()
  await post('/faucet', JSON.stringify({ address: ADDR1, amount: '1.00' }))
  await run(example('buy.tin'), { env: (n) => ({ TIN_WALLET_KEY: KEY1 })[n], args: ['http://shop.test/joke'], fetch: ((u: string | URL | Request, init?: RequestInit) => shop.fetch(new Request(u, without(init)))) as typeof fetch, approve: async () => true })
  assert.ok(held, 'the shop asked to settle')
  const results = await Promise.all(Array.from({ length: 8 }, () => post('/settle', held)))
  assert.equal(results.filter((r) => r.success).length, 1, JSON.stringify(results))
  for (const r of results.filter((r) => !r.success)) assert.equal(r.errorReason, 'invalid_exact_evm_nonce_already_used')
  assert.equal((await (await facilitator.fetch(new Request('http://facilitator.test/balance/' + ADDR1))).json()).balance, '0.999 USDC')
  assert.equal((await post('/verify', held)).invalidReason, 'invalid_exact_evm_nonce_already_used')
})
