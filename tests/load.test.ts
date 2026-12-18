// bin/load.mjs: Tin's sources are loaded as stripped plain JS (no type stripping at every start).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
// @ts-ignore plain JS module
import { srcUrl } from '../bin/load.mjs'

test('load: the runtime comes from dist/js, stripped with the same line numbers', () => {
  const url = srcUrl('runtime')
  assert.match(url, /\/dist\/js\/runtime\.js$/)
  const js = readFileSync(fileURLToPath(url), 'utf8')
  const ts = readFileSync(new URL('../src/runtime.ts', import.meta.url), 'utf8')
  assert.equal(js.split('\n').length, ts.split('\n').length)
  assert.ok(!/from '\.\/[a-z-]+\.ts'/.test(js), 'relative imports point at .js')
  assert.equal(js, stripTypeScriptTypes(ts, { mode: 'strip' }).replace(/((?:from|import)\s*\(?\s*['"]\.{1,2}\/[^'"]*)\.ts(['"])/g, '$1.js$2'))
})

test('load: TIN_JS_CACHE=0 imports the .ts sources directly', () => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', "import { srcUrl } from './bin/load.mjs'; console.log(srcUrl('cli'))"], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, TIN_JS_CACHE: '0' }, encoding: 'utf8',
  })
  assert.match(r.stdout.trim(), /\/src\/cli\.ts$/)
})

test('load: bin/tin prints no experimental warning while it strips', () => {
  const r = spawnSync(process.execPath, ['bin/tin', '--help'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' })
  assert.equal(r.status, 0)
  assert.doesNotMatch(r.stderr, /ExperimentalWarning/)
})

test('load: the run bundle exports what the runtime and providers export, and runs a program', async () => {
  // @ts-ignore plain JS module
  const { bundleUrl } = await import('../bin/load.mjs')
  const url = bundleUrl('run')
  assert.ok(url, 'dist/js/run.js was built')
  const b = await import(url)
  const rt = await import('../src/runtime.ts')
  const pv = await import('../src/providers.ts')
  for (const k of [...Object.keys(rt), ...Object.keys(pv)]) assert.ok(k in b, `bundle exports ${k}`)
  const { compile } = await import('../src/compiler.ts')
  let out = ''
  await (await b.instantiate(compile('fn main() { print("hi {1 + 2}") }').wasm, { write: (t: string) => (out += t) })).run()
  assert.equal(out, 'hi 3\n')
})
