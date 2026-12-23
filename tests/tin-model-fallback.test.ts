// tin run and tin test: a program that names the Tin model (model: "tin:2b") on a machine where that model cannot run
// answers with the offline mock and says so once. Never elsewhere: not for serve or an embedder, not for another
// provider, not when TIN_LOCAL_URL / TIN_LOCAL_MODEL is set, and not for a chain, a route or a size that does not exist.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { namedTinGap, nodeModels, plainTinSize } from '../src/providers.ts'

const tin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin/tin')
const env = (vars: Record<string, string>) => (k: string) => vars[k]
const emptyHub = () => mkdtempSync(join(tmpdir(), 'tin-model-hub-'))
const withBuild = () => {
  const hub = emptyHub()
  const snap = join(hub, 'models--cagataydev--tin-2b-v3-4bit', 'snapshots', 'abc')
  mkdirSync(snap, { recursive: true })
  writeFileSync(join(snap, 'config.json'), '{}')
  return hub
}
const ask = { model: 'x', system: '', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }], tools: [], maxTokens: 10 }
const mac = { platform: 'darwin', arch: 'arm64' }
const linux = { platform: 'linux', arch: 'x64' }

test('only a plain Tin model name counts', () => {
  for (const [name, size] of [['tin', '2b'], ['tin:2b', '2b'], ['TIN:4B', '4b'], ['tin:0.8b', '0.8b']]) assert.equal(plainTinSize(name), size, name)
  for (const name of ['', 'mock', 'tin:9b', 'tin:constructor', 'tin:2b | claude-opus-5-5', 'route(by: tin; a: tin)', 'openai:tin', 'tinker', 'ollama:tin:2b']) assert.equal(plainTinSize(name), undefined, name)
})

