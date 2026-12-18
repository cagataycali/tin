// Every example under examples/ is a test: its output must match the file of
// the same name in tests/expected/. Regenerate with:  TIN_UPDATE=1 npm test

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runTin, scriptedVoice } from './helpers.ts'
import { nodeFs } from '../src/fs-node.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const update = !!process.env.TIN_UPDATE

/**
 * Examples that talk to a real model or a person. They run here from a tape
 * recorded with `tin run <file> --record tests/tapes/<name>.json`, so the
 * tests never touch the network.
 */
const LIVE = new Set(['agents/05-claude.tin', 'agents/06-chat.tin', 'agents/08-fleet.tin', 'agents/09-code.tin', 'agents/hello-native.tin', 'agents/openai-latest.tin', 'agents/openai-media.tin', 'agents/openai-tools.tin'])

/** Examples that use mic() and speaker(): they run with a scripted microphone (speech, then quiet) and a silent speaker. */
const AUDIO = new Set(['agents/14-call.tin'])

/** Examples that read files of the repository (tests/fixtures): they run with the real file system, from the root. */
const FILES = new Set(['agents/openai-media.tin'])

/** Examples for the Tin model in a browser tab (WebGPU): checked end to end by tools/webmodel/play-check.mjs; here they compile. */
const TAB = new Set(['agents/16-tab-model.tin'])

const files = [
  ...readdirSync(join(root, 'examples')).filter((f) => f.endsWith('.tin')),
  ...readdirSync(join(root, 'examples/agents')).filter((f) => f.endsWith('.tin')).map((f) => 'agents/' + f),
  ...readdirSync(join(root, 'examples/robots')).filter((f) => f.endsWith('.tin')).map((f) => 'robots/' + f),
]

for (const file of files.filter((f) => !TAB.has(f))) {
  const name = file.replace('/', '-').replace(/\.tin$/, '')
  const expectedPath = join(root, 'tests/expected', name + '.out')
  const tapePath = join(root, 'tests/tapes', name + '.json')
  test(`example ${file}${LIVE.has(file) ? ' (replayed from tape)' : ''}`, async () => {
    if (LIVE.has(file)) assert.ok(existsSync(tapePath), `no tape for ${file}: record one with  tin run examples/${file} --record tests/tapes/${name}.json`)
    const replay = LIVE.has(file) ? JSON.parse(readFileSync(tapePath, 'utf8')) : undefined
    const result = await runTin(readFileSync(join(root, 'examples', file), 'utf8'), { replay, voice: AUDIO.has(file) ? scriptedVoice() : undefined, fs: FILES.has(file) ? nodeFs : undefined })
    assert.equal(result.error, undefined, result.error)
    // A missing golden file is a failure, not a free pass: write it on purpose with TIN_UPDATE=1.
    if (update) writeFileSync(expectedPath, result.out)
    assert.ok(existsSync(expectedPath), `no expected output for ${file}: check the output, then run  TIN_UPDATE=1 npm test`)
    assert.equal(result.out, readFileSync(expectedPath, 'utf8'))
  })
}

test('live examples still compile', async () => {
  const { compile } = await import('../src/compiler.ts')
  for (const file of [...LIVE, ...TAB]) compile(readFileSync(join(root, 'examples', file), 'utf8'), file)
})
