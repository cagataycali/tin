// The Tin model in the native tin (compiler/model.tin): tin model as the Node tin prints it, an agent that wants the
// Tin model starts it (a stand-in mlx_lm.server here) or answers with the offline mock and the same note, and the
// refusals. No node on the native PATH; the real model of this machine is never started (an empty HOME and hub).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { TIN_BUILDS } from '../src/local-model.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'
const appleSilicon = process.platform === 'darwin' && process.arch === 'arm64'

const portBusy = () => new Promise<boolean>((ok) => {
  const s = createServer()
  s.once('error', () => ok(true))
  s.listen(8431, '127.0.0.1', () => s.close(() => ok(false)))
})

/** A program directory and an environment with nothing of this machine's: its own HOME and an empty model hub. */
function sandbox() {
  const d = mkdtempSync(join(tmpdir(), 'tin-model-'))
  const home = mkdtempSync(join(tmpdir(), 'tin-model-home-'))
  const hub = mkdtempSync(join(tmpdir(), 'tin-model-hub-'))
  const t = nativeTinc()
  // NODE_TEST_CONTEXT: nothing looks at port 8431 unless a test says so (another test run may have a stand-in there)
  const env: Record<string, string> = { ...t.env, HOME: home, HF_HUB_CACHE: hub, PWD: d, TINC_AS: 'tin', NODE_TEST_CONTEXT: '1' }
  const node = (args: string[], extra: Record<string, string> = {}) => spawnSync(process.execPath, [tin, ...args], { cwd: d, encoding: 'utf8', env: { ...env, PATH: `${dirname(process.execPath)}:${env.PATH}`, ...extra }, timeout: 120_000 })
  const native = (args: string[], extra: Record<string, string> = {}) => spawnSync(t.exe, args, { cwd: d, encoding: 'utf8', env: { ...env, ...extra }, timeout: 120_000 })
  return { d, home, hub, env, node, native }
}

const download = (hub: string, repo: string) => {
  const snap = join(hub, `models--${repo.replace('/', '--')}`, 'snapshots', 'abc')
  mkdirSync(snap, { recursive: true })
  writeFileSync(join(snap, 'config.json'), '{"text_config":{"max_position_embeddings":262144}}')
}

const PROGRAM = 'agent A { model: "tin:2b" }\nagent B { model: "tin:2b" }\nfn main() {\n  print(A("hello"))\n  print(B("again"))\n}\ntest "t" { assert(A("hi").startsWith("mock:")) }\n'

test('the native tin knows the same builds as the Node tin', () => {
  const src = readFileSync(join(root, 'compiler/model.tin'), 'utf8')
  for (const [size, repo] of Object.entries(TIN_BUILDS)) assert.ok(src.includes(`"${size}" => "${repo}"`), `${size} => ${repo}`)
})

test('native tin run and tin test: a model: "tin:2b" that cannot run answers with the mock and the same note as tin', { skip }, async (t) => {
  if (await portBusy()) return t.skip('a model server is running on 127.0.0.1:8431')
  const s = sandbox()
  writeFileSync(join(s.d, 'main.tin'), PROGRAM)
  const [a, b] = [s.node(['run', 'main.tin']), s.native(['run', 'main.tin'])]
  assert.equal(b.status, 0, b.stderr)
  assert.deepEqual([b.status, b.stdout, b.stderr], [a.status, a.stdout, a.stderr])
  assert.equal(b.stderr.match(/answers with the offline mock/g)?.length, 1, b.stderr)
  const tested = s.native(['test', 'main.tin'])
  assert.equal(tested.status, 0, tested.stdout + tested.stderr)
  assert.match(tested.stderr, /so model: "tin:2b" answers with the offline mock/)
  // TIN_MODEL names it for agents without model:
  writeFileSync(join(s.d, 'env.tin'), 'agent A { }\nfn main() { print(A("hello")) }\n')
  const [c, e] = [s.node(['run', 'env.tin'], { TIN_MODEL: 'tin:2b' }), s.native(['run', 'env.tin'], { TIN_MODEL: 'tin:2b' })]
  assert.deepEqual([e.status, e.stdout, e.stderr], [c.status, c.stdout, c.stderr])
  // no model: at all, as before: its note, and a recording of it replays on both hosts
  const [f, g] = [s.node(['run', 'env.tin']), s.native(['run', 'env.tin', '--record', 'tape.json'])]
  assert.equal(g.stdout, f.stdout, g.stderr)
  assert.match(g.stderr, /agents without model: answer with the offline mock[^]*recorded 1 model call\(s\)/)
  for (const r of [s.node(['run', 'env.tin', '--replay', 'tape.json']), s.native(['run', 'env.tin', '--replay', 'tape.json'])]) assert.deepEqual([r.status, r.stdout, r.stderr], [0, f.stdout, 'note: this tape was recorded with the offline mock standing in for agents with no model line: its answers are not a model\'s, and no guarded call is approved.\n'])
})

