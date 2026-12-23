// BEST F1: an agent with no model: on a machine where the Tin model can't run (not an Apple-silicon Mac, no TIN_LOCAL_URL)
// answers with the offline mock and says so once, instead of panicking on the first agent of a fresh install.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { localModelGap, nodeModels, NO_LOCAL_MODEL_NOTE } from '../src/providers.ts'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentsTail } from '../src/wasi-agents.ts'

const env = (vars: Record<string, string>) => (k: string) => vars[k]

test('no model: on linux → the mock, with one note; a named model, TIN_MODEL, TIN_LOCAL_URL or an Apple-silicon Mac keep the Tin model', () => {
  const notes: string[] = []
  const linux = nodeModels(env({}), { platform: 'linux', arch: 'arm64', note: (t) => notes.push(t) })
  assert.equal(linux('')?.model, 'mock')
  assert.equal(linux('')?.model, 'mock')
  assert.deepEqual(notes, [NO_LOCAL_MODEL_NOTE])
  assert.notEqual(linux('tin')?.model, 'mock')
  assert.notEqual(nodeModels(env({ TIN_LOCAL_URL: 'http://127.0.0.1:9/v1' }), { platform: 'linux', arch: 'x64', note: () => {} })('')?.model, 'mock')
  assert.notEqual(nodeModels(env({ TIN_MODEL: 'tin:0.8b' }), { platform: 'linux', arch: 'x64' })('')?.model, 'mock')
  const mac = nodeModels(env({}), { platform: 'darwin', arch: 'arm64', note: (t) => notes.push(t), localGap: () => undefined })
  assert.notEqual(mac('')?.model, 'mock')
  assert.equal(notes.length, 1)
})

test('the WASI/native runtime says the same words, probes only when no model is named, and has no probe without providers', () => {
  const src = agentsTail(true)
  const tinText = NO_LOCAL_MODEL_NOTE.replaceAll('"', '\\"')
  assert.ok(src.includes(`eprint("${tinText}")`), 'the native note matches NO_LOCAL_MODEL_NOTE')
  assert.match(src, /if model\.len == 0 && env\("TIN_LOCAL_URL"\)\.len == 0 && http\("GET", "http:\/\/127\.0\.0\.1:8431\/v1\/models"/)
  assert.ok(!agentsTail(false).includes('8431'))
})

test('BEST F18: on an Apple-silicon Mac without the downloaded build, or without uv, no model: is the mock with one note saying why', () => {
  const notes: string[] = []
  const missing = nodeModels(env({}), { platform: 'darwin', arch: 'arm64', note: (t) => notes.push(t), localGap: () => 'note: why' })
  assert.equal(missing('')?.model, 'mock')
  assert.equal(missing('')?.model, 'mock')
  assert.deepEqual(notes, ['note: why'])
  assert.notEqual(missing('tin')?.model, 'mock', 'a named tin model still tries the server')

  const hub = mkdtempSync(join(tmpdir(), 'tin-model-hub-'))
  assert.match(localModelGap(env({}), { hubDir: hub, hasCommand: () => true }) ?? '', /isn't downloaded yet \(tin model pull: about 1\.75 GB\)/)
  const snap = join(hub, 'models--cagataydev--tin-2b-v3-4bit', 'snapshots', 'abc')
  mkdirSync(snap, { recursive: true })
  writeFileSync(join(snap, 'config.json'), '{}')
  assert.match(localModelGap(env({}), { hubDir: hub, home: hub, hasCommand: () => false }) ?? '', /needs uv to start/)
  assert.equal(localModelGap(env({}), { hubDir: hub, hasCommand: (c) => c === 'uv' }), undefined)
  assert.equal(localModelGap(env({ TIN_LOCAL_MODEL: '/my/build' }), { hubDir: hub, hasCommand: () => false }), undefined, 'a named build is the user\'s call')
})
