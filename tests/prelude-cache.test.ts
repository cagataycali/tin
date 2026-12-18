// BEST F10: the Node CLI keeps the parsed standard library in dist/js between processes (src/prelude-cache.ts).
// The cached declarations are the parsed ones exactly; a broken cache file is parsed over, never trusted.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { deserialize } from 'node:v8'
import { parse } from '../src/parser.ts'
import { PRELUDE } from '../src/prelude.ts'
import { preludeKey } from '../src/compiler.ts'

const root = join(import.meta.dirname, '..')
const tin = join(root, 'bin', 'tin')
const hello = join(root, 'examples', '01-hello.tin')
const cacheFiles = () => readdirSync(join(root, 'dist', 'js')).filter((f) => f.startsWith(`prelude-${preludeKey(PRELUDE)}-`) && f.endsWith('.v8'))

test('tin run writes the parsed prelude once; it deserializes to exactly what parse gives; a corrupt file is parsed over', () => {
  const r = spawnSync(process.execPath, [tin, 'run', hello], { encoding: 'utf8', env: { ...process.env, TIN_JS_CACHE: '' } })
  assert.equal(r.status, 0, r.stderr)
  const files = cacheFiles()
  assert.equal(files.length, 1, 'one cache file for this prelude and these sources')
  const file = join(root, 'dist', 'js', files[0])
  const { readFileSync } = process.getBuiltinModule('node:fs')
  assert.ok(isDeepStrictEqual(deserialize(readFileSync(file)), parse(PRELUDE, true)), 'the cached declarations are the parsed ones')
  writeFileSync(file, 'not a v8 serialization')
  const again = spawnSync(process.execPath, [tin, 'run', hello], { encoding: 'utf8' })
  assert.equal(again.status, 0, again.stderr)
  assert.equal(again.stdout, r.stdout)
  assert.ok(isDeepStrictEqual(deserialize(readFileSync(file)), parse(PRELUDE, true)), 'rewritten after the bad read')
})

test('the cache key changes with the prelude text', () => {
  assert.notEqual(preludeKey(PRELUDE), preludeKey(PRELUDE + ' '))
  assert.notEqual(preludeKey('ab'), preludeKey('ba'))
})