test('native tin: the mock never stands in when a server or build is named, for another provider, a chain, or a built program', { skip }, async (t) => {
  if (await portBusy()) return t.skip('a model server is running on 127.0.0.1:8431')
  const s = sandbox()
  writeFileSync(join(s.d, 'main.tin'), PROGRAM)
  writeFileSync(join(s.d, 'chain.tin'), 'agent A { model: "tin:2b | tin:0.8b" }\nfn main() { print(A("hi")) }\n')
  writeFileSync(join(s.d, 'size.tin'), 'agent A { model: "tin:9b" }\nfn main() { print(A("hi")) }\n')
  writeFileSync(join(s.d, 'other.tin'), 'agent A { model: "openai:gpt-x" }\nfn main() { print(A("hi")) }\n')
  const cases: [string[], Record<string, string>][] = [
    [['run', 'main.tin'], { TIN_LOCAL_URL: 'http://127.0.0.1:9/v1' }],
    [['run', 'main.tin'], { TIN_LOCAL_MODEL: '/no/such/build', NODE_TEST_CONTEXT: '1' }],
    [['run', 'chain.tin'], { NODE_TEST_CONTEXT: '1' }],
    [['run', 'size.tin'], { NODE_TEST_CONTEXT: '1' }],
    [['run', 'other.tin'], { OPENAI_BASE_URL: 'http://127.0.0.1:9/v1' }],
    [['test', 'main.tin'], { TIN_LOCAL_URL: 'http://127.0.0.1:9/v1' }],
  ]
  for (const [args, env] of cases) {
    const r = s.native(args, env)
    assert.equal(r.status, 1, `${args.join(' ')} ${JSON.stringify(env)}: ${r.stdout}${r.stderr}`)
    assert.doesNotMatch(r.stdout + r.stderr, /offline mock|^mock: /m, args.join(' '))
  }
  // an executable built to ship: no stand-in
  assert.equal(s.native(['build', 'main.tin', '--native', '-o', 'app']).status, 0)
  const app = spawnSync(join(s.d, 'app'), [], { cwd: s.d, encoding: 'utf8', env: s.env, timeout: 60_000 })
  assert.equal(app.status, 1, app.stdout)
  assert.doesNotMatch(app.stdout + app.stderr, /offline mock|^mock: /m)
})

