// The model menu on the docs Start page (docs/src/lib/model-menu.ts): every choice compiles into the page's program,
// names a provider the compiler knows with variables that provider reads, and a native executable (what tin run builds
// without Node) sends the call to that provider. Offline: one local server answers 401 to everything.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { modelChoices, modelVars, withModel, TIN_START } from '../docs/src/lib/model-menu.ts'
import { customChoice } from '../docs/src/lib/model-custom.ts'
import { compile } from '../src/compiler.ts'
import { splitModel } from '../src/model-names.ts'
import { providerInfo } from '../src/provider-info.ts'
import { findMbedtls, nativeAvailable } from '../src/native.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(import.meta.dirname, '..')
const agent = readFileSync(join(root, 'examples/start/agent.tin'), 'utf8')
const choices = modelChoices()

test('start menu: tin:2b first; Tin, Anthropic, OpenAI, AWS Bedrock and Custom', () => {
  assert.equal(choices[0].id, TIN_START)
  assert.equal(TIN_START, 'tin:2b')
  assert.deepEqual([...new Set(choices.map((c) => c.group))], ['Tin', 'Anthropic', 'OpenAI', 'AWS Bedrock', 'Custom'])
  assert.deepEqual(choices.filter((c) => c.group === 'Tin').map((c) => c.model), ['tin:2b', 'tin:0.8b', 'tin:4b'])
})

test('start menu: every choice compiles, and sets only variables its provider reads', () => {
  for (const c of choices) {
    const program = withModel(agent, c.model)
    assert.ok(program.includes(`model: "${c.model}"`), c.id)
    compile(program, 'agent.tin')
    const prefix = splitModel(c.model).provider ?? 'anthropic'
    const reads = providerInfo.find((p) => p.prefix === prefix)!.env
    for (const line of c.commands) {
      const set = /^export (\w+)=/.exec(line)
      if (set) assert.ok(reads.includes(set[1]), `${c.id}: ${prefix} does not read ${set[1]}`)
      else assert.match(line, /^tin model (pull|serve) tin:[\w.]+$/, c.id)
    }
  }
})

test('start menu: what is typed for a custom server cannot leave the string or the shell quotes', () => {
  const c = customChoice("http://h/v1'; echo no; '", 'a"} | route(x) {y\\', modelVars.key, modelVars.base)
  assert.equal(c.model, 'openai:aroutexy')
  compile(withModel(agent, c.model), 'agent.tin')
  const got = execFileSync('/bin/sh', ['-c', `${c.commands[0]}\nprintf %s "$${modelVars.base}"`], { encoding: 'utf8' })
  assert.equal(got, "http://h/v1';echono;'")
  assert.equal(customChoice('', 'qwen/qwen3:8b', modelVars.key, modelVars.base).model, 'openai:qwen/qwen3:8b')
})

const skip = !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !findMbedtls() ? 'Mbed TLS is not installed (sh scripts/install-native.sh tls)' : false

test('start menu: a native executable calls the provider each choice names', { skip }, async () => {
  const seen: { path: string; auth: string; model: string }[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      let model = ''
      try { model = JSON.parse(body).model ?? '' } catch {}
      seen.push({ path: req.url!, auth: String(req.headers['x-api-key'] ?? req.headers.authorization ?? ''), model })
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"type":"authentication_error","message":"no"}}')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    const dir = mkdtempSync(join(tmpdir(), 'tin-start-models-'))
    const src = choices.map((c, i) => `agent A${i} { model: "${c.model}" }\n`).join('') + 'fn main() {\n' +
      choices.map((_, i) => `  print(match A${i}.try("hi") { Ok(_) => "answered", Err(_) => "refused" })\n`).join('') + '}\n'
    writeFileSync(join(dir, 'all.tin'), src)
    const build = spawnSync(join(root, 'bin/tin'), ['build', join(dir, 'all.tin'), '--native', '-o', join(dir, 'all')], { encoding: 'utf8' })
    assert.equal(build.status, 0, build.stderr)
    const env = { PATH: process.env.PATH!, TIN_LOCAL_URL: `${url}/tin/v1`, ANTHROPIC_BASE_URL: `${url}/anthropic`, ANTHROPIC_API_KEY: 'k-anthropic', OPENAI_BASE_URL: `${url}/openai/v1`, OPENAI_API_KEY: 'k-openai', BEDROCK_BASE_URL: `${url}/bedrock`, AWS_BEARER_TOKEN_BEDROCK: 'k-bedrock', AWS_REGION: 'us-west-2' }
    const out = await new Promise<string>((resolve, reject) => execFile(join(dir, 'all'), [], { env, timeout: 60000 }, (e, stdout, stderr) => (e ? reject(new Error(stderr)) : resolve(stdout))))
    assert.equal(out, 'refused\n'.repeat(choices.length))
    for (const c of choices) {
      const prefix = splitModel(c.model).provider ?? 'anthropic'
      const hit = seen.find((s) => s.path.startsWith(`/${prefix === 'custom' ? 'openai' : prefix}/`) && (prefix === 'bedrock' ? s.path.includes(encodeURIComponent(splitModel(c.model).model)) : prefix === 'tin' ? s.model.startsWith(`cagataydev/${c.model.replace(':', '-')}`) : s.model === (splitModel(c.model).model)))
      assert.ok(hit, `${c.id}: no request for ${c.model}; saw ${JSON.stringify(seen.map((s) => [s.path, s.model]))}`)
      if (prefix !== 'tin') assert.ok(hit.auth.includes(`k-${prefix}`), `${c.id}: key header ${hit.auth}`)
    }
  } finally {
    server.close()
  }
})

// The page's tin:2b program under the native tin with no node on the PATH and no model downloaded: it answers with the
// offline mock, says how to get the real one, and the command the menu shows is one the native tin knows.
test('start menu: native tin run answers the Start program with the mock where tin:2b cannot run', { skip: nativeAvailable() ? false : 'wasm2c (wabt) is not installed' }, async (t) => {
  if (await fetch('http://127.0.0.1:8431/v1/models').then(() => true, () => false)) return t.skip('a model server is running on 127.0.0.1:8431')
  const tin = nativeTinc()
  const dir = mkdtempSync(join(tmpdir(), 'tin-start-native-'))
  writeFileSync(join(dir, 'agent.tin'), withModel(agent, TIN_START))
  const env = { ...tin.env, HOME: mkdtempSync(join(tmpdir(), 'tin-start-home-')), HF_HUB_CACHE: mkdtempSync(join(tmpdir(), 'tin-start-hub-')), TINC_AS: 'tin', PWD: dir }
  const run = (args: string[]) => spawnSync(tin.exe, args, { cwd: dir, env, encoding: 'utf8', timeout: 120_000 })
  const r = run(['run', 'agent.tin'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^mock: /)
  assert.match(r.stderr, /answers with the offline mock/)
  const apple = process.platform === 'darwin' && process.arch === 'arm64'
  if (apple) assert.match(r.stderr, /tin model pull tin:2b/)
  assert.match(choices[0].need, /mock/)
  assert.deepEqual(choices[0].commands, [`tin model pull ${TIN_START}`])
  assert.match(run(['model', 'ls']).stdout, /not downloaded/)
})
