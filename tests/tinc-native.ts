// The native tinc for tests: built once per suite (or standalone test process) from compiler/tinc.tin, then run with a PATH that has no
// node (the system's own directories, for cc and uname) and an empty HOME, so nothing of this machine's ~/.tin is read.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findWasm2c } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

let built: { exe: string; env: Record<string, string> } | undefined

/** The directory Mbed TLS is installed in (sh scripts/install-native.sh tls), or ''. */
export function mbedtlsDir(): string {
  if (process.env.TIN_MBEDTLS) return process.env.TIN_MBEDTLS
  const os = process.platform === 'darwin' ? 'macos' : 'linux'
  const home = join(homedir(), '.tin')
  if (!existsSync(home)) return ''
  for (const d of readdirSync(home).sort().reverse()) {
    const p = join(home, d, `${os}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`)
    if (d.startsWith('mbedtls-') && existsSync(join(p, 'lib/libmbedtls.a'))) return p
  }
  return ''
}

export function nativeTinc(): { exe: string; env: Record<string, string> } {
  if (built) return built
  let exe = process.env.TIN_SUITE_COMPILER
  if (!exe) {
    const dir = mkdtempSync(join(tmpdir(), 'tinc-bin-'))
    exe = join(dir, 'tinc')
    const r = spawnSync(join(root, 'bin/tin'), ['build', 'compiler/tinc.tin', '--native', '-o', exe], { cwd: root, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  const env: Record<string, string> = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: mkdtempSync(join(tmpdir(), 'tinc-home-')), TMPDIR: tmpdir(), TIN_WASM2C: findWasm2c()! }
  const tls = mbedtlsDir()
  if (tls) env.TIN_MBEDTLS = tls
  assert.notEqual(spawnSync('sh', ['-c', 'command -v node'], { env }).status, 0, 'node must not be on the PATH of these tests')
  built = { exe, env }
  return built
}
