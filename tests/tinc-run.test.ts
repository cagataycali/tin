// The native tin's run flags (compiler/tinc.tin, compiler/taperun.tin): --record, --replay, --trace and --yes behave
// as tin run does, on the same tape format, and nothing the user writes is silently ignored. The tinc here is built
// natively and run on a PATH without node.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeAvailable } from '../src/native.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

type Ran = { status: number | null; stdout: string; stderr: string }
/** async: a server in this process may have to answer while it runs */
function sh(cmd: string, args: string[], cwd: string, env: Record<string, string>, input = ''): Promise<Ran> {
  return new Promise((done) => {
    const p = spawn(cmd, args, { cwd, env })
    let stdout = '', stderr = ''
    p.stdout.on('data', (b) => (stdout += b))
    p.stderr.on('data', (b) => (stderr += b))
    p.on('close', (status) => done({ status, stdout, stderr }))
    p.stdin.end(input)
  })
}
const both = async (args: string[], cwd: string, extra: Record<string, string> = {}, input = '') => {
  const t = nativeTinc()
  const env = { ...t.env, PWD: cwd, ...extra }
  const node = await sh(process.execPath, [tin, ...args], cwd, { ...env, PATH: process.env.PATH! }, input)
  const native = await sh(t.exe, args, cwd, env, input)
  return { node, native }
}

test('native tin run --replay: the tape-backed examples print what tin run prints, with no node on PATH', { skip }, async () => {
  const runs: string[][] = []
  const learn = join(root, 'examples/learn')
  for (const d of readdirSync(learn)) for (const f of readdirSync(join(learn, d))) {
    if (!f.endsWith('.tin')) continue
    const m = readFileSync(join(learn, d, f), 'utf8').match(/^\/\/ run: (.*--replay.*)/)
    // code: true agents need a JavaScript host (src/nojs-info.ts); fleet.tin's tools run at the same time under tin run only
    if (m && d !== '22-code-as-action' && d !== '26-fleet') runs.push([`examples/learn/${d}/${f}`, ...m[1].split(' ')])
  }
  for (const n of ['05-claude', '06-chat', 'hello-native', 'openai-latest', 'openai-tools']) runs.push([`examples/agents/${n}.tin`, '--replay', `tests/tapes/agents-${n}.json`])
  assert.ok(runs.length >= 15, String(runs.length))
  for (const r of runs) {
    // each host in its own empty directory: these programs write files (a coder agent's memory)
    const args = r.map((a) => (a.startsWith('--') ? a : join(root, a)))
    const t = nativeTinc()
    const [a, b] = [mkdtempSync(join(tmpdir(), 'tape-node-')), mkdtempSync(join(tmpdir(), 'tape-native-'))]
    const node = await sh(process.execPath, [tin, 'run', ...args], a, { ...t.env, PWD: a, PATH: process.env.PATH! })
    const native = await sh(t.exe, ['run', ...args], b, { ...t.env, PWD: b })
    assert.equal(native.status, node.status, `${r.join(' ')}: ${native.stderr}`)
    assert.equal(native.stdout, node.stdout, r.join(' '))
  }
})

const PROGRAM = `/// Roll a die. 😀 ünï
tool fn roll(sides: int): string => "{1 + int(random() * float(sides))} {"y".repeat(250)}"
agent A {
  model: "openai:test-model"
  system: "You roll dice — ünï 😀."
  tools: [roll]
  on text(t) { print("[{t}]") }
}
fn main() {
  print("hello {prompt("name? ").or("nobody")}")
  print(readLine().or("(none)"))
  print(readLine().or("(end)"))
  print(random())
  print(randomBytes(6).hex())
  print(unixMillis())
  print(fetch("URL/page"))
  print(fetch("URL/missing"))
  match http("GET", "URL/page", [("x-a", "1")], "".bytes()) {
    Ok(r) => {
      print("{r.status} {r.headers.getOr("x-b", "?")} {r.headers.getOr("set-cookie", "no cookie")}")
      print(r.text().or("?"))
    }
    Err(e) => print(e)
  }
  print(A("roll a d6"))
  print(A.try("again").isOk())
}
`

