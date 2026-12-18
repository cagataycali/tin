// Run the offline tests. Many separate test processes exercise the same native compiler.
// Build it from this checkout once per invocation. Each test still gets its own empty HOME
// and its own projects. Running a test file directly still builds the compiler on demand.
import './offline-mesh.mjs'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeAvailable } from '../src/native.ts'

const cwd = join(import.meta.dirname, '..')
const dir = mkdtempSync(join(tmpdir(), 'tin-suite-'))
try {
  const env = { ...process.env }
  delete env.TIN_SUITE_COMPILER
  if (nativeAvailable()) {
    env.TIN_SUITE_COMPILER = join(dir, 'tinc')
    execFileSync(join(cwd, 'bin/tin'), ['build', 'compiler/tinc.tin', '--native', '-o', env.TIN_SUITE_COMPILER], { cwd, stdio: 'inherit' })
  }
  // Many files start a C compiler or a local server. Leave room for those processes.
  const concurrency = Math.max(1, Math.min(8, availableParallelism() - 1))
  const args = process.argv.slice(2)
  const result = spawnSync(process.execPath, ['--import', './scripts/offline-mesh.mjs', '--test', '--test-concurrency=' + concurrency, ...args, 'tests/**/*.test.ts'], { cwd, env, stdio: 'inherit' })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(dir, { recursive: true, force: true })
}
