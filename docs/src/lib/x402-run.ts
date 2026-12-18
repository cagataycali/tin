// Runs examples/x402 while the docs are built: the local facilitator and the shop as fetch handlers (src/serve.ts, as
// under tin serve, without a socket; the ledger in a temporary SQLite file), the buyer as tin run runs it, each http()
// handed to the next. No ports, no network, no money. Returns what the payments page shows: the shop's 402, the question
// a person is asked, and what the buyer prints after a yes, after a no and with an empty wallet.
// The keys are the public Hardhat/Anvil test keys.
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { compile } from '../../../src/compiler.ts'
import { bundle } from '../../../src/modules.ts'
import { instantiate } from '../../../src/runtime.ts'
import { createHandler } from '../../../src/serve.ts'
import { nodeFs } from '../../../src/fs-node.ts'

const KEY1 = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
const ADDR1 = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const KEY3 = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6'
const SHOP = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'

export interface X402Run { required: string; question: string; yes: string; no: string; empty: string }

const file = (f: string) => resolve(process.cwd(), '..', 'examples/x402', f)
const built = (f: string) => {
  const j = bundle(file(f), readFileSync(file(f), 'utf8'))
  return compile(j.src, file(f), { segments: j.segments }).wasm
}
/** a GET or HEAD request takes no body */
const plain = (u: string | URL | Request, init?: RequestInit) => new Request(u, init && /^(GET|HEAD)$/i.test(init.method ?? 'GET') ? { ...init, body: undefined } : init)

export async function runX402(): Promise<X402Run> {
  const ledger = join(mkdtempSync(join(tmpdir(), 'tin-docs-x402-')), 'ledger.db')
  const facilitator = createHandler({ wasm: new WebAssembly.Module(built('facilitator.tin') as BufferSource), env: { X402_LEDGER: ledger }, fs: nodeFs, log: () => {} })
  const shop = createHandler({
    wasm: new WebAssembly.Module(built('shop.tin') as BufferSource),
    env: { X402_PAY_TO: SHOP, X402_FACILITATOR: 'http://127.0.0.1:8403', X402_BASE_URL: 'http://127.0.0.1:8402' },
    runtime: { fetch: ((u: string | URL | Request, init?: RequestInit) => facilitator.fetch(plain(u, init))) as typeof fetch },
    log: () => {},
  })
  await facilitator.fetch(new Request('http://127.0.0.1:8403/faucet', { method: 'POST', body: JSON.stringify({ address: ADDR1, amount: '1.00' }) }))
  const r = await shop.fetch(new Request('http://127.0.0.1:8402/joke'))
  const required = `GET /joke\n→ ${r.status}\npayment-required: (base64 of)\n` + JSON.stringify(JSON.parse(Buffer.from(r.headers.get('payment-required') ?? '', 'base64').toString('utf8')), null, 2)
  const buyer = built('buy.tin')
  let question = ''
  const buy = async (key: string, yes: boolean) => {
    let out = ''
    const instance = await instantiate(buyer, {
      write: (t) => (out += t),
      compile,
      env: (n) => ({ TIN_WALLET_KEY: key })[n],
      fetch: ((u: string | URL | Request, init?: RequestInit) => shop.fetch(plain(u, init))) as typeof fetch,
      // what tin run asks in a terminal (src/cli.ts)
      approve: async (tool, input) => ((question = `allow ${tool}(${JSON.stringify(input)})? [y/N] ${yes ? 'y' : 'n'}`), yes),
    })
    await instance.run()
    return out.trimEnd()
  }
  const yes = await buy(KEY1, true)
  const asked = question
  const no = await buy(KEY1, false)
  const empty = await buy(KEY3, true)
  return { required, question: asked, yes, no, empty }
}