/** An OpenAI-compatible server on 127.0.0.1: one tool call, then the answer in four pieces. */
async function fakeModel() {
  const seen: string[] = []
  const srv = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      seen.push(req.url!)
      if (req.url === '/page') return res.writeHead(200, { 'content-type': 'text/plain', 'x-b': 'two', 'set-cookie': 'secret=1', 'openai-organization': 'org-x' }).end('page ünï 😀')
      if (req.url === '/missing') return res.writeHead(404).end('no')
      const last = JSON.parse(body).messages.at(-1)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`)
      if (last.role !== 'tool') {
        send({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'roll', arguments: '{"sides":6}' } }] } }] })
        send({ id: 'c1', model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })
      } else {
        for (const t of ['You rolled ', last.content, ' — ünï 😀 ', 'x']) send({ id: 'c2', model: 'm', choices: [{ index: 0, delta: { content: t } }] })
        send({ id: 'c2', model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 8 } })
      }
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok))
  return { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, seen, close: () => { srv.closeAllConnections(); srv.close() } }
}

test('native tin run --record writes the tape tin run writes; either host replays it, with no model and no network', { skip }, async () => {
  const s = await fakeModel()
  try {
    const d = mkdtempSync(join(tmpdir(), 'tinc-tape-'))
    writeFileSync(join(d, 'main.tin'), PROGRAM.replaceAll('URL', s.url))
    const env = { ...nativeTinc().env, PWD: d, OPENAI_BASE_URL: s.url + '/v1', OPENAI_API_KEY: 'sk-secret-key' }
    const node = await sh(process.execPath, [tin, 'run', 'main.tin', '--record', 'node.json', '--trace'], d, { ...env, PATH: process.env.PATH! }, 'Ada\n\n')
    assert.equal(node.status, 0, node.stderr)
    const native = await sh(nativeTinc().exe, ['run', 'main.tin', '--record', 'native.json', '--trace'], d, env, 'Ada\n\n')
    assert.equal(native.status, 0, native.stderr)
    const read = (f: string) => JSON.parse(readFileSync(join(d, f), 'utf8'))
    const a = read('node.json'), b = read('native.json')
    assert.deepEqual(Object.keys(b), Object.keys(a))
    assert.equal(b.model.length, 4)
    assert.deepEqual(b.input, a.input)
    assert.deepEqual(b.input, ['Ada', '', null])
    assert.equal(b.random.length, a.random.length)
    // the same bytes in the file as JSON.stringify(tape, null, 1)
    assert.equal(readFileSync(join(d, 'native.json'), 'utf8'), JSON.stringify(b, null, 1) + '\n')
    // no key, no cookie, no account id on either tape
    for (const f of ['node.json', 'native.json']) assert.doesNotMatch(readFileSync(join(d, f), 'utf8'), /sk-secret-key|secret=1|org-x/, f)
    // the first request is the same on both hosts, so is its key; the replies are the same shape
    assert.equal(b.model[0].key, a.model[0].key)
    assert.deepEqual(b.model[0].response.content, a.model[0].response.content)
    assert.deepEqual(b.model[1].pieces.length, a.model[1].pieces.length)
    const page = (t: { fetch: string[] }) => t.fetch.map((x) => (x.startsWith('{') ? { ...JSON.parse(x), headers: undefined } : x))
    assert.deepEqual(page(b), page(a))
    const lines = (e: string) => e.split('\n').filter((l) => l.startsWith('\x1b[2m')).map((l) => l.replace(/\d (y+)/, 'N $1'))
    assert.deepEqual(lines(native.stderr), lines(node.stderr))
    assert.match(native.stderr, /recorded 4 model call\(s\) to native\.json\n$/)

    const before = s.seen.length
    for (const tape of ['node.json', 'native.json']) {
      const { node: n, native: t } = await both(['run', 'main.tin', '--replay', tape, '--trace'], d)
      assert.equal(n.status, 0, `${tape}: ${n.stderr}`)
      assert.equal(t.status, 0, `${tape}: ${t.stderr}`)
      assert.equal(t.stdout, n.stdout, tape)
      assert.equal(t.stderr, n.stderr, tape)
    }
    assert.equal(s.seen.length, before, 'a replay sends nothing')
  } finally {
    s.close()
  }
})

test('native tin run --replay refuses as tin run does: a changed request, a tape that ran out, a tape it cannot read; no call goes out', { skip }, async () => {
  const s = await fakeModel()
  try {
    const d = mkdtempSync(join(tmpdir(), 'tinc-tape-'))
    writeFileSync(join(d, 'empty.json'), '{"version":1,"model":[],"fetch":[],"input":[],"random":[]}')
    writeFileSync(join(d, 'old.json'), '{"version":2,"model":[],"fetch":[],"input":[],"random":[]}')
    writeFileSync(join(d, 'junk.json'), 'not json')
    writeFileSync(join(d, 'failed.json'), '{"version":1,"model":[],"fetch":[],"input":[],"random":[]}')
    const programs: Record<string, string> = {
      'agent.tin': 'agent A { model: "openai:m" }\nfn main() { print(A("hi")) }\n',
      'dice.tin': 'fn main() {\n  print("before")\n  print(random())\n}\n',
      'net.tin': `fn main() { print(fetch("${s.url}/page")) }\n`,
      'http.tin': `fn main() {\n  match http("GET", "${s.url}/page", [], "".bytes()) {\n    Ok(r) => print(r.status)\n    Err(e) => print(e)\n  }\n}\n`,
      'bytes.tin': 'fn main() { print(randomBytes(4).hex()) }\n',
    }
    for (const [f, src] of Object.entries(programs)) writeFileSync(join(d, f), src)
    for (const f of Object.keys(programs)) {
      const { node, native } = await both(['run', f, '--replay', 'empty.json'], d, { OPENAI_BASE_URL: s.url + '/v1' })
      assert.equal(native.status, 1, `${f}: ${native.stderr}`)
      assert.equal(node.status, 1, f)
      assert.equal(native.stdout, node.stdout, f)
      assert.equal(native.stderr, node.stderr, f)
    }
    for (const tape of ['junk.json', 'missing.json']) {
      const { node, native } = await both(['run', 'dice.tin', '--replay', tape], d)
      assert.deepEqual([native.status, native.stderr, native.stdout], [node.status, node.stderr, ''], tape)
      assert.equal(native.status, 2)
    }
    const old = await both(['run', 'dice.tin', '--replay', 'old.json'], d)
    assert.equal(old.native.status, 1)
    assert.match(old.native.stderr, /unsupported tape version 2/)
    assert.equal(s.seen.length, 0, 'nothing was sent')
  } finally {
    s.close()
  }
})

test('native tin run: an unknown or unsupported flag stops before anything runs; --yes approves as tin run does, nothing else does', { skip }, async () => {
  const d = mkdtempSync(join(tmpdir(), 'tinc-flags-'))
  writeFileSync(join(d, 'main.tin'), 'guarded tool fn wipe(path: string): string => "wiped {path}"\nagent B {\n  model: "mock"\n  tools: [wipe]\n}\nfn main() {\n  print(B("wipe \\"/x\\""))\n  print(approve wipe("/y"))\n  print(args())\n  print("[{env("TIN_APPROVE")}]")\n}\n')
  for (const [args, env] of [[[], {}], [['--yes'], {}], [['--trace'], {}], [['--', '--yes'], {}], [['a', '--yes', 'b', '--', '--trace'], {}], [[], { TIN_APPROVE: 'wipe' }], [[], { TIN_APPROVE: 'all' }], [[], { TIN_APPROVE: 'none' }]] as [string[], Record<string, string>][]) {
    // "y" on a pipe approves nothing: only a person at a terminal does
    const { node, native } = await both(['run', 'main.tin', ...args], d, env, 'y\ny\n')
    assert.deepEqual([native.status, native.stdout, native.stderr], [node.status, node.stdout, node.stderr], args.join(' ') + JSON.stringify(env))
  }
  // the build kept in the run cache by --yes answers only runs that say --yes: the next run asks (and is denied) again
  const denied = /denied wipe: nobody to ask/
  const t = nativeTinc()
  const run = (args: string[]) => sh(t.exe, args, d, { ...t.env, PWD: d }, 'y\ny\n')
  for (const round of [1, 2]) {
    const yes = await run(['run', 'main.tin', '--yes'])
    assert.match(yes.stdout, /wiped \/x[^]*wiped \/y/, `round ${round}`)
    assert.doesNotMatch(yes.stderr, denied)
    for (const args of [['run', 'main.tin'], ['run', 'main.tin', '--', '--yes'], ['run', '--', '--yes'], ['run', 'main.tin', '--trace']]) {
      const no = await run(args)
      assert.doesNotMatch(no.stdout, /wiped/, args.join(' '))
      assert.match(no.stderr, denied, args.join(' '))
    }
  }
  // --yes is for running: a build that carried it would approve for whoever runs the file
  for (const args of [['build', 'main.tin', '--yes'], ['build', 'main.tin', '--native', '--yes', '-o', 'app'], ['build', 'main.tin', '--target', 'wasi', '--yes']]) {
    const r = await run(args)
    assert.equal(r.status, 2, args.join(' '))
    assert.match(r.stderr, /--yes does not apply/)
  }
  assert.ok(!existsSync(join(d, 'app')) && !existsSync(join(d, 'main.wasm')))
  for (const flag of ['--yse', '--record=x', '--bogus']) {
    const { node, native } = await both(['run', 'main.tin', flag], d)
    assert.equal(native.status, 2)
    assert.deepEqual([native.stderr.replace(/tinc/g, 'tin'), native.stdout], [node.stderr, ''], flag)
  }
  // --mic and --speaker take a value (a voice program's audio files, src/wasi-voice.ts); --console is the Node tin's
  for (const [flag, status] of [['--console', 3], ['--mic', 2], ['--speaker', 2], ['--frozen', 2], ['--json', 2], ['-x', 2], ['--record', 2], ['--replay', 2]] as [string, number][]) {
    const r = await sh(nativeTinc().exe, ['run', 'main.tin', flag], d, { ...nativeTinc().env, PWD: d })
    assert.equal(r.status, status, `${flag}: ${r.stderr}`)
    assert.equal(r.stdout, '', flag)
  }
  writeFileSync(join(d, 'x.tin'), 'fn main() {print(1)}\n')
  for (const args of [['fmt', 'x.tin', '--chek'], ['check', 'x.tin', '--yes'], ['caps', 'x.tin', '--jsn'], ['build', 'x.tin', '--watch'], ['fmt', 'x.tin', '--watch'], ['tools', 'x.tin', '--json']]) {
    const r = await sh(nativeTinc().exe, args, d, { ...nativeTinc().env, PWD: d })
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`)
    assert.equal(r.stdout, '')
  }
  assert.equal(readFileSync(join(d, 'x.tin'), 'utf8'), 'fn main() {print(1)}\n', 'a mistyped --check rewrites nothing')
  // a program with no main is not run (tin run says the same)
  writeFileSync(join(d, 'agents.tin'), 'agent A { model: "mock" }\n')
  const { node, native } = await both(['run', 'agents.tin'], d)
  assert.deepEqual([native.status, native.stderr.replace(/^tinc: /, '')], [node.status, node.stderr])
})

