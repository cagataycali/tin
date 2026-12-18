// Native mesh identities (src/native/mesh_identity.c over Mbed TLS) held to src/mesh-identity.ts, built alone under
// AddressSanitizer and UndefinedBehaviorSanitizer: the same canonical bytes, each verifies what the other signs, and
// what the TypeScript host refuses is refused. Skipped without openssl (certificates), Mbed TLS or the sanitizers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createPrivateKey, createSign, X509Certificate } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonical, loadIdentity, parseKeepNumbers } from '../src/mesh-identity.ts'
import { issue, makeCa } from '../src/mesh-pki.ts'
import { findMbedtls } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'tin-mesh-identity-'))
const exe = join(dir, 'driver')
const tls = findMbedtls()
const hasSsl = spawnSync('openssl', ['version']).status === 0
const build = () => spawnSync(process.env.CC ?? 'cc', ['-g', '-O1', '-fsanitize=address,undefined', '-fno-sanitize-recover=all', `-I${join(root, 'src/native')}`, `-I${join(tls!, 'include')}`,
  ...['mesh_json.c', 'mesh_gate.c', 'mesh_identity.c'].map((f) => join(root, 'src/native', f)), join(root, 'tests/fixtures/mesh-identity-driver.c'),
  ...['x509', 'crypto'].map((l) => join(tls!, 'lib', `libmbed${l}.a`)), '-o', exe, '-lm', '-lpthread'], { encoding: 'utf8' })
let skip: string | false = !hasSsl ? 'openssl is not installed' : !tls ? 'Mbed TLS is not installed (sh scripts/install-native.sh tls)' : false
if (!skip) {
  const r = build()
  if (r.status !== 0 && /fsanitize|sanitizer runtime/.test(r.stderr)) skip = 'no C compiler with -fsanitize=address,undefined'
  else assert.equal(r.status, 0, r.stderr)
}

function drive(commands: string[]): [ok: boolean, text: string, more?: string][] {
  const r = spawnSync(exe, [], { input: commands.join('\n') + '\n', encoding: 'utf8', maxBuffer: 1 << 28 })
  assert.equal(r.status, 0, r.stderr.slice(0, 4000))
  const lines = r.stdout.split('\n').slice(0, -1)
  assert.equal(lines.length, commands.length, r.stderr)
  return lines.map((l) => { const [ok, text, more] = l.split('\t'); return [ok === 'ok', text, more] })
}

// one CA with two identities, another CA with a stranger of the same name
const pki = (() => {
  if (skip) return undefined
  const at = (n: string) => join(dir, n)
  makeCa(at('ca'))
  makeCa(at('other-ca'), 'other-ca')
  issue(at('ca'), 'alice', at('alice'))
  issue(at('ca'), 'robot', at('robot'), ['arm-*', 'so10?', 'g1'])
  issue(at('other-ca'), 'alice', at('stranger'))
  return { at }
})()

let seed = 7
const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n }
const pick = <T>(a: T[]) => a[rnd(a.length)]
const text = () => Array.from({ length: rnd(8) }, () => pick(['a', 'Z', 'é', '☃', '😀', '\uffff', '\ue000', '"', '\\', '/', '\n', '\u0000', '\u007f', '\u0080', ' ', '1', '10', '2'])).join('')
/** JSON text with numbers written every way */
const json = (depth: number): string => {
  switch (rnd(depth > 3 ? 5 : 7)) {
    case 0: return pick(['null', 'true', 'false'])
    case 1: return pick(['0', '-0', '1', '-17', '123456789012345678901234567890', '1.0', '-0.0', '1.5', '1e5', '1E-7', '2.5e+300', '0.1', '100.000', '1234567890.123', '5e-324', '1e16', '1e15', '0.00001', '0.0001'])
    case 2: return `${rnd(2) ? '-' : ''}${rnd(1_000_000)}.${rnd(1_000_000_000)}${rnd(3) ? '' : 'e' + (rnd(60) - 30)}`
    case 3: case 4: return JSON.stringify(text())
    case 5: return '[' + Array.from({ length: rnd(4) }, () => json(depth + 1)).join(', ') + ']'
    default: return object(depth + 1)
  }
}
const object = (depth: number): string => '{' + Array.from({ length: 1 + rnd(5) }, () => `${JSON.stringify(pick([text(), 'sig', 'a', 'b', '10', '9', 'turn_id']))}: ${json(depth)}`).join(',') + '}'
const loneFree = (s: string) => s.toWellFormed() === s

test('the canonical bytes a signature covers are the same', { skip }, () => {
  const texts = Array.from({ length: 4000 }, () => object(0))
  const out = drive(texts.map((t) => `C\t${t}`))
  out.forEach(([ok, bytes], i) => {
    assert.ok(ok, `${texts[i]} ${bytes}`)
    assert.equal(bytes, canonical(parseKeepNumbers(texts[i]) as Record<string, unknown>), texts[i])
  })
  for (const t of ['{"a":1e400}', '{"a":"\\ud800"}', '{"__proto__":{"sig":1}}', '[1]', '{"a":1,}']) assert.equal(drive([`C\t${t}`])[0][0], false, t)
})

