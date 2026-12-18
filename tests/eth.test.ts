// std/secp256k1 and std/eth: Keccak-256, keys and addresses, RFC 6979 signatures, recovery and EIP-712, against
// published vectors (Keccak, EIP-55, EIP-712's own example, the Hardhat/Anvil test keys, RFC 6979 nonces for secp256k1
// from python-ecdsa's tests) and against independent code: node:crypto (OpenSSL) for public keys and ECDSA, and the
// TypeScript Keccak of src/eip8004.ts. The same output from a native executable, and the time a signature takes.
// Every key here is a public test key or made up for the test: none holds anything.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createECDH, createHash, createPublicKey, sign as nodeSign, verify as nodeVerify } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { instantiate } from '../src/runtime.ts'
import { keccak256 } from '../src/eip8004.ts'
import { nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-eth-'))
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const big = (h: string) => BigInt('0x' + h)
const h32 = (n: bigint) => n.toString(16).padStart(64, '0')

/** a program importing std modules: joined as the CLI does, then run in process */
async function run(src: string): Promise<string> {
  const j = bundle(join(dir, 'main.tin'), src)
  let out = ''
  const instance = await instantiate(compile(j.src, join(dir, 'main.tin'), { segments: j.segments }).wasm, { write: (t) => (out += t), compile })
  await instance.run()
  return out
}

/** deterministic test bytes (xorshift), so a failure can be run again */
function bytes(seed: number, n: number): Buffer {
  let x = seed * 2654435761 + 1
  const out = Buffer.alloc(n)
  for (let i = 0; i < n; i++) {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    out[i] = x & 255
  }
  return out
}

const HARDHAT: [string, string][] = [
  ['ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'],
  ['59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'],
  ['5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'],
]
const EIP55 = ['0x52908400098527886E0F7030069857D2E4169EE7', '0x8617E340B3D01FA5F11F306F4090FD50E238070D', '0xde709f2102306220921060314715629080e2fb77', '0x27b1fdb04752bbc536007a920d24acb045561c26', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB', '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb']
// RFC 6979 3.2 with HMAC-SHA256 on secp256k1: (secret, message hashed with SHA-256, the nonce k), python-ecdsa's tests
const RFC6979: [string, string, string][] = [
  ['1', 'Satoshi Nakamoto', '8F8A276C19F4149656B280621E358CCE24F5F52542772691EE69063B74F15D15'],
  ['1', 'All those moments will be lost in time, like tears in rain. Time to die...', '38AA22D72376B4DBC472E06C3BA403EE0A394DA63FC58D88686C611ABA98D6B3'],
  ['FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364140', 'Satoshi Nakamoto', '33A19B60E25FB6F4435AF53A3D42D493644827367E6453928554F43E49AA6F90'],
  ['F8B8AF8CE3C7CCA5E300D33939540C10D45CE001B8F252BFBC57BA0342904181', 'Alan Turing', '525A82B70E67874398067543FD84C83D30C175FDC45FDEEE082FE13B1D7CFDF1'],
  ['9d0219792467d7d37b4d43298a7d0c05', 'sample', '8fa1f95d514760e498f28957b824ee6ec39ed64826ff4fecc2b5739ec45b91cd'],
  ['cca9fbcc1b41e5a95d369eaa6ddcff73b61a4efaa279cfc6567e8daa39cbaf50', 'sample', '2df40ca70e639d89528a6b670d9d48d9165fdc0febc0974056bdce192b8e16a3'],
]
// EIP-712's example (assets/eip-712/Example.js): Mail from Cow to Bob, signed by keccak256("cow")
const MAIL_SIG = { r: '4355c47d63924e8a72e509b65029052eb6c299d53a04e167c5775fd466751c9d', s: '07299936d304c153f6443dfa05f40ff007d72911b6f72307f996231605b91562', v: 28 }

const VECTORS = `import "std/eth"
import "std/secp256k1"

fn person(name: string, wallet: string): Bytes => eth.hashStruct(eth.typeHash("Person(string name,address wallet)"), [eth.textWord(name), eth.addressWord(wallet).unwrap()])
fn padded(h: string): Bytes => hexBytes("0".repeat(64 - h.len) + h).unwrap()

fn main() {
  print(eth.keccak256("".bytes()).hex())
  print(eth.keccak256("abc".bytes()).hex())
  print(eth.keccak256("The quick brown fox jumps over the lazy dog".bytes()).hex())
${HARDHAT.map(([k]) => `  print(eth.accountFromHex("0x${k}").unwrap().address)`).join('\n')}
${EIP55.map((a) => `  print(eth.address("${a.toLowerCase()}").unwrap())`).join('\n')}
  print(eth.address("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD"))
${RFC6979.map(([d, m, k]) => `  print(secp256k1.sign(padded("${d}"), sha256("${m}".bytes())).unwrap().r == secp256k1.publicKey(padded("${k}")).unwrap().slice(0, 32))`).join('\n')}
  let domain = eth.domainSeparator("Ether Mail", "1", i64(1), "0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC").unwrap()
  let mail = eth.hashStruct(eth.typeHash("Mail(Person from,Person to,string contents)Person(string name,address wallet)"), [person("Cow", "0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826"), person("Bob", "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB"), eth.textWord("Hello, Bob!")])
  print(domain.hex())
  print(mail.hex())
  let digest = eth.typedDigest(domain, mail)
  print(digest.hex())
  let cow = eth.account(eth.keccak256("cow".bytes())).unwrap()
  print(cow.address)
  let sig = cow.sign(digest)
  print(sig.hex())
  print(eth.recoverAddress(digest, sig))
  print(eth.recoverAddress(digest, hexBytes("${MAIL_SIG.r}${h32(N - big(MAIL_SIG.s))}1b").unwrap()))
  print(eth.recoverAddress(eth.keccak256("another digest".bytes()), sig).unwrap() != cow.address)
  print(eth.typeHash(eth.transferWithAuthorizationType()).hex())
  print(eth.domainSeparator("USDC", "2", i64(84532), "0x036CbD53842c5426634e7929541eC2318f3dCF7e").unwrap().hex())
  print(eth.uint("10000").unwrap().hex())
  print(eth.uint("115792089237316195423570985008687907853269984665640564039457584007913129639935").unwrap().hex())
  print(eth.uint("115792089237316195423570985008687907853269984665640564039457584007913129639936"))
  print(eth.uint("-1"))
  print(eth.accountFromHex("0x00"))
  print(secp256k1.publicKey(padded("FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141")))
  print(cow)
}
`

const EXPECTED = [
  'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
  '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45',
  '4d741b6f1eb29cb2a9b9911c82f56fa8d73b04959d3d9d222895df6c0b28aa15',
  ...HARDHAT.map(([, a]) => a),
  ...EIP55,
  `Err("'0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD' has a wrong EIP-55 checksum (a mistyped letter?): it would be 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed")`,
  ...RFC6979.map(() => 'true'),
  'f2cee375fa42b42143804025fc449deafd50cc031ca257e0b194a650a912090f',
  'c52c0ee5d84264471806290a3f2c4cecfc5490626bf912d01f240d7a274b371e',
  'be609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2',
  '0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826',
  MAIL_SIG.r + MAIL_SIG.s + '1c',
  'Ok("0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826")',
  'Err("s is above n/2 (a high-s signature: its low-s twin is the canonical one)")',
  'true',
  '7c7c6cdb67a18743f49ec6fa9b35f50d52ed05cbed4cc592e13b44501c1a2267',
  // read from the token on Base Sepolia (DOMAIN_SEPARATOR() by eth_call) on 2026-12-11: examples/x402/testnet.tin
  '71f17a3b2ff373b803d70a5a07c046c1a2bc8e89c09ef722fcb047abe94c9818',
  '0000000000000000000000000000000000000000000000000000000000002710',
  'f'.repeat(64),
  `Err("'115792089237316195423570985008687907853269984665640564039457584007913129639936' is 2^256 or more: not a uint256")`,
  `Err("'-1' is not a uint256 in decimal")`,
  'Err("a secret key is 32 bytes of hex (0x and 64 digits), not 1 bytes")',
  'Err("a secp256k1 secret key is a number from 1 to n - 1")',
  'Account(0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826)',
]

test('Keccak-256, addresses, EIP-55, RFC 6979 nonces, recovery and EIP-712 match the published vectors', async () => {
  assert.deepEqual((await run(VECTORS)).trimEnd().split('\n'), EXPECTED)
})

test('Keccak-256 matches the TypeScript one of src/eip8004.ts on every length around the 136-byte block', async () => {
  const inputs = [...Array(300).keys()].filter((n) => n < 20 || (n > 128 && n < 146) || n > 268 && n < 280).map((n) => bytes(n + 1, n))
  const src = `import "std/eth"\nfn main() {\n${inputs.map((b) => `  print(eth.keccak256(hexBytes("${b.toString('hex')}").unwrap()).hex())`).join('\n')}\n}\n`
  assert.deepEqual((await run(src)).trimEnd().split('\n'), inputs.map((b) => hex(keccak256(b))))
})

test('public keys match node:crypto, and node:crypto accepts the signatures (low s, as Ethereum wants)', async () => {
  const secrets = [...Array(12).keys()].map((i) => bytes(1000 + i, 32))
  const msgs = secrets.map((_, i) => bytes(2000 + i, 40 + i))
  const src = `import "std/secp256k1"\nfn main() {\n${secrets.map((k, i) => `  print(secp256k1.publicKey(hexBytes("${k.toString('hex')}").unwrap()).unwrap().hex())\n  print(secp256k1.sign(hexBytes("${k.toString('hex')}").unwrap(), sha256(hexBytes("${msgs[i].toString('hex')}").unwrap())).unwrap().bytes().hex())`).join('\n')}\n}\n`
  const out = (await run(src)).trimEnd().split('\n')
  secrets.forEach((k, i) => {
    const ecdh = createECDH('secp256k1')
    ecdh.setPrivateKey(k)
    const pub = ecdh.getPublicKey()
    assert.equal(out[2 * i], hex(pub.subarray(1)), `public key ${i}`)
    const sig = Buffer.from(out[2 * i + 1], 'hex')
    assert.ok(big(sig.subarray(32, 64).toString('hex')) <= N / 2n, `low s ${i}`)
    const key = createPublicKey({ key: { kty: 'EC', crv: 'secp256k1', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' })
    assert.ok(nodeVerify('sha256', msgs[i], { key, dsaEncoding: 'ieee-p1363' }, sig.subarray(0, 64)), `node:crypto verifies signature ${i}`)
    assert.ok(!nodeVerify('sha256', Buffer.concat([msgs[i], Buffer.from([0])]), { key, dsaEncoding: 'ieee-p1363' }, sig.subarray(0, 64)))
  })
})

test('recover finds the signer of signatures node:crypto made (random nonces, either parity)', async () => {
  const cases = [...Array(10).keys()].map((i) => {
    const secret = bytes(3000 + i, 32)
    const ecdh = createECDH('secp256k1')
    ecdh.setPrivateKey(secret)
    const pub = ecdh.getPublicKey()
    const msg = bytes(4000 + i, 33)
    const priv = { key: { kty: 'EC', crv: 'secp256k1', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url'), d: secret.toString('base64url') }, format: 'jwk' as const, dsaEncoding: 'ieee-p1363' as const }
    const raw = nodeSign('sha256', msg, priv)
    let s = big(raw.subarray(32).toString('hex'))
    if (s > N / 2n) s = N - s
    return { digest: createHash('sha256').update(msg).digest('hex'), r: raw.subarray(0, 32).toString('hex'), s: h32(s), pub: hex(pub.subarray(1)) }
  })
  const src = `import "std/secp256k1"\nfn main() {\n${cases.map((c) => `  for v in [0, 1] { print(secp256k1.recover(hexBytes("${c.digest}").unwrap(), secp256k1.Signature { r: hexBytes("${c.r}").unwrap(), s: hexBytes("${c.s}").unwrap(), v: v }).or("".bytes()).hex()) }`).join('\n')}\n}\n`
  const out = (await run(src)).trimEnd().split('\n')
  cases.forEach((c, i) => assert.ok([out[2 * i], out[2 * i + 1]].includes(c.pub), `signature ${i}: one of the two recovery ids gives the signer`))
})

const TIMING = `import "std/eth"
fn main() {
  let a = eth.accountFromHex("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80").unwrap()
  var sig = a.sign(eth.keccak256("warm up".bytes()))
  let t0 = now()
  for i in 0..10 { sig = a.sign(eth.keccak256("message {i}".bytes())) }
  let t1 = now()
  var who = ""
  for i in 0..10 { who = eth.recoverAddress(eth.keccak256("message 9".bytes()), sig).unwrap() }
  let t2 = now()
  print(who)
  eprint("sign {((t1 - t0) / 10.0 / 1ms).fixed(1)} ms, recover {((t2 - t1) / 10.0 / 1ms).fixed(1)} ms")
}
`

test('the multiples of G written into std/secp256k1.tin are j 2^(64 q) G, each computed again here with exact integers', () => {
  const src = readFileSync(join(root, 'std/secp256k1.tin'), 'utf8')
  const body = /fn gTable\(\): int\[\] => \[([^\]]*)\]/.exec(src)![1]
  const limbs = body.split(',').map((t) => t.trim()).filter(Boolean).map((t) => BigInt(t))
  assert.equal(limbs.length, 4 * 15 * 20)
  const P = 2n ** 256n - 2n ** 32n - 977n
  const mod = (a: bigint) => ((a % P) + P) % P
  const inv = (a: bigint) => { let [r, s, t, u] = [mod(a), P, 1n, 0n]; while (r !== 1n) { const q = s / r; [r, s] = [s - q * r, r]; [t, u] = [u - q * t, t] } return mod(t) }
  type Pt = [bigint, bigint] | null
  const add = (a: Pt, b: Pt): Pt => {
    if (!a) return b
    if (!b) return a
    if (a[0] === b[0] && mod(a[1] + b[1]) === 0n) return null
    const l = a[0] === b[0] ? mod(3n * a[0] * a[0] * inv(2n * a[1])) : mod((b[1] - a[1]) * inv(b[0] - a[0]))
    const x = mod(l * l - a[0] - b[0])
    return [x, mod(l * (a[0] - x) - a[1])]
  }
  const times = (k: bigint, p: Pt): Pt => { let r: Pt = null; for (; k > 0n; k >>= 1n, p = add(p, p)) if (k & 1n) r = add(r, p); return r }
  const G: Pt = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n]
  const join26 = (at: number) => limbs.slice(at, at + 10).reduce((v, l, i) => v + (l << BigInt(26 * i)), 0n)
  for (let q = 0; q < 4; q++) {
    const base = times(2n ** BigInt(64 * q), G)
    let p: Pt = null
    for (let j = 1; j <= 15; j++) {
      p = add(p, base)
      const at = (q * 15 + j - 1) * 20
      assert.deepEqual([join26(at), join26(at + 10)], p, `${j} 2^${64 * q} G`)
      for (const l of limbs.slice(at, at + 20)) assert.ok(l < 2n ** 26n)
    }
  }
})

test('a signature and a recovery take well under a second (tin run)', async (t) => {
  const j = bundle(join(dir, 'timing.tin'), TIMING)
  let out = ''
  let err = ''
  const instance = await instantiate(compile(j.src, join(dir, 'timing.tin'), { segments: j.segments }).wasm, { write: (s) => (out += s), writeErr: (s) => (err += s), compile })
  await instance.run()
  assert.equal(out, '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266\n')
  t.diagnostic(`tin run: ${err.trim()}`)
  const [sign, rec] = [...err.matchAll(/([\d.]+) ms/g)].map((m) => Number(m[1]))
  assert.ok(sign < 1000 && rec < 1000, err)
})

test('a native executable prints the same vectors, and signs in well under a second', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, (t) => {
  for (const [name, src] of [['vectors', VECTORS], ['timing', TIMING]] as const) {
    const f = join(dir, `${name}.tin`)
    writeFileSync(f, src)
    const exe = join(dir, `${name}-native`)
    const b = spawnSync(process.execPath, [tin, 'build', f, '--native', '-o', exe], { encoding: 'utf8' })
    assert.equal(b.status, 0, b.stderr)
    const r = spawnSync(exe, [], { encoding: 'utf8' })
    if (name === 'vectors') assert.deepEqual(r.stdout.trimEnd().split('\n'), EXPECTED)
    else {
      assert.equal(r.stdout, '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266\n')
      t.diagnostic(`native: ${r.stderr.trim()}`)
      const [sign, rec] = [...r.stderr.matchAll(/([\d.]+) ms/g)].map((m) => Number(m[1]))
      assert.ok(sign < 1000 && rec < 1000, r.stderr)
    }
  }
})
