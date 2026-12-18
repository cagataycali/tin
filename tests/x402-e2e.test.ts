// x402 end to end, as separate processes on 127.0.0.1: the local facilitator and the shop of examples/x402 served, the
// buyer run, under Node (tin serve, tin run) and as native executables built by tin (TypeScript compiler, wasm2c) and by
// the native tinc. Each run: a purchase with a receipt, a refusal to approve (nothing paid), an empty wallet, the same
// payment sent twice (the second refused for its nonce), an expired authorization, and a payment signed to someone
// else. Offline: everything is on this machine. The keys are the public Hardhat/Anvil test keys.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const ex = (f: string) => join(root, 'examples/x402', f)
const dir = mkdtempSync(join(tmpdir(), 'tin-x402-e2e-'))

const KEY1 = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
const ADDR1 = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const SHOP = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'
const KEY3 = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6'
const OTHER = '0x90F79bf6EB2c4f870365E785982E1f101E93b906'

/** Prints the PAYMENT-SIGNATURE for the URL's offer (x402.sign), or one signed to OTHER (forged) */
const SIGNER = `import "std/eth"
import "std/x402"
fn main() {
  let w = x402.wallet(env("TIN_WALLET_KEY")).unwrap()
  let offer = w.quote(args()[0], x402.usd(0.01)).unwrap()
  if args().len > 1 {
    let now = i64(unixMillis()) / i64(1000)
    let auth = eth.Authorization { from: w.address, to: "${OTHER}", value: offer.amount, validAfter: "0", validBefore: "{now + i64(60)}", nonce: eth.hexOf(randomBytes(32)) }
    let digest = eth.typedDigest(eth.domainSeparator("USDC", "2", i64(84532), offer.asset).unwrap(), eth.authorizationHash(auth).unwrap())
    let a = Obj([("from", Str(auth.from)), ("to", Str(auth.to)), ("value", Str(auth.value)), ("validAfter", Str(auth.validAfter)), ("validBefore", Str(auth.validBefore)), ("nonce", Str(auth.nonce))])
    print(Obj([("x402Version", Num(2.0)), ("accepted", parseJson(offer.accepted).unwrap()), ("payload", Obj([("signature", Str(eth.hexOf(w.account.sign(digest)))), ("authorization", a)]))]).stringify().bytes().base64())
    return
  }
  match approve x402.sign(w, offer) {
    Ok(Ok(h)) => print(h)
    _ => print("not signed")
  }
}
`
// the facilitator keeps its ledger in SQLite: --native links the amalgamation (sh scripts/install-native.sh sqlite)
const sqliteLib = process.env.TIN_SQLITE ?? join(homedir(), '.tin', 'sqlite-3.54.1', `${process.platform === 'darwin' ? 'macos' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`)
const nativeSkip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !existsSync(join(sqliteLib, 'lib', 'libsqlite3.a')) ? 'SQLite is not installed (sh scripts/install-native.sh sqlite)' : false
const signerFile = join(dir, 'signer.tin')
writeFileSync(signerFile, SIGNER)

function freePort(): Promise<number> {
  return new Promise((ok) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port
      s.close(() => ok(p))
    })
  })
}

/** Start a server process and wait until it says where it listens. */
function serve(cmd: string, args: string[], env: Record<string, string>, ready: RegExp): Promise<ChildProcess> {
  return new Promise((ok, fail) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let seen = ''
    const look = (d: Buffer) => {
      seen += d.toString()
      if (ready.test(seen)) ok(p)
    }
    p.stdout!.on('data', look)
    p.stderr!.on('data', look)
    p.on('exit', (code) => fail(new Error(`${cmd} ${args.join(' ')} exited ${code}: ${seen}`)))
    setTimeout(() => fail(new Error(`no ready line from ${cmd} ${args.join(' ')}: ${seen}`)), 60_000)
  })
}

interface Kind {
  /** start the facilitator and the shop on these ports */
  start(fac: number, shop: number, env: Record<string, string>): Promise<ChildProcess[]>
  /** run the buyer (or the signer) with these arguments and environment, stdin not a terminal */
  buyer(args: string[], env: Record<string, string>): { out: string; err: string }
  signer(args: string[], env: Record<string, string>): string
}