test('native tin run: model: "mock" in a comment or a string does not leave the model providers out of the build', { skip }, async () => {
  // the agent template says "change `model: \"mock\"` to ..." in a comment; counted as text, it made the build mock-only
  const d = mkdtempSync(join(tmpdir(), 'tinc-mockcount-'))
  writeFileSync(join(d, 'main.tin'), '// to run offline, change `model: "mock"` back\nagent A {\n  model: "openai:gpt-6.3-astra"\n  system: "if unsure, say model: \\"mock\\""\n}\nfn main() { print(A.try("hi")) }\n')
  const { node, native } = await both(['run', 'main.tin'], d, { OPENAI_API_KEY: '', OPENAI_BASE_URL: 'http://127.0.0.1:9' })
  assert.doesNotMatch(native.stdout + native.stderr, /no model provider/, native.stdout + native.stderr)
  assert.deepEqual([native.status, native.stdout], [node.status, node.stdout])
})

// A linker normally creates the output before it is executable. Model an interrupted
// link deterministically, so this test needs neither a race nor a particular linker.
test('native tin run never exposes a partial executable, and retries a failed link', { skip }, async (testCase) => {
  const t = nativeTinc()
  const cwd = mkdtempSync(join(tmpdir(), 'tin-run-cache-'))
  testCase.after(() => rmSync(cwd, { recursive: true, force: true }))
  const cache = join(cwd, 'cache')
  const cc = join(cwd, 'cc-wrapper')
  const env = { ...t.env, PWD: cwd, CC: cc, TIN_CACHE: cache }
  writeFileSync(join(cwd, 'hello.tin'), 'fn main() { print("linked") }\n')
  writeFileSync(cc, `#!/bin/sh
if [ "$1" = -o ] && [ "$BREAK_LINK" = yes ]; then
  echo unfinished > "$2"
  echo "test link interrupted" >&2
  exit 1
fi
exec cc "$@"
`, { mode: 0o755 })
  const args = ['run', 'hello.tin']
  const failed = await sh(t.exe, args, cwd, { ...env, BREAK_LINK: 'yes' })
  assert.equal(failed.status, 1, failed.stderr)
  assert.match(failed.stderr, /test link interrupted/)
  assert.deepEqual(readdirSync(join(cache, 'run')), [], 'failed link left an executable in the cache')
  const runs = await Promise.all([sh(t.exe, args, cwd, env), sh(t.exe, args, cwd, env)])
  for (const run of runs) {
    assert.equal(run.status, 0, run.stderr)
    assert.equal(run.stdout, 'linked\n')
  }
  assert.equal(readdirSync(join(cache, 'run')).length, 1)
  const hit = await sh(t.exe, args, cwd, { ...env, BREAK_LINK: 'yes' })
  assert.equal(hit.status, 0, hit.stderr)
  assert.equal(hit.stdout, 'linked\n')
})