test('why a named Tin model cannot answer: not an Apple-silicon Mac, no build, nothing to start it with', () => {
  const who = 'model: "tin:2b"'
  assert.match(namedTinGap(env({}), '2b', who, linux)!, /^note: no Tin model answers on this machine \(it runs on Apple-silicon Macs: tin model serve\), so model: "tin:2b" answers with the offline mock\. For a real model, /)
  assert.match(namedTinGap(env({}), '2b', who, { ...mac, hubDir: emptyHub() })!, /^note: the Tin model tin:2b isn't downloaded yet \(tin model pull tin:2b: about 1\.75 GB\), so model: "tin:2b" answers/)
  assert.match(namedTinGap(env({}), '4b', 'model: "tin:4b"', { ...mac, hubDir: withBuild() })!, /tin:4b isn't downloaded yet \(tin model pull tin:4b\)/, 'each size looks for its own build')
  const hub = withBuild()
  assert.match(namedTinGap(env({}), '2b', who, { ...mac, hubDir: hub, home: hub, hasCommand: () => false })!, /^note: the Tin model needs uv to start .*so model: "tin:2b" answers/)
  assert.equal(namedTinGap(env({}), '2b', who, { ...mac, hubDir: hub, hasCommand: () => true }), undefined)
})

test('the mock answers, with one note; a running server, or an environment that names one, is used as before', async () => {
  const notes: string[] = []
  const asked: string[] = []
  const fetch = (async (url: string) => (asked.push(String(url)), new Response('no', { status: 500 }))) as unknown as typeof globalThis.fetch
  const down = { mockForTin: true, ...linux, serverUp: false, note: (t: string) => notes.push(t), fetch }
  const m = nodeModels(env({}), down)
  for (const name of ['tin:2b', 'tin:2b', 'tin']) {
    assert.deepEqual({ model: m(name)!.model, standIn: m(name)!.standIn }, { model: 'mock', standIn: `model: "${name}"` })
    const r = await m(name)!.chat(ask)
    assert.match((r.content[0] as { text: string }).text, /^mock: /, name)
  }
  assert.deepEqual(notes.map((n) => n.match(/so (.*) answers/)![1]), ['model: "tin:2b"', 'model: "tin"'])
  assert.equal(asked.length, 0)
  const viaEnv = nodeModels(env({ TIN_MODEL: 'tin:2b' }), down)
  await viaEnv('')!.chat(ask)
  assert.match(notes.at(-1)!, /so model: "tin:2b" answers/)

  // refused: every one of these reaches the server (or provider) as before, and fails there
  const n = notes.length
  const refused: [Record<string, string>, string, object][] = [
    [{ TIN_LOCAL_URL: 'http://127.0.0.1:9/v1' }, 'tin:2b', down],
    [{ TIN_LOCAL_MODEL: '/my/build' }, 'tin:2b', down],
    [{}, 'tin:2b', { ...down, mockForTin: false }], // serve, repl, an embedder
    [{}, 'tin:2b', { ...down, serverUp: true }], // something answers: use it
    [{}, 'tin:2b | tin:0.8b', down],
    [{ OPENAI_BASE_URL: 'http://127.0.0.1:9/v1' }, 'openai:gpt-x', down],
    [{ OLLAMA_HOST: 'http://127.0.0.1:9' }, 'ollama:tin', down],
  ]
  for (const [vars, name, opts] of refused) {
    await assert.rejects(async () => nodeModels(env(vars), opts)(name)!.chat(ask), `${name} ${JSON.stringify(vars)}`)
  }
  assert.throws(() => nodeModels(env({}), down)('tin:9b')!.chat(ask), /unknown Tin model size/)
  assert.equal(notes.length, n, 'no note for any of them')
})

const portBusy = () => new Promise<boolean>((ok) => {
  const s = createServer()
  s.once('error', () => ok(true))
  s.listen(8431, '127.0.0.1', () => s.close(() => ok(false)))
})

test('tin run and tin test answer a named Tin model with the mock when it is not downloaded; tin serve does not', { skip: process.platform === 'win32' ? 'posix' : false }, async (t) => {
  if (await portBusy()) return t.skip('a model server is running on 127.0.0.1:8431')
  const d = mkdtempSync(join(tmpdir(), 'tin-named-'))
  writeFileSync(join(d, 'main.tin'), 'agent A { model: "tin:2b" }\nagent B { model: "tin:2b" }\nfn main() {\n  print(A("hello"))\n  print(B("again"))\n}\ntest "t" { assert(A("hi").startsWith("mock:")) }\n')
  // NODE_TEST_CONTEXT: nothing here may reach, or start, a model server on this machine
  const clean = { PATH: process.env.PATH!, HOME: d, HF_HUB_CACHE: emptyHub(), TMPDIR: tmpdir(), NODE_TEST_CONTEXT: '1' }
  const go = (args: string[], extra: Record<string, string> = {}) => spawnSync(process.execPath, [tin, ...args], { cwd: d, encoding: 'utf8', env: { ...clean, ...extra }, timeout: 60_000 })
  const run = go(['run', 'main.tin'])
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /^mock: .*\nmock: /)
  assert.equal(run.stderr.match(/^note: .*so model: "tin:2b" answers with the offline mock/gm)?.length, 1, run.stderr)
  const tested = go(['test', 'main.tin'])
  assert.equal(tested.status, 0, tested.stderr + tested.stdout)
  assert.match(tested.stderr, /so model: "tin:2b" answers with the offline mock/)
  const withUrl = go(['run', 'main.tin'], { TIN_LOCAL_URL: 'http://127.0.0.1:9/v1' })
  assert.equal(withUrl.status, 1)
  assert.doesNotMatch(withUrl.stderr, /offline mock/)
  const own = go(['run', 'main.tin'], { TIN_LOCAL_MODEL: '/no/such/build' })
  assert.equal(own.status, 1, own.stdout)
  assert.doesNotMatch(own.stderr, /offline mock/)
})

// What the stand-in may not do: run anything guarded, or pass for a model.
const GUARDED = `type Verdict = { safe: bool, reason: string }
guarded tool fn wipe(): string {
  print("WIPE RAN")
  "wiped"
}
tool fn weather(): string => "sunny"
agent A {
  model: "tin:2b"
  tools: [wipe, weather]
}
agent Judge { model: "tin:2b" }
fn main() {
  print(A("good morning"))
  let v: Verdict = Judge("is it safe?")
  print(v.safe)
  if !v.safe {
    match approve wipe() {
      Ok(s) => print(s)
      Err(e) => print(e)
    }
  }
}
test "asks" { assert(A("good morning").len > 0) }
test "plain" { assert(true) }
`

const project = (source = GUARDED) => {
  const d = mkdtempSync(join(tmpdir(), 'tin-standin-'))
  writeFileSync(join(d, 'main.tin'), source)
  const clean = { PATH: process.env.PATH!, HOME: d, HF_HUB_CACHE: emptyHub(), TMPDIR: tmpdir(), NODE_TEST_CONTEXT: '1' }
  return { d, go: (args: string[], extra: Record<string, string> = {}, input = '') => spawnSync(process.execPath, [tin, ...args], { cwd: d, encoding: 'utf8', input, env: { ...clean, ...extra }, timeout: 60_000 }) }
}
const DENIED = /denied wipe: the offline mock is standing in for model: "tin:2b", so no guarded call is approved \(--yes and TIN_APPROVE do not apply to it\)/

test('while the mock stands in, no guarded call runs: not with --yes, not with TIN_APPROVE, not by a typed answer, and nobody is asked', () => {
  const { go } = project()
  for (const [args, env] of [[['run', 'main.tin', '--yes'], {}], [['run', 'main.tin'], { TIN_APPROVE: 'all' }], [['run', 'main.tin'], { TIN_APPROVE: 'wipe' }], [['run', 'main.tin'], {}], [['test', 'main.tin', '--yes'], { TIN_APPROVE: 'all' }]] as [string[], Record<string, string>][]) {
    const r = go(args, env, 'y\ny\n')
    assert.equal(r.status, 0, r.stderr + r.stdout)
    assert.doesNotMatch(r.stdout, /WIPE RAN|^wiped/m, args.join(' '))
    assert.doesNotMatch(r.stdout + r.stderr, /allow wipe/)
    // under tin test the refusal is part of the test's own output; the summary says it
    assert.match(r.stdout + r.stderr, args[0] === 'test' ? /the offline mock, not a model, answered in 1 test: .*no guarded call was approved/ : DENIED, args.join(' '))
  }
  // the typed answer is the mock's too: the note comes first, and what the program approves because of it is refused
  const run = go(['run', 'main.tin', '--yes'])
  assert.match(run.stdout, /false\ndenied: wipe\n$/)
  assert.ok(run.stderr.indexOf('answers with the offline mock') < run.stderr.indexOf('denied wipe'))
  assert.equal(run.stderr.match(DENIED) && run.stderr.match(/denied wipe/g)!.length, 2, run.stderr)
  // agents without model: stand in the same way
  const plain = project(GUARDED.replaceAll('  model: "tin:2b"\n', '').replace('agent Judge { model: "tin:2b" }', 'agent Judge { }'))
  const r = plain.go(['run', 'main.tin', '--yes'])
  assert.doesNotMatch(r.stdout, /WIPE RAN/)
  assert.match(r.stderr, /denied wipe: the offline mock is standing in for agents with no model line/)
  // asked for by name, the mock is the program's own choice: --yes applies as before
  const named = project(GUARDED.replaceAll('"tin:2b"', '"mock"'))
  assert.match(named.go(['run', 'main.tin', '--yes']).stdout, /WIPE RAN/)
})

test('a stand-in is the mock in --trace and telemetry, marked on a tape, said by a replay, and said under a test summary', () => {
  const { d, go } = project()
  const traced = go(['run', 'main.tin', '--trace'], { OTEL_TRACES_EXPORTER: 'console' })
  assert.match(traced.stderr, /\[A\] turn 1 → mock/)
  assert.doesNotMatch(traced.stderr.replace(/^note: .*$/gm, ''), /tin-2b|cagataydev/)
  assert.match(traced.stderr, /tin\.mock/)
  const rec = go(['run', 'main.tin', '--record', 't.json'])
  assert.equal(rec.status, 0, rec.stderr)
  const tape = JSON.parse(readFileSync(join(d, 't.json'), 'utf8'))
  assert.ok(tape.model.length > 0 && tape.model.every((m: { standIn?: string }) => m.standIn === 'model: "tin:2b"'))
  const replay = go(['run', 'main.tin', '--replay', 't.json', '--yes'], { TIN_APPROVE: 'all' })
  assert.equal(replay.status, 0, replay.stderr)
  assert.equal(replay.stderr.match(/^note: this tape was recorded with the offline mock standing in for model: "tin:2b": its answers are not a model's, and no guarded call is approved\.$/gm)?.length, 1, replay.stderr)
  assert.doesNotMatch(replay.stdout, /WIPE RAN/)
  const tested = go(['test', 'main.tin'])
  assert.match(tested.stdout, /2 passed, 0 failed .*\nnote: the offline mock, not a model, answered in 1 test: a pass there says nothing about a model, and no guarded call was approved\n$/)
  assert.match(go(['test', 'main.tin', '--json']).stdout, /"type":"summary".*"standIn":1/)
  assert.match(go(['test']).stdout, /in 1 file .*\nnote: the offline mock, not a model, answered in 1 test/)
  assert.doesNotMatch(go(['test', 'main.tin', '--filter', 'plain']).stdout, /offline mock/)
})

test('no stand-in for a named model in a program that listens or holds a connection open, nor under serve', () => {
  const listens = project('agent A { model: "tin:2b" }\nfn main() {\n  match udpBind(0) {\n    Ok(s) => s.close()\n    Err(e) => print(e)\n  }\n  print(A("hi"))\n}\n')
  const r = listens.go(['run', 'main.tin'])
  assert.equal(r.status, 1, r.stdout)
  assert.doesNotMatch(r.stdout + r.stderr, /offline mock|^mock: /m)
})
