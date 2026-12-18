// Mesh identities: who signed an envelope, proven by a certificate from the mesh CA (docs/design/mesh.md §4).
//
// The format is strands-robots' (strands_robots/mesh/pki.py, identity.py), so one CA serves Tin and strands:
//   an identity directory holds ca.pem, cert.pem, key.pem; the certificate's CN is the peer's name (1–64 of
//   [A-Za-z0-9_-]); its SAN URIs `strands-serves:<pattern>` list the device ids it may answer for; keys are ECDSA P-256.
//   An envelope is sealed as {...env, sig: {cert: <DER, base64>, sig: <ECDSA-SHA256 over canonical(env), base64>}},
//   canonical(env) = env without `sig` as JSON with sorted keys and no spaces (Python json.dumps(sort_keys=True,
//   separators=(',', ':'))). Node crypto produced signatures real strands code accepted.
// Freshness: one per process per served agent; (signer, sender, turn) seen within 2·MAX_SKEW is a repeat,
// and an envelope more than MAX_SKEW off this clock is refused. A restart forgets, so a captured request can be
// replayed within MAX_SKEW of being sent: documented, not hidden.

import { createHash, createPrivateKey, createSign, createVerify, X509Certificate, type KeyObject } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const MAX_SKEW_S = 30
const NAME = /^[A-Za-z0-9_-]{1,64}$/
const FRESH_MAX = 10_000

/** A JSON number as its text said it (Python keeps 1 and 1.0 apart: an int and a float). */
class RawNum { t: string; constructor(t: string) { this.t = t } }

/** Python's repr(float): the shortest round-trip digits, exponent form below 1e-4 and from 1e16 (`1e-07`, `1.5e+16`). */
export function pyFloat(x: number): string {
  if (!Number.isFinite(x)) throw new Error('mesh: NaN or infinity cannot be signed (not JSON)')
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0'
  const [m, e] = x.toExponential().split('e')
  const exp = Number(e)
  const neg = m.startsWith('-')
  const digits = m.replace('-', '').replace('.', '')
  if (exp < -4 || exp >= 16) {
    const mant = digits.length > 1 ? digits[0] + '.' + digits.slice(1) : digits
    return (neg ? '-' : '') + mant + 'e' + (exp < 0 ? '-' : '+') + String(Math.abs(exp)).padStart(2, '0')
  }
  let out: string
  if (exp < 0) out = '0.' + '0'.repeat(-exp - 1) + digits
  else if (digits.length <= exp + 1) out = digits + '0'.repeat(exp + 1 - digits.length) + '.0'
  else out = digits.slice(0, exp + 1) + '.' + digits.slice(exp + 1)
  return (neg ? '-' : '') + out
}

/** Parse JSON keeping every number's text (so a verify hashes what the signer hashed). */
export function parseKeepNumbers(text: string): unknown {
  let i = 0
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++ }
  const val = (): unknown => {
    ws()
    const c = text[i]
    if (c === '{') {
      i++; const o: Record<string, unknown> = {}; ws()
      if (text[i] === '}') { i++; return o }
      for (;;) { ws(); const k = str(); ws(); if (text[i++] !== ':') throw new Error('bad JSON'); o[k] = val(); ws(); const d = text[i++]; if (d === '}') return o; if (d !== ',') throw new Error('bad JSON') }
    }
    if (c === '[') {
      i++; const a: unknown[] = []; ws()
      if (text[i] === ']') { i++; return a }
      for (;;) { a.push(val()); ws(); const d = text[i++]; if (d === ']') return a; if (d !== ',') throw new Error('bad JSON') }
    }
    if (c === '"') return str()
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i))
    if (m && m[0]) { i += m[0].length; return new RawNum(m[0]) }
    for (const [w, v] of [['true', true], ['false', false], ['null', null]] as const) if (text.startsWith(w, i)) { i += w.length; return v }
    throw new Error('bad JSON')
  }
  const str = (): string => {
    const m = /^"(?:[^"\\]|\\.)*"/.exec(text.slice(i))
    if (!m) throw new Error('bad JSON')
    i += m[0].length
    return JSON.parse(m[0])
  }
  const v = val(); ws()
  if (i !== text.length) throw new Error('bad JSON')
  return v
}

/** The bytes a signature covers: strands' canonical JSON (Python json.dumps(sort_keys=True, separators=(',', ':'))),
 *  `sig` left out. An int is written as an int, a float as Python's repr (from a RawNum, as its text said). */
export function canonical(env: Record<string, unknown>): string {
  const num = (x: number) => (Number.isInteger(x) && Math.abs(x) < 1e21 && !Object.is(x, -0) ? String(x) : pyFloat(x))
  const enc = (v: unknown): string => {
    if (v instanceof RawNum) return /[.eE]/.test(v.t) ? pyFloat(Number(v.t)) : BigInt(v.t).toString()
    if (Array.isArray(v)) return '[' + v.map(enc).join(',') + ']'
    if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => pyStr(k) + ':' + enc((v as any)[k])).join(',') + '}'
    if (typeof v === 'string') return pyStr(v)
    if (typeof v === 'number') return num(v)
    return JSON.stringify(v)
  }
  const { sig: _sig, ...body } = env
  return enc(body)
}

/** Python's json.dumps(ensure_ascii=True) string: every non-ASCII character as \uXXXX, so both sides hash the same bytes. */
function pyStr(s: string): string {
  return JSON.stringify(s).replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
}

export interface Signer {
  name: string
  serves: string[]
  /** sha256 of the DER, hex: what an audit line names */
  fingerprint: string
}

