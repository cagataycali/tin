// `tin mesh ca` / `tin mesh cert NAME`: a mesh CA and the identities it issues, in strands-robots' format
// (strands_robots/mesh/pki.py): ECDSA P-256, CN = the peer's name, SAN URIs strands-serves:<pattern> for the device
// ids it answers for (else a DNS name), serverAuth + clientAuth, files 0600. Node's crypto cannot create X.509
// certificates, so this runs openssl (LibreSSL on macOS works too); the keys never leave the directories written.

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_CA = join(homedir(), '.tin/mesh/ca')
export const DEFAULT_IDENTITY = join(homedir(), '.tin/mesh/identity')
const NAME = /^[A-Za-z0-9_-]{1,64}$/
const PATTERN = /^[A-Za-z0-9_.:*?-]{1,64}$/

const ssl = (args: string[]) => execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] })
const secret = (path: string, data: string | Buffer) => {
  writeFileSync(path, data, { mode: 0o600 })
  chmodSync(path, 0o600)
}
/** A new P-256 key, PKCS#8 PEM (what strands writes and zenoh's TLS reads). */
function newKey(path: string) {
  const ec = ssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout'])
  const tmp = mkdtempSync(join(tmpdir(), 'tin-mesh-key-'))
  try {
    secret(join(tmp, 'ec.pem'), ec)
    secret(path, ssl(['pkcs8', '-topk8', '-nocrypt', '-in', join(tmp, 'ec.pem')]))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

export function makeCa(dir = DEFAULT_CA, name = 'tin-mesh-ca', days = 3650): string {
  if (!NAME.test(name)) throw new Error(`mesh CA name ${JSON.stringify(name)} must be 1-64 letters, digits, _ or -`)
  if (existsSync(join(dir, 'ca.key')) || existsSync(join(dir, 'ca.pem'))) throw new Error(`${dir} already holds a mesh CA; remove it first to start a new mesh (every certificate it issued would stop verifying)`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  newKey(join(dir, 'ca.key'))
  const cnf = join(dir, '.ca.cnf')
  writeFileSync(cnf, `[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=${name}\n[ext]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n`)
  try {
    secret(join(dir, 'ca.pem'), ssl(['req', '-x509', '-new', '-key', join(dir, 'ca.key'), '-sha256', '-days', String(days), '-config', cnf, '-extensions', 'ext']))
  } finally {
    rmSync(cnf, { force: true })
  }
  return dir
}

export function issue(caDir: string, name: string, outDir = DEFAULT_IDENTITY, serves: string[] = [], days = 825): string {
  if (!NAME.test(name)) throw new Error(`mesh identity name ${JSON.stringify(name)} must be 1-64 letters, digits, _ or - (no dots)`)
  const bad = serves.filter((p) => !PATTERN.test(p))
  if (bad.length) throw new Error(`serves patterns ${JSON.stringify(bad)} must be device ids, with * or ? as wildcards`)
  if (!existsSync(join(caDir, 'ca.key'))) throw new Error(`no mesh CA in ${caDir}: make one with \`tin mesh ca\``)
  mkdirSync(outDir, { recursive: true, mode: 0o700 })
  const tmp = mkdtempSync(join(tmpdir(), 'tin-mesh-cert-'))
  try {
    newKey(join(outDir, 'key.pem'))
    const san = serves.length ? serves.map((p) => `URI:strands-serves:${p}`).join(',') : `DNS:${name}`
    writeFileSync(join(tmp, 'req.cnf'), `[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=${name}\n`)
    writeFileSync(join(tmp, 'ext.cnf'), `basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth,clientAuth\nsubjectAltName=${san}\n`)
    ssl(['req', '-new', '-key', join(outDir, 'key.pem'), '-config', join(tmp, 'req.cnf'), '-out', join(tmp, 'req.csr')])
    const cert = ssl(['x509', '-req', '-in', join(tmp, 'req.csr'), '-CA', join(caDir, 'ca.pem'), '-CAkey', join(caDir, 'ca.key'), '-CAcreateserial', '-CAserial', join(tmp, 'ca.srl'), '-days', String(days), '-sha256', '-extfile', join(tmp, 'ext.cnf')])
    secret(join(outDir, 'cert.pem'), cert)
    secret(join(outDir, 'ca.pem'), readFileSync(join(caDir, 'ca.pem')))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  return outDir
}
