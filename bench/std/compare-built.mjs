#!/usr/bin/env node
// Run prebuilt Tin benchmarks on a second machine. Bring this file, measure.mjs,
// check.mjs and the two executables. No source tree or toolchain is needed there.
// Usage: node compare-built.mjs before after beforeCommit afterCommit zigVersion main.tin > report.json
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { arch, cpus, platform, release, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { measure } from './measure.mjs'

const [base, candidate, before, after, zig, file] = process.argv.slice(2)
if (!base || !candidate || !before || !after || !zig || !['main.tin', 'variants.tin'].includes(file)) {
  throw new Error('expected two binaries, both revisions, the Zig version and either main.tin or variants.tin')
}
const modelFile = '/proc/device-tree/model'
const model = existsSync(modelFile) ? readFileSync(modelFile, 'utf8').replaceAll('\0', '').trim() : cpus()[0]?.model
const machine = { os: platform(), release: release(), arch: arch(), cores: cpus().length, model }
const rounds = 7
const dir = mkdtempSync(join(tmpdir(), 'tin-compare-'))
try {
  const control = join(dir, 'control')
  copyFileSync(candidate, control)
  const paths = { before: resolve(base), after: resolve(candidate), control }
  const executables = {}
  for (const [id, path] of Object.entries(paths)) {
    const bytes = readFileSync(path)
    executables[id] = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  }
  const lanes = Object.entries(paths).map(([id, path]) => [
    id, () => execFileSync(path, [], { encoding: 'utf8', env: { ...process.env, ONLY: '' } }),
  ])
  const { date, load, results } = measure(lanes, rounds)
  const method = `Native cross-builds of the same bench/std/${file}. Medians of ${rounds} alternating rounds, best of three per process in ns/op. Native is before divided by after. Control is a copy of after divided by after. The host was shared.`
  console.log(JSON.stringify({ date, machine, versions: { before, after, zig, node: process.version }, rounds, method, load, executables, results }, null, 2))
} finally {
  rmSync(dir, { recursive: true, force: true })
}