test('each side verifies what the other signs', { skip }, () => {
  const alice = loadIdentity(pki!.at('alice')), robot = loadIdentity(pki!.at('robot'))
  assert.deepEqual(drive([`L\t${pki!.at('alice')}`]), [[true, 'alice', undefined]])
  const envs = Array.from({ length: 60 }, (_, i) => ({ v: 1, sender_id: `tin-robot.${i}`, text: text(), n: rnd(1000) / 7, t: Date.now() / 1000, list: [1, 1.5, -2.5e-9, 1e21] }))
  // signed in TypeScript (and sent as JSON.stringify writes it), verified here
  const sealed = envs.map((e) => JSON.stringify(robot.seal(e)))
  const out = drive([`L\t${pki!.at('alice')}`, ...sealed.map((s) => `V\t${s}`)])
  out.slice(1).forEach((r) => assert.deepEqual(r, [true, 'robot', 'arm-*,so10?,g1']))
  // signed here, verified in TypeScript
  const made = drive([`L\t${pki!.at('robot')}`, ...envs.map((e) => `S\t${JSON.stringify(e)}`)])
  made.slice(1).forEach(([ok, s], i) => {
    assert.ok(ok)
    const parsed = JSON.parse(s)
    assert.deepEqual(Object.keys(parsed), [...Object.keys(envs[i]), 'sig'])
    assert.deepEqual(alice.verify(parsed, s).serves, ['arm-*', 'so10?', 'g1'])
  })
  // which device ids the signer may answer for (fnmatch)
  const ids = ['arm-1', 'arm-', 'arm', 'so100', 'so101', 'so10', 'so1000', 'g1', 'g10', 'G1', 'xarm-1']
  const serves = drive([`L\t${pki!.at('alice')}`, ...ids.map((d) => `M\t${sealed[0]}\t${d}`)]).slice(1).map((r) => r[1])
  assert.deepEqual(serves, ['1', '1', '0', '1', '1', '0', '0', '1', '0', '0', '0'])
})