export class Unverified extends Error {}

export interface Identity {
  name: string
  serves: string[]
  seal<T extends Record<string, unknown>>(env: T): T & { sig: { cert: string; sig: string } }
  /** `raw`: the JSON text it arrived as (preferred: numbers are hashed as written). */
  verify(env: Record<string, unknown>, raw?: string): Signer
}

/** Where an identity lives: TIN_MESH_IDENTITY, else STRANDS_MESH_IDENTITY, else ~/.tin/mesh/identity, else ~/.strands/mesh/identity. */
export function identityDir(env: (n: string) => string | undefined = (n) => process.env[n]): string | undefined {
  const named = env('TIN_MESH_IDENTITY') || env('STRANDS_MESH_IDENTITY')
  if (named) return named
  for (const d of [join(homedir(), '.tin/mesh/identity'), join(homedir(), '.strands/mesh/identity')]) if (existsSync(join(d, 'cert.pem'))) return d
  return undefined
}

const cnOf = (c: X509Certificate) => /(?:^|\n)CN=([^\n]+)/.exec(c.subject)?.[1] ?? ''
const servesOf = (c: X509Certificate) => (c.subjectAltName ?? '').split(/,\s*/).filter((x) => x.startsWith('URI:strands-serves:')).map((x) => x.slice('URI:strands-serves:'.length))

/** Load the identity in `dir` (ca.pem, cert.pem, key.pem). */
export function loadIdentity(dir: string, now: () => number = Date.now): Identity {
  const read = (f: string) => {
    const p = join(dir, f)
    if (!existsSync(p)) throw new Error(`mesh: no ${f} in ${dir} (make one with \`tin mesh cert NAME\` or \`python -m strands_robots.mesh cert NAME\`)`)
    return readFileSync(p)
  }
  const ca = new X509Certificate(read('ca.pem'))
  const cert = new X509Certificate(read('cert.pem'))
  const key: KeyObject = createPrivateKey(read('key.pem'))
  const name = cnOf(cert)
  if (!NAME.test(name)) throw new Error(`mesh: ${dir}/cert.pem has CN ${JSON.stringify(name)}, not a mesh name`)
  if (!cert.verify(ca.publicKey)) throw new Error(`mesh: ${dir}/cert.pem was not issued by ${dir}/ca.pem`)
  const der = cert.raw.toString('base64')
  const trusted = new Map<string, Signer>()
  return {
    name,
    serves: servesOf(cert),
    seal(env) {
      const s = createSign('sha256')
      s.update(canonical(env))
      return { ...env, sig: { cert: der, sig: s.sign(key).toString('base64') } }
    },
    verify(parsed, raw) {
      let env = parsed
      if (raw !== undefined) { try { env = parseKeepNumbers(raw) as Record<string, unknown> } catch { throw new Unverified('the envelope is not JSON') } }
      const sig = env.sig as any
      if (!sig || typeof sig !== 'object' || typeof sig.cert !== 'string' || typeof sig.sig !== 'string') throw new Unverified('the envelope is not signed; every peer on this mesh signs with its mesh certificate')
      const fp = createHash('sha256').update(sig.cert).digest('hex')
      let signer = trusted.get(fp)
      let c: X509Certificate
      try { c = new X509Certificate(Buffer.from(sig.cert, 'base64')) } catch { throw new Unverified('the envelope carries a certificate that does not parse') }
      if (!signer) {
        if (!c.verify(ca.publicKey) || c.issuer !== ca.subject) throw new Unverified(`${cnOf(c) || 'a certificate'} was not issued by this mesh's CA`)
        const n = cnOf(c)
        if (!NAME.test(n)) throw new Unverified(`a certificate with CN ${JSON.stringify(n)} is not a mesh identity`)
        signer = { name: n, serves: servesOf(c), fingerprint: fp }
        if (trusted.size < 1024) trusted.set(fp, signer)
      }
      const t = now()
      if (t < Date.parse(c.validFrom) || t > Date.parse(c.validTo)) throw new Unverified(`${signer.name}'s certificate is not valid now (${c.validFrom} – ${c.validTo})`)
      const v = createVerify('sha256')
      v.update(canonical(env))
      let ok = false
      try { ok = v.verify(c.publicKey, Buffer.from(sig.sig, 'base64')) } catch {}
      if (!ok) throw new Unverified(`the envelope's signature by ${JSON.stringify(signer.name)} does not hold`)
      return signer
    },
  }
}

/** A served agent's memory of the signed requests it admitted. */
export class Freshness {
  private seen = new Map<string, number>()
  private now: () => number
  constructor(now: () => number = Date.now) { this.now = now }
  /** Throws Unverified for a request off the clock or seen before; `t` in seconds, like strands. */
  admit(key: string, t: unknown): void {
    const now = this.now()
    if (typeof t !== 'number' || !Number.isFinite(t)) throw new Unverified('a signed request needs its time t')
    if (Math.abs(now / 1000 - t) > MAX_SKEW_S) throw new Unverified(`the request is ${(now / 1000 - t).toFixed(1)} s off this machine's clock; sync the clocks (NTP)`)
    for (const [k, at] of this.seen) { if (now - at > 2 * MAX_SKEW_S * 1000) this.seen.delete(k); else break }
    if (this.seen.has(key)) throw new Unverified('this request was already answered; a repeat is refused')
    if (this.seen.size >= FRESH_MAX) throw new Unverified(`busy: ${FRESH_MAX} signed requests in the last ${2 * MAX_SKEW_S} s`)
    this.seen.set(key, now)
  }
}