test('native tin: the coder template (tin new coder) compiles and runs with run, --record and --replay, as tin runs it', { skip }, async (t) => {
  if (await portBusy()) return t.skip('a model server is running on 127.0.0.1:8431')
  const s = sandbox()
  assert.equal(s.native(['new', 'coder', '--template', 'coder']).status, 0)
  const t0 = nativeTinc()
  const go = (args: string[], node = false) => spawnSync(node ? process.execPath : t0.exe, [...(node ? [tin] : []), 'run', 'coder/main.tin', ...args], { cwd: s.d, encoding: 'utf8', input: 'hello\n', env: { ...s.env, ...(node ? { PATH: `${dirname(process.execPath)}:${s.env.PATH}` } : {}) }, timeout: 120_000 })
  const want = go([], true)
  for (const args of [[], ['--record', 't.json'], ['--trace', '--yes']]) {
    const got = go(args)
    assert.equal(got.status, 0, `${args.join(' ')}: ${got.stderr}`)
    assert.equal(got.stdout, want.stdout, args.join(' '))
  }
  const replayed = go(['--replay', 't.json'])
  assert.equal(replayed.status, 0, replayed.stderr)
  assert.match(replayed.stderr, /^note: this tape was recorded with the offline mock standing in for model: "tin:2b"/)
})

/** A stand-in mlx_lm.server: Chat Completions on --port, and the arguments it was started with in a file. */
const FAKE = (log: string) => `#!/usr/bin/env python3
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
open(${JSON.stringify(log)}, 'w').write(json.dumps(sys.argv[1:]))
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b'{"data":[]}')
    def do_POST(self):
        self.rfile.read(int(self.headers.get('content-length', 0)))
        self.send_response(200); self.send_header('content-type', 'text/event-stream'); self.end_headers()
        for o in [{"choices":[{"index":0,"delta":{"content":"from the local model"}}]}, {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}]:
            self.wfile.write(('data: ' + json.dumps(o) + '\\n\\n').encode())
        self.wfile.write(b'data: [DONE]\\n\\n')
HTTPServer(('127.0.0.1', int(sys.argv[sys.argv.index('--port') + 1])), H).serve_forever()
`

test('native tin starts the Tin model on an Apple-silicon Mac as tin does: on demand, left running, tin model ls / stop / serve', { skip: skip || (!appleSilicon && 'the Tin model starts on Apple-silicon Macs') }, async (t) => {
  if (await portBusy()) return t.skip('a model server is running on 127.0.0.1:8431')
  const s = sandbox()
  const bin = mkdtempSync(join(tmpdir(), 'tin-fake-mlx-'))
  const argsFile = join(bin, 'args.json')
  writeFileSync(join(bin, 'mlx_lm.server'), FAKE(argsFile))
  chmodSync(join(bin, 'mlx_lm.server'), 0o755)
  const path = { PATH: `${bin}:${s.env.PATH}`, TIN_MODEL_WAIT_MS: '30000', NODE_TEST_CONTEXT: '' }
  writeFileSync(join(s.d, 'main.tin'), 'agent A { model: "tin:2b" }\nfn main() { print(A("hello")) }\n')
  const same = (args: string[]) => {
    const [a, b] = [s.node(args, path), s.native(args, path)]
    assert.deepEqual([b.status, b.stdout, b.stderr], [a.status, a.stdout, a.stderr], args.join(' '))
    return b
  }
  try {
    same(['model', 'ls'])
    same(['model', 'stop'])
    same(['model', 'pull', 'tin:9b'])
    same(['model', 'nonsense'])
    download(s.hub, TIN_BUILDS['2b'])
    const run = s.native(['run', 'main.tin'], path)
    assert.equal(run.stdout, 'from the local model\n', run.stderr)
    assert.match(run.stderr, /starting the Tin model \(cagataydev\/tin-2b-v3-4bit\)/)
    assert.deepEqual(JSON.parse(readFileSync(argsFile, 'utf8')), ['--model', 'cagataydev/tin-2b-v3-4bit', '--host', '127.0.0.1', '--port', '8431', '--chat-template-args', '{"enable_thinking":false}', '--max-tokens', '262144'])
    assert.ok(existsSync(join(s.home, '.tin/models/server.pid')))
    // left running: the next run, and a test, use it without starting another
    const again = s.native(['run', 'main.tin'], path)
    assert.deepEqual([again.stdout, again.stderr], ['from the local model\n', ''])
    same(['model', 'ls'])
    assert.match(s.native(['model', 'stop'], path).stdout, /^stopped the Tin model server \(pid \d+\)\n$/)
    for (let i = 0; i < 50 && (await portBusy()); i++) await new Promise((r) => setTimeout(r, 100))
    assert.equal(await portBusy(), false, 'tin model stop ends the server')
    const served = s.native(['model', 'serve'], path)
    assert.equal(served.status, 0, served.stderr)
    assert.match(served.stdout, /the Tin model is ready at http:\/\/127\.0\.0\.1:8431\/v1\n$/)
  } finally {
    s.native(['model', 'stop'], path)
  }
})

