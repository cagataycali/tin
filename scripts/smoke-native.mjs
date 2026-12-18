#!/usr/bin/env node
// npm run smoke:native — a native hello agent answers live from Amazon Bedrock, with no Node at run time.
// Builds examples/agents/hello-native.tin with `tin build --native` and runs the executable with an empty
// environment except AWS_BEARER_TOKEN_BEDROCK: Claude Haiku 4.5 on Bedrock through the Tin-written provider.
// Prints the reply, the binary's size, its shared libraries and the wall time. Costs one or two small model calls.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const key = process.env.AWS_BEARER_TOKEN_BEDROCK
if (!key) {
  console.log('smoke:native skipped: set AWS_BEARER_TOKEN_BEDROCK (a Bedrock API key)')
  process.exit(0)
}
const exe = join(mkdtempSync(join(tmpdir(), 'tin-smoke-native-')), 'hello')
const b = spawnSync(join(root, 'bin/tin'), ['build', join(root, 'examples/agents/hello-native.tin'), '--native', '-o', exe], { encoding: 'utf8' })
if (b.status !== 0) {
  console.error(b.stderr)
  process.exit(1)
}
const t0 = performance.now()
const r = spawnSync(exe, [], {
  encoding: 'utf8',
  env: { AWS_BEARER_TOKEN_BEDROCK: key, ...(process.env.AWS_REGION ? { AWS_REGION: process.env.AWS_REGION } : {}) },
  timeout: 120_000,
})
const ms = Math.round(performance.now() - t0)
process.stdout.write(r.stdout)
process.stderr.write(r.stderr)
const libs = process.platform === 'darwin' ? spawnSync('otool', ['-L', exe], { encoding: 'utf8' }).stdout.split('\n').slice(1).map((l) => l.trim().split(' ')[0]).filter(Boolean) : spawnSync('ldd', [exe], { encoding: 'utf8' }).stdout.trim().split('\n')
console.log(`\nnative ${statSync(exe).size} bytes, libraries: ${libs.join(', ')}, ${ms} ms wall (incl. the model)`)
const ok = r.status === 0 && /\S/.test(r.stdout) && /12/.test(r.stdout)
console.log(ok ? 'smoke:native ok' : 'smoke:native FAILED')
process.exit(ok ? 0 : 1)