async function scenarios(kind: Kind) {
  const [fp, sp] = [await freePort(), await freePort()]
  const ledger = join(mkdtempSync(join(dir, 'ledger-')), 'ledger.db')
  const procs = await kind.start(fp, sp, { X402_LEDGER: ledger, X402_PAY_TO: SHOP, X402_FACILITATOR: `http://127.0.0.1:${fp}`, X402_BASE_URL: `http://127.0.0.1:${sp}` })
  const fac = `http://127.0.0.1:${fp}`
  const url = `http://127.0.0.1:${sp}/joke`
  const post = async (path: string, body: unknown) => (await fetch(fac + path, { method: 'POST', body: JSON.stringify(body) })).json()
  const balance = async (a: string) => (await (await fetch(`${fac}/balance/${a}`)).json()).balance
  try {
    assert.deepEqual(await post('/faucet', { address: ADDR1, amount: '0.01' }), { address: ADDR1, balance: '0.01 USDC' })
    // a purchase
    const paid = kind.buyer([url], { TIN_WALLET_KEY: KEY1, TIN_APPROVE: 'x402.pay' })
    assert.match(paid.out, new RegExp(`^wallet ${ADDR1} on Base Sepolia\noffer: 0\\.001 USDC to ${SHOP} on Base Sepolia \\(eip155:84532, test money\\) for GET ${url}\nWhy do robots pay in USDC\\? Exact change\\.\npaid 0\\.001 USDC in 0x[0-9a-f]{64} on eip155:84532\n$`), paid.out + paid.err)
    assert.equal(await balance(ADDR1), '0.009 USDC')
    assert.equal(await balance(SHOP), '0.001 USDC')
    // nobody to say yes: nothing is paid
    const no = kind.buyer([url], { TIN_WALLET_KEY: KEY1 })
    assert.match(no.out, /not approved: nothing was paid\n$/)
    assert.match(no.err, /denied x402\.pay: nobody to ask \(stdin is not a terminal\); to approve it without asking, set TIN_APPROVE=x402\.pay/)
    assert.equal(await balance(ADDR1), '0.009 USDC')
    // an empty wallet
    assert.match(kind.buyer([url], { TIN_WALLET_KEY: KEY3, TIN_APPROVE: 'x402.pay' }).out, /not paid: the payment was refused: invalid_exact_evm_insufficient_balance\n$/)
    // the same payment twice
    const header = kind.signer([url], { TIN_WALLET_KEY: KEY1, TIN_APPROVE: 'x402.sign' })
    const first = await fetch(url, { headers: { 'payment-signature': header } })
    assert.equal(first.status, 200)
    assert.equal(JSON.parse(Buffer.from(first.headers.get('payment-response')!, 'base64').toString()).success, true)
    const second = await fetch(url, { headers: { 'payment-signature': header } })
    assert.equal(second.status, 402)
    assert.equal(JSON.parse(Buffer.from(second.headers.get('payment-required')!, 'base64').toString()).error, 'invalid_exact_evm_nonce_already_used')
    assert.equal(await balance(ADDR1), '0.008 USDC')
    // an expired authorization: the facilitator's clock an hour ahead
    await post('/clock', { skew: 3600 })
    assert.match(kind.buyer([url], { TIN_WALLET_KEY: KEY1, TIN_APPROVE: 'x402.pay' }).out, /not paid: the payment was refused: invalid_exact_evm_payload_authorization_valid_before\n$/)
    await post('/clock', { skew: 0 })
    // signed to someone else, claiming this shop's requirement
    const forged = await fetch(url, { headers: { 'payment-signature': kind.signer([url, 'forge'], { TIN_WALLET_KEY: KEY1 }) } })
    assert.equal(forged.status, 402)
    assert.equal(JSON.parse(Buffer.from(forged.headers.get('payment-required')!, 'base64').toString()).error, 'invalid_exact_evm_recipient_mismatch')
    assert.equal(await balance(ADDR1), '0.008 USDC')
  } finally {
    for (const p of procs) p.kill()
  }
}

const node = (file: string, args: string[], env: Record<string, string>) => {
  const r = spawnSync(process.execPath, [tin, 'run', file, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  return { out: r.stdout, err: r.stderr }
}

test('x402 end to end under Node: tin serve for the facilitator and the shop, tin run for the buyer', async () => {
  await scenarios({
    start: async (fp, sp, env) => [
      await serve(process.execPath, [tin, 'serve', ex('facilitator.tin'), '--port', String(fp)], env, /on http:\/\/127\.0\.0\.1:\d+/),
      await serve(process.execPath, [tin, 'serve', ex('shop.tin'), '--port', String(sp)], env, /on http:\/\/127\.0\.0\.1:\d+/),
    ],
    buyer: (args, env) => node(ex('buy.tin'), args, env),
    signer: (args, env) => node(signerFile, args, env).out.trim(),
  })
})

/** Build the four programs with a compiler, then run the scenarios on the executables. */
async function native(build: (src: string, exe: string) => void, tag: string) {
  const exe = (n: string) => join(dir, `${n}-${tag}`)
  for (const [src, n] of [[ex('facilitator.tin'), 'facilitator'], [ex('shop.tin'), 'shop'], [ex('buy.tin'), 'buy'], [signerFile, 'signer']]) build(src, exe(n))
  const runExe = (n: string, args: string[], env: Record<string, string>) => {
    const r = spawnSync(exe(n), args, { encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    return { out: r.stdout, err: r.stderr }
  }
  await scenarios({
    start: async (fp, sp, env) => [
      await serve(exe('facilitator'), ['--port', String(fp)], env, /listening on http:\/\/\S+:\d+/),
      await serve(exe('shop'), ['--port', String(sp)], env, /listening on http:\/\/\S+:\d+/),
    ],
    buyer: (args, env) => runExe('buy', args, env),
    signer: (args, env) => runExe('signer', args, env).out.trim(),
  })
}

test('x402 end to end as native executables built by tin (wasm2c and cc)', { skip: nativeSkip, timeout: 600_000 }, async () => {
  await native((src, exe) => {
    const r = spawnSync(process.execPath, [tin, 'build', src, '--native', '-o', exe], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }, 'tin')
})

test('x402 end to end as native executables built by the native tinc', { skip: nativeSkip, timeout: 900_000 }, async () => {
  const tinc = nativeTinc()
  await native((src, exe) => {
    const r = spawnSync(tinc.exe, ['build', src, '--native', '-o', exe], { encoding: 'utf8', env: { ...tinc.env, TIN_SQLITE: sqliteLib }, cwd: root })
    assert.equal(r.status, 0, r.stdout + r.stderr)
  }, 'tinc')
})