// mlx_lm.server stops at 512 tokens unless it is started with --max-tokens, which an older tin did not do, and a server
// is left running: both hosts say so, once, until it is restarted.
test('a server tin started without the model\'s output limit is named, with the way to restart it', { skip: skip || (!appleSilicon && 'the Tin model starts on Apple-silicon Macs') }, async (t) => {
  if (await portBusy()) return t.skip('a model server is running on 127.0.0.1:8431')
  const s = sandbox()
  const bin = mkdtempSync(join(tmpdir(), 'tin-fake-mlx-'))
  const argsFile = join(bin, 'args.json')
  writeFileSync(join(bin, 'mlx_lm.server'), FAKE(argsFile))
  chmodSync(join(bin, 'mlx_lm.server'), 0o755)
  const path = { PATH: `${bin}:${s.env.PATH}`, TIN_MODEL_WAIT_MS: '30000', NODE_TEST_CONTEXT: '' }
  download(s.hub, TIN_BUILDS['2b'])
  writeFileSync(join(s.d, 'main.tin'), 'agent A { model: "tin:2b" }\nfn main() {\n  print(A("one"))\n  print(A("two"))\n}\n')
  // what an older tin left behind: its own server, in its pid file, started with no limit
  const old = spawn(join(bin, 'mlx_lm.server'), ['--model', TIN_BUILDS['2b'], '--host', '127.0.0.1', '--port', '8431'], { stdio: 'ignore', detached: true })
  try {
    mkdirSync(join(s.home, '.tin/models'), { recursive: true })
    writeFileSync(join(s.home, '.tin/models/server.pid'), String(old.pid))
    for (let i = 0; i < 100 && !(await portBusy()); i++) await new Promise((r) => setTimeout(r, 100))
    const note = new RegExp(`^note: the Tin model server already running \\(pid ${old.pid}\\) was started without the model's output limit and stops replies at 512 tokens\\. Restart it: tin model stop[^\\n]*\\n$`)
    for (const host of [s.node, s.native]) {
      const run = host(['run', 'main.tin'], path)
      assert.equal(run.stdout, 'from the local model\nfrom the local model\n', run.stderr)
      assert.match(run.stderr, note)
    }
    // restarted: it has the limit, and nothing is said
    assert.equal(s.native(['model', 'stop'], path).status, 0)
    for (let i = 0; i < 50 && (await portBusy()); i++) await new Promise((r) => setTimeout(r, 100))
    for (const host of [s.node, s.native]) {
      const run = host(['run', 'main.tin'], path)
      assert.equal(run.stdout, 'from the local model\nfrom the local model\n', run.stderr)
      assert.doesNotMatch(run.stderr, /output limit/)
    }
    assert.ok(JSON.parse(readFileSync(argsFile, 'utf8')).join(' ').endsWith('--max-tokens 262144'))
  } finally {
    s.native(['model', 'stop'], path)
    try {
      process.kill(-old.pid!, 'SIGKILL')
    } catch {}
  }
})