test('refused: unsigned, tampered, another CA, a broken certificate or signature, a certificate out of its dates, a bad name', { skip }, () => {
  const robot = loadIdentity(pki!.at('robot')), stranger = loadIdentity(pki!.at('stranger'))
  const env = { v: 1, sender_id: 'tin-robot.1', command: 'go', t: 1700000000.5 }
  const good = robot.seal(env) as any
  // certificates of this CA that are not valid now, and one whose name is not a mesh name
  const signed = (name: string, cn: string, from?: string, to?: string) => {
    const at = pki!.at(name)
    cpSync(pki!.at('alice'), at, { recursive: true })
    const ssl = (args: string[]) => { const r = spawnSync('openssl', args, { cwd: at, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr) }
    writeFileSync(join(at, 'req.cnf'), `[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=${cn}\n`)
    ssl(['req', '-new', '-key', 'key.pem', '-config', 'req.cnf', '-out', 'req.csr'])
    const ca = pki!.at('ca')
    if (from) {
      writeFileSync(join(at, 'index.txt'), '')
      writeFileSync(join(at, 'serial'), '10\n')
      writeFileSync(join(at, 'ca.cnf'), '[ca]\ndefault_ca=d\n[d]\ndatabase=index.txt\nserial=serial\nnew_certs_dir=.\ndefault_md=sha256\npolicy=p\n[p]\ncommonName=supplied\n')
      ssl(['ca', '-batch', '-notext', '-config', 'ca.cnf', '-cert', join(ca, 'ca.pem'), '-keyfile', join(ca, 'ca.key'), '-in', 'req.csr', '-out', 'cert.pem', '-startdate', from, '-enddate', to!])
    } else ssl(['x509', '-req', '-in', 'req.csr', '-CA', join(ca, 'ca.pem'), '-CAkey', join(ca, 'ca.key'), '-set_serial', '7', '-days', '5', '-sha256', '-out', 'cert.pem'])
    return at
  }
  const old = signed('old', 'old', '200101000000Z', '200102000000Z')
  const early = signed('early', 'early', '450101000000Z', '450102000000Z')
  const odd = signed('odd', 'not.a.name')
  const sealedBy = (d: string) => {
    // the TypeScript loader refuses a bad name, so sign with node's own crypto as it would
    const s = createSign('sha256'); s.update(canonical(env))
    return { ...env, sig: { cert: new X509Certificate(readFileSync(join(d, 'cert.pem'))).raw.toString('base64'), sig: s.sign(createPrivateKey(readFileSync(join(d, 'key.pem')))).toString('base64') } }
  }
  const flip = (b64: string, at: number) => { const b = Buffer.from(b64, 'base64'); b[at < 0 ? b.length + at : at] ^= 1; return b.toString('base64') }
  const cases: [string, unknown, RegExp][] = [
    ['unsigned', env, /^the envelope is not signed; every peer on this mesh signs with its mesh certificate$/],
    ['sig is text', { ...env, sig: 'x' }, /not signed/],
    ['no signature', { ...env, sig: { cert: good.sig.cert } }, /not signed/],
    ['a changed value', { ...good, command: 'stop' }, /^the envelope's signature by "robot" does not hold$/],
    ['an added member', { ...good, extra: 1 }, /signature by "robot" does not hold/],
    ['a removed member', { ...good, command: undefined }, /signature by "robot" does not hold/],
    ['a changed signature', { ...env, sig: { cert: good.sig.cert, sig: flip(good.sig.sig, -1) } }, /does not hold/],
    ['a longer signature', { ...env, sig: { cert: good.sig.cert, sig: Buffer.concat([Buffer.from(good.sig.sig, 'base64'), Buffer.from([0])]).toString('base64') } }, /does not hold/],
    ['an empty signature', { ...env, sig: { cert: good.sig.cert, sig: '' } }, /does not hold/],
    ['another certificate of this CA', { ...env, sig: { cert: loadIdentity(pki!.at('alice')).seal(env).sig.cert, sig: good.sig.sig } }, /signature by "alice" does not hold/],
    ['another CA', stranger.seal(env), /^alice was not issued by this mesh's CA$/],
    ['a changed certificate', { ...env, sig: { cert: flip(good.sig.cert, -1), sig: good.sig.sig } }, /was not issued by this mesh's CA|does not parse/],
    ['no certificate', { ...env, sig: { cert: 'AAAA', sig: good.sig.sig } }, /^the envelope carries a certificate that does not parse$/],
    ['not base64', { ...env, sig: { cert: '!!!', sig: good.sig.sig } }, /does not parse/],
    ['expired', sealedBy(old), /^old's certificate is not valid now \(Jan  1 00:00:00 2020 GMT – Jan  2 00:00:00 2020 GMT\)$/],
    ['not valid yet', sealedBy(early), /^early's certificate is not valid now \(Jan  1 00:00:00 2045 GMT – Jan  2 00:00:00 2045 GMT\)$/],
    ['a bad name', sealedBy(odd), /^a certificate with CN "not\.a\.name" is not a mesh identity$/],
  ]
  const out = drive([`L\t${pki!.at('alice')}`, `V\t${JSON.stringify(good)}`, ...cases.map(([, e]) => `V\t${JSON.stringify(e)}`)])
  assert.equal(out[1][0], true)
  const alice = loadIdentity(pki!.at('alice'))
  cases.forEach(([name, e, why], i) => {
    const [ok, said] = out[i + 2]
    assert.equal(ok, false, name)
    assert.match(said, why, name)
    // and the TypeScript host refuses it too
    assert.throws(() => alice.verify(JSON.parse(JSON.stringify(e)), JSON.stringify(e)), undefined, name)
  })
  // refused only here: Node reads past these
  const more = Buffer.concat([Buffer.from(good.sig.cert, 'base64'), Buffer.from([0, 0])]).toString('base64')
  const proto = JSON.stringify(good).replace('{', '{"__proto__":{"a":1},')
  const strict = drive([`L\t${pki!.at('alice')}`, `V\t${JSON.stringify({ ...env, sig: { cert: more, sig: good.sig.sig } })}`, `V\t${proto}`])
  assert.deepEqual(strict.slice(1).map(([ok, why]) => [ok, why]), [[false, 'the envelope carries a certificate that does not parse'], [false, 'the envelope has a "__proto__" member']])
})

test('an identity directory that does not hold together does not load', { skip }, () => {
  const broken = (name: string, change: (d: string) => void) => { const d = pki!.at('broken-' + name); cpSync(pki!.at('alice'), d, { recursive: true }); change(d); return d }
  const cases: [string, RegExp][] = [
    [broken('gone', (d) => rmSync(join(d, 'key.pem'))), /^mesh: no key\.pem in .*broken-gone \(make one with `tin mesh cert NAME` or `python -m strands_robots\.mesh cert NAME`\)$/],
    [broken('ca', (d) => cpSync(join(pki!.at('other-ca'), 'ca.pem'), join(d, 'ca.pem'))), /cert\.pem was not issued by .*ca\.pem$/],
    [broken('junk', (d) => writeFileSync(join(d, 'cert.pem'), 'junk')), /cert\.pem is not a certificate$/],
    [broken('key', (d) => writeFileSync(join(d, 'key.pem'), 'junk')), /key\.pem is not an ECDSA P-256 private key$/],
  ]
  drive(cases.map(([d]) => `L\t${d}`)).forEach(([ok, why], i) => {
    assert.equal(ok, false, cases[i][0])
    assert.match(why, cases[i][1])
  })
})
