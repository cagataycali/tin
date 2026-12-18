// The live Gemini parameter matrix (tests/live/30-gemini-params.tin, `npm run test:live -- --target vertex 30`)
// replayed offline from the tapes of its live runs (2026-11-19) on the Gemini API (gemini-3.8-flash + gemini-4-neon)
// and on Vertex AI express (gemini-3.5-flash + gemini-3.1-pro-preview): every model call comes back from the tape, nothing goes out, and every check passes again.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { instantiate } from '../src/runtime.ts'
import { nodeFs } from '../src/fs-node.ts'
import check from './live/30-gemini-params.check.mjs'

const root = new URL('..', import.meta.url).pathname

const runs = [
  { target: 'vertex', model: 'vertex:gemini-3.5-flash', model2: 'vertex:gemini-3.1-pro-preview', tape: 'gemini-live-30-vertex.json' },
  { target: 'gemini', model: 'gemini:gemini-3.8-flash', model2: 'gemini:gemini-4-neon', tape: 'gemini-live-30-aistudio.json' },
]

for (const r of runs) test(`replay 30-gemini-params on ${r.target} (${r.model}, ${r.model2}): every check passes with no network`, async () => {
  const file = join(root, 'tests/live/30-gemini-params.tin')
  const src = readFileSync(file, 'utf8').replaceAll('$MODEL2', r.model2).replaceAll('$MODEL', r.model).replaceAll('$BROKEN', `${r.target}:no-such-model-tin-live`)
  const joined = bundle(file, src)
  const { wasm } = compile(joined.src, '30-gemini-params.tin', { segments: joined.segments })
  let out = ''
  const offline = (async () => { throw new Error('the network was reached during replay') }) as any
  const cwd = process.cwd()
  process.chdir(root)
  try {
    const p = await instantiate(wasm, { write: (s) => (out += s), env: () => '', fs: nodeFs, fetch: offline, models: () => { throw new Error('replay reached for a live model') }, replay: JSON.parse(readFileSync(join(root, 'tests/tapes', r.tape), 'utf8')) } as any)
    await p.run()
  } finally {
    process.chdir(cwd)
  }
  for (const [pass, name, why] of check(out)) out += `\n${pass ? 'ok' : 'not ok'} ${name}${pass ? '' : ': ' + why}\n`
  const rows = out.split('\n').filter((l) => /^(ok|not ok|skip) /.test(l))
  assert.ok(rows.length >= 28, out)
  assert.deepEqual(rows.filter((l) => l.startsWith('not ok')), [], out)
})