// The limit is read from the build's files, so tin fetches a build that is not there before it starts the server. What
// the download says is not the program's output.
test('a build that is not there is downloaded before the server starts, and says nothing on stdout', { skip: skip || (!appleSilicon && 'the Tin model starts on Apple-silicon Macs') }, async (t) => {
  if (await portBusy()) return t.skip('a model server is running on 127.0.0.1:8431')
  const bin = mkdtempSync(join(tmpdir(), 'tin-fake-mlx-'))
  const argsFile = join(bin, 'args.json')
  writeFileSync(join(bin, 'mlx_lm.server'), FAKE(argsFile))
  chmodSync(join(bin, 'mlx_lm.server'), 0o755)
  // a stand-in python3 for the download: it writes the build's config.json, and prints what it is asked to print
  writeFileSync(join(bin, 'python3'), `#!/bin/sh
case "$1" in
  -c) mkdir -p "$HF_HUB_CACHE/models--cagataydev--tin-2b-v3-4bit/snapshots/abc"
      printf '{"text_config":{"max_position_embeddings":4321}}' > "$HF_HUB_CACHE/models--cagataydev--tin-2b-v3-4bit/snapshots/abc/config.json"
      case "$2" in *"print(d("*) echo /where/it/is ;; esac ;;
  *) exec /usr/bin/python3 "$@" ;;
esac
`)
  chmodSync(join(bin, 'python3'), 0o755)
  // a sandbox with an empty hub for each host
  for (const which of ['node', 'native'] as const) {
    const s = sandbox()
    const path = { PATH: `${bin}:${s.env.PATH}`, TIN_MODEL_WAIT_MS: '30000', NODE_TEST_CONTEXT: '' }
    try {
      const served = s[which](['model', 'serve'], path)
      assert.equal(served.status, 0, served.stderr)
      assert.doesNotMatch(served.stdout, /where\/it\/is/)
      assert.ok(JSON.parse(readFileSync(argsFile, 'utf8')).join(' ').endsWith('--max-tokens 4321'))
      assert.match(s[which](['model', 'pull'], path).stdout, /where\/it\/is/)
    } finally {
      s.native(['model', 'stop'], path)
      for (let i = 0; i < 50 && (await portBusy()); i++) await new Promise((r) => setTimeout(r, 100))
    }
  }
})

/** A stand-in uv that records its arguments, one run per line, and fails the way a wrong mlx-lm or Python does. */
const BROKEN_UV = (log: string, says: string) => `#!/bin/sh
printf '%s ' "$@" >> ${JSON.stringify(log)}
echo >> ${JSON.stringify(log)}
case "$*" in *" python -c "*) exit 0 ;; esac
echo ${JSON.stringify(says)} >&2
exit 1
`
const PINNED = 'run --quiet --no-project --python 3.12 --with mlx-lm>=0.32.2'

// newcomer report 2026-11-28: with only the system Python 3.9, uv resolved mlx-lm 0.29.1, which cannot load the model,
// and the suggested fix was to download the model again
test('tin model asks uv for a Python and an mlx-lm that can load the model, and names the cause when it cannot', { skip: skip || (!appleSilicon && 'the Tin model starts on Apple-silicon Macs') }, async (t) => {
  if (await portBusy()) return t.skip('a model server is running on 127.0.0.1:8431')
  const s = sandbox()
  const bin = mkdtempSync(join(tmpdir(), 'tin-fake-uv-'))
  const log = join(bin, 'args.txt')
  const uv = (says: string) => {
    writeFileSync(join(bin, 'uv'), BROKEN_UV(log, says))
    chmodSync(join(bin, 'uv'), 0o755)
  }
  const env = (extra: Record<string, string> = {}) => ({ PATH: `${bin}:${s.env.PATH}`, TIN_MODEL_WAIT_MS: '30000', NODE_TEST_CONTEXT: '', ...extra })
  const asked = () => {
    const lines = readFileSync(log, 'utf8').trim().split('\n')
    writeFileSync(log, '')
    return lines
  }
  download(s.hub, TIN_BUILDS['2b'])
  for (const host of [s.node, s.native]) {
    writeFileSync(log, '')
    uv('ValueError: Model type qwen3_5 not supported.')
    const old = host(['model', 'serve'], env())
    assert.equal(old.status, 1, old.stdout)
    assert.ok(asked()[0].startsWith(`${PINNED} mlx_lm.server --model cagataydev/tin-2b-v3-4bit `))
    assert.match(old.stderr, /last log line: ValueError: Model type qwen3_5 not supported\./)
    assert.match(old.stderr, /fix: the mlx-lm that ran is too old for this model/)
    assert.doesNotMatch(old.stderr, /fix: tin model pull/)
    // the person's own choice of Python or mlx-lm stands, and the message says it is what to undo
    const chosen = host(['model', 'serve'], env({ UV_PYTHON: '3.9', TIN_MLX_LM: 'mlx-lm==0.29.1' }))
    assert.ok(asked()[0].startsWith('run --quiet --no-project --with mlx-lm==0.29.1 mlx_lm.server '))
    assert.match(chosen.stderr, /unset UV_PYTHON and TIN_MLX_LM/)
    // no such Python to be had
    uv('error: No interpreter found for Python 3.12 in managed installations or search path')
    assert.match(host(['model', 'serve'], env()).stderr, /fix: uv python install 3\.12/)
    asked()
    // something else, with the model there: the log is where to look, not a second download
    uv('OSError: [Errno 48] Address already in use')
    const other = host(['model', 'serve'], env())
    assert.match(other.stderr, /fix: read .*server\.log/)
    assert.doesNotMatch(other.stderr, /fix: tin model pull/)
    asked()
    // not downloaded: pull is the fix
    const missing = host(['model', 'serve', 'tin:4b'], env())
    assert.match(missing.stderr, /fix: tin model pull tin:4b/)
    asked()
    // pull runs in the same environment
    const pulled = host(['model', 'pull', 'tin:0.8b'], env())
    assert.equal(pulled.status, 0, pulled.stderr)
    assert.ok(asked()[0].startsWith(`${PINNED} python -c `))
    host(['model', 'stop'], env())
  }
})

// newcomer report 2026-11-28: on Linux the start page's `tin model pull` ended in "install uv", which cannot help
test('tin model pull says the Tin model needs Apple silicon, and what to use instead', { skip }, async () => {
  const s = sandbox()
  const bin = mkdtempSync(join(tmpdir(), 'tin-fake-uname-'))
  writeFileSync(join(bin, 'uname'), '#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; *) exec /usr/bin/uname "$@" ;; esac\n')
  chmodSync(join(bin, 'uname'), 0o755)
  const said = /^tin model pull: the Tin model's builds are for MLX, which needs a Mac with Apple silicon \(this is linux-x64\): there is nothing to download for this machine\.\n  instead: set TIN_LOCAL_URL=.*"ollama:<name>".*"openai:gpt-5\.1".*\n$/
  const native = s.native(['model', 'pull', 'tin:2b'], { PATH: `${bin}:${s.env.PATH}` })
  assert.equal(native.status, 1, native.stdout)
  assert.match(native.stderr, said)
  const { modelCommand } = await import('../src/local-model-node.ts')
  const errors: string[] = []
  const was = console.error
  console.error = (m: string) => void errors.push(m + '\n')
  try {
    assert.equal(await modelCommand(['pull', 'tin:2b'], () => undefined, 'linux', 'x64'), 1)
  } finally {
    console.error = was
  }
  assert.equal(errors.join(''), native.stderr)
})

// While the offline mock stands in: the same refusals and the same words from both hosts (tests/tin-model-fallback.test.ts
// has the Node tin's own rules).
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
const times = (s: string) => s.replace(/\([0-9.]+ ms\)/g, '(T ms)').replace(/"ms":[0-9.]+/g, '"ms":T')

test('native tin: while the mock stands in nothing guarded runs, and trace, tapes and test summaries say mock, as under tin', { skip }, async (t) => {
  if (await portBusy()) return t.skip('a model server is running on 127.0.0.1:8431')
  const s = sandbox()
  writeFileSync(join(s.d, 'main.tin'), GUARDED)
  writeFileSync(join(s.d, 'plain.tin'), GUARDED.replaceAll('  model: "tin:2b"\n', '').replace('agent Judge { model: "tin:2b" }', 'agent Judge { }'))
  writeFileSync(join(s.d, 'named.tin'), GUARDED.replaceAll('"tin:2b"', '"mock"'))
  const guard = { NODE_TEST_CONTEXT: '1' }
  const same = (args: string[], extra: Record<string, string> = {}) => {
    const [a, b] = [s.node(args, { ...guard, ...extra }), s.native(args, { ...guard, ...extra })]
    assert.deepEqual([b.status, times(b.stdout), b.stderr], [a.status, times(a.stdout), a.stderr], `${args.join(' ')} ${JSON.stringify(extra)}`)
    return b
  }
  for (const [file, extra] of [['main.tin', {}], ['plain.tin', {}]] as [string, Record<string, string>][]) {
    for (const [args, env] of [[['--yes'], {}], [[], { TIN_APPROVE: 'all' }], [[], { TIN_APPROVE: 'wipe' }], [[], {}]] as [string[], Record<string, string>][]) {
      const r = same(['run', file, ...args], { ...extra, ...env })
      assert.equal(r.status, 0, r.stderr)
      assert.doesNotMatch(r.stdout, /WIPE RAN|^wiped/m, `${file} ${args} ${JSON.stringify(env)}`)
      assert.equal(r.stderr.match(/^denied wipe: the offline mock is standing in for /gm)?.length, 2, r.stderr)
    }
    same(['test', file, '--yes'], { TIN_APPROVE: 'all' })
    assert.match(same(['test', file]).stdout, /note: the offline mock, not a model, answered in 1 test: .*no guarded call was approved\n$/)
    same(['test', file, '--json'])
    same(['test', file, '--filter', 'plain'])
  }
  same(['test'])
  // asked for by name, the mock is the program's own choice
  assert.match(same(['run', 'named.tin', '--yes']).stdout, /WIPE RAN/)
  const traced = same(['run', 'main.tin', '--trace'])
  assert.match(traced.stderr, /\[A\] turn 1 → mock/)
  const otel = s.native(['run', 'main.tin'], { ...guard, OTEL_TRACES_EXPORTER: 'console' })
  assert.match(otel.stderr, /tin\.mock/)
  assert.match(otel.stderr, /tin\.stand_in/)
  for (const [file, host] of [['main.tin', 'native'], ['plain.tin', 'native'], ['main.tin', 'node']] as const) {
    const tape = `${host}-${file}.json`
    const rec = (host === 'native' ? s.native : s.node)(['run', file, '--record', tape], guard)
    assert.equal(rec.status, 0, rec.stderr)
    const model = JSON.parse(readFileSync(join(s.d, tape), 'utf8')).model as { standIn?: string }[]
    assert.ok(model.length > 1 && model.every((m) => m.standIn === (file === 'main.tin' ? 'model: "tin:2b"' : 'agents with no model line')), `${tape} ${JSON.stringify(model.map((m) => m.standIn))}`)
    const replay = same(['run', file, '--replay', tape, '--yes'], { TIN_APPROVE: 'all' })
    assert.equal(replay.status, 0, replay.stderr)
    assert.equal(replay.stderr.match(/^note: this tape was recorded with the offline mock standing in for /gm)?.length, 1, replay.stderr)
    assert.doesNotMatch(replay.stdout, /WIPE RAN/)
  }
  // a program that holds a connection open gets no stand-in for the model it names
  writeFileSync(join(s.d, 'held.tin'), 'agent A { model: "tin:2b" }\nfn main() {\n  match udpBind(0) {\n    Ok(s) => s.close()\n    Err(e) => print(e)\n  }\n  print(A("hi"))\n}\n')
  for (const r of [s.node(['run', 'held.tin'], guard), s.native(['run', 'held.tin'], guard)]) {
    assert.equal(r.status, 1, r.stdout)
    assert.doesNotMatch(r.stdout + r.stderr, /offline mock|^mock: /m)
  }
})
