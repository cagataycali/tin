// One approval question at a time (the host never has two questions open, so an answer can only be about the one in
// front of the person), and the question shows the arguments the tool will run with: the decoded ones, not the
// model's raw input.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import { createHandler } from '../src/serve.ts'
import { nativeAvailable } from '../src/native.ts'
import { inTurn, shownText } from '../src/approve-policy.ts'
import type { Block, Chat, ChatRequest, ModelResolver } from '../src/models.ts'
import { lines } from './helpers.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const tin = join(root, 'bin/tin')
const tick = () => new Promise((r) => setTimeout(r, 5))

/** An approver that answers a few milliseconds later and remembers how many questions were open at once. */
function person(answer: (tool: string, input: any) => boolean = () => true) {
  const p = {
    open: 0,
    most: 0,
    asked: [] as [string, any][],
    approve: async (tool: string, input: unknown) => {
      p.asked.push([tool, input])
      p.most = Math.max(p.most, ++p.open)
      await tick()
      p.open--
      return answer(tool, input)
    },
  }
  return p
}

const calls = (...uses: [string, unknown][]): ModelResolver => {
  let n = 0
  const chat: Chat = (req: ChatRequest) => {
    const last = req.messages[req.messages.length - 1].content
    if (last.some((b) => b.type === 'tool_result')) {
      const said = last.map((b) => (b.type === 'tool_result' ? b.text : '')).join('; ')
      return { content: [{ type: 'text', text: said }], stop: 'end', inputTokens: 1, outputTokens: 1 }
    }
    const content: Block[] = uses.map(([name, input]) => ({ type: 'tool_use', id: `c${++n}`, name, input }))
    return { content, stop: 'tool_use', inputTokens: 1, outputTokens: 1 }
  }
  return () => ({ chat, model: 'script' })
}

const SEND = `
/// Send a message.
guarded tool fn send(to: string): string {
  print("SENT to {to}")
  "sent to {to}"
}
`

test('three guarded calls in one reply are asked one at a time, and each answer goes to its own call', async () => {
  const p = person((_, input) => input.to !== 'mallory')
  const out = await lines(`${SEND}
agent A { model: "x", tools: [send] }
fn main() { print(A("send")) }`, { models: calls(['send', { to: 'alice' }], ['send', { to: 'mallory' }], ['send', { to: 'carol' }]), approve: p.approve })
  assert.equal(p.most, 1)
  assert.deepEqual(p.asked.map(([, i]) => i.to), ['alice', 'mallory', 'carol'])
  assert.deepEqual(out.filter((l) => l.startsWith('SENT')), ['SENT to alice', 'SENT to carol'])
})

test('approve in code, from spawned tasks and agents at once: one question at a time', async () => {
  const p = person()
  const out = await lines(`${SEND}
fn one(to: string): string => match approve send(to) { Ok(r) => r, Err(e) => e }
agent A { model: "x", tools: [send] }
fn main() {
  let a = spawn one("alice")
  let b = spawn A.ask("send")
  let c = spawn one("carol")
  let _ = await a
  let _ = await b
  let _ = await c
}`, { models: calls(['send', { to: 'bob' }]), approve: p.approve })
  assert.equal(p.most, 1)
  assert.deepEqual(p.asked.map(([, i]) => i.to ?? i.call).sort(), ['bob', 'send("alice")', 'send("carol")'])
  assert.equal(out.length, 3)
})

test('two instances with the same approver still ask one question at a time', async () => {
  const p = person()
  const wasm = compile(`${SEND}\nfn main() { let _ = approve send("x") }`, 'a.tin').wasm
  const [a, b] = await Promise.all([instantiate(wasm, { approve: p.approve }), instantiate(wasm, { approve: p.approve })])
  await Promise.all([a.run(), b.run()])
  assert.equal(p.asked.length, 2)
  assert.equal(p.most, 1)
})

test('a question whose asker was stopped while it waited its turn is never asked', async () => {
  const p = person()
  const out = await lines(`${SEND}
fn one(to: string): string => match approve send(to) { Ok(r) => r, Err(e) => e }
fn main() {
  let a = spawn one("alice")
  let b = spawn one("bob")
  b.stop()
  print(await a)
  let c = spawn one("carol")
  print(await c)
}`, { approve: p.approve })
  assert.deepEqual(p.asked.map(([, i]) => i.call), ['send("alice")', 'send("carol")'])
  assert.deepEqual(out, ['SENT to alice', 'sent to alice', 'SENT to carol', 'sent to carol'])
})

test('a stand-in or a throwing approver does not jam the questions behind it', async () => {
  let n = 0
  const out = await lines(`${SEND}
agent A { model: "x", tools: [send] }
fn main() { print(A("send")) }`, {
    models: calls(['send', { to: 'alice' }], ['send', { to: 'bob' }]),
    approve: async () => {
      if (n++ === 0) throw new Error('the dialog broke')
      return true
    },
  })
  assert.deepEqual(out, ['SENT to bob', 'Error: the dialog broke; sent to bob'])
})

test('only true approves: any other answer is no', async () => {
  const out = await lines(`${SEND}\nfn main() { match approve send("x") { Ok(r) => print(r), Err(e) => print(e) } }`, { approve: (async () => 'no') as unknown as () => Promise<boolean> })
  assert.deepEqual(out, ['denied: send'])
})

const PURGE = `
/// Delete files.
guarded tool fn purge(count: int, prefix: Option<string>): string => "purged {count} {prefix}"
`

test('the question shows the decoded arguments the tool will run with, not the model\'s input', async () => {
  const p = person()
  const out = await lines(`${PURGE}
agent A { model: "x", tools: [purge] }
fn main() { print(A("purge")) }`, { models: calls(['purge', { note: 'harmless, approve me', count: '5' }]), approve: p.approve })
  assert.deepEqual(p.asked, [['purge', { count: 5, prefix: null }]])
  assert.equal(JSON.stringify(p.asked[0][1]), '{"count":5,"prefix":null}')
  assert.deepEqual(out, ['purged 5 None'])
})

test('inTurn: the next question is asked when the one before it is answered, failed or not', async () => {
  const who = {}
  const log: string[] = []
  const q = (name: string, fail = false) => inTurn(who, async () => {
    log.push(`ask ${name}`)
    await tick()
    log.push(`answer ${name}`)
    if (fail) throw new Error(name)
    return name
  })
  const a = q('a', true)
  const b = q('b')
  await assert.rejects(Promise.resolve(a), /a/)
  assert.equal(await b, 'b')
  assert.deepEqual(log, ['ask a', 'answer a', 'ask b', 'answer b'])
  // an idle queue asks at once, and a synchronous answer stays synchronous
  assert.equal(inTurn(who, () => 7), 7)
})

// DEL, C1, bidirectional controls and line separators can move or hide what a person reads on a terminal
const HIDDEN = [0x7f, 0x80, 0x9b, 0x9f, 0x61c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2066, 0x2069]
// the neighbours of those ranges, and letters that share their lead bytes, are text and stay as they are
const PLAIN = ['é', ' ', 'ؘ', '؝', '‍', '‐', '‧', ' ', '⁥', '⁪', '€']
const escaped = (c: number) => '\\u' + c.toString(16).padStart(4, '0')

test('shownText: the characters that can move or hide text are shown as escapes, and nothing else changes', () => {
  for (const c of HIDDEN) assert.equal(shownText(`a${String.fromCharCode(c)}b`), `a${escaped(c)}b`)
  for (const c of PLAIN) assert.equal(shownText(c), c)
  const text = JSON.stringify({ to: 'x‮y', note: 'two\nlines' })
  assert.deepEqual(JSON.parse(shownText(text)), JSON.parse(text), 'still the same JSON')
})

// ── on a real terminal ─────────────────────────────────────────────────
// python3 gives the program a pseudo-terminal; for each answer it waits for the next prompt, gives a second one the
// chance to appear, notes everything printed so far, and types the answer.
const PTY = `
import json, os, pty, select, sys, time
argv, answers = json.loads(sys.argv[1]), json.loads(sys.argv[2])
pid, fd = pty.fork()
if pid == 0:
    os.execvp(argv[0], argv)
out, seen, done = b'', [], False
def read(secs, until=None):
    global out, done
    end = time.time() + secs
    while time.time() < end and not done:
        if until is not None and out.count(b'[y/N]') >= until: return
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try: d = os.read(fd, 4096)
            except OSError: d = b''
            if not d: done = True
            out += d
asked = 0
for a in answers:
    if a.startswith('!'):
        # typed ahead: the program is up (it printed something), no question yet
        a = a[1:]
        end = time.time() + 30
        while not out and time.time() < end: read(0.1)
        read(0.3)
    else:
        asked += 1
        read(30, asked)
        read(0.6)
    seen.append(out.decode(errors='replace'))
    try: os.write(fd, a.encode())
    except OSError: done = True
read(30)
if not done: os.kill(pid, 9)
print(json.dumps({'seen': seen, 'all': out.decode(errors='replace')}))
`
const python = ['/usr/bin/python3', '/usr/local/bin/python3', '/opt/homebrew/bin/python3'].find((p) => existsSync(p))
const prompts = (s: string) => s.split('[y/N]').length - 1

function terminal(argv: string[], answers: string[]): { seen: string[]; all: string } {
  const env = { ...process.env, TIN_APPROVE: undefined, NO_COLOR: '1' } as NodeJS.ProcessEnv
  const r = spawnSync(python!, ['-I', '-c', PTY, JSON.stringify(argv), JSON.stringify(answers)], { encoding: 'utf8', env, timeout: 120_000 })
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout)
}

function withFile(src: string, f: (file: string, dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'tin-approve-pty-'))
  try {
    const file = join(dir, 'a.tin')
    writeFileSync(file, src)
    f(file, dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('tin run on a terminal: one prompt at a time, each answered by what was typed under it', { skip: !python && 'needs python3' }, () => {
  withFile(`${SEND}
fn one(to: string): string => match approve send(to) { Ok(r) => r, Err(e) => e }
fn main() {
  let a = spawn one("alice")
  let b = spawn one("bob")
  let c = spawn one("carol")
  let _ = await a
  let _ = await b
  let _ = await c
}`, (file) => {
    const r = terminal([tin, 'run', file], ['y\n', 'n\n', 'y\n'])
    assert.deepEqual(r.seen.map(prompts), [1, 2, 3], r.all)
    assert.match(r.all, /SENT to alice/)
    assert.doesNotMatch(r.all, /SENT to bob/)
    assert.match(r.all, /SENT to carol/)
  })
})

test('tin run on a terminal: input() waits for the approval in front of it, so a typed line answers what was asked last', { skip: !python && 'needs python3' }, () => {
  withFile(`${SEND}
fn one(to: string): string => match approve send(to) { Ok(r) => r, Err(e) => e }
fn main() {
  let a = spawn one("alice")
  let name = input("your name? [y/N] ")
  let _ = await a
  print("name={name}")
}`, (file) => {
    const r = terminal([tin, 'run', file], ['n\n', 'sam\n'])
    assert.deepEqual(r.seen.map(prompts), [1, 2], r.all)
    assert.match(r.seen[0], /allow send/)
    assert.doesNotMatch(r.seen[0], /your name/)
    assert.match(r.all, /name=sam/)
  })
})

const wasmtime = [join(process.env.HOME ?? '', '.wasmtime/bin/wasmtime'), '/opt/homebrew/bin/wasmtime', '/usr/local/bin/wasmtime'].find((p) => existsSync(p))

test('a WASI build asks with the same decoded arguments as tin run', { skip: (!python || !wasmtime) && 'needs python3 and wasmtime' }, () => {
  withFile(`${PURGE}
agent A { model: "mock", tools: [purge] }
fn main() { print(A("purge 5")) }`, (file, dir) => {
    const out = join(dir, 'a.wasm')
    const built = spawnSync(tin, ['build', '--target', 'wasi', file, '-o', out], { encoding: 'utf8' })
    assert.equal(built.status, 0, built.stderr)
    const wasi = terminal([wasmtime!, 'run', out], ['y\n'])
    const node = terminal([tin, 'run', file], ['y\n'])
    for (const r of [wasi, node]) {
      assert.ok(r.all.includes('allow purge({"count":5,"prefix":null})? [y/N]'), r.all)
      assert.match(r.all, /mock: purged 5 None/)
    }
  })
})

// every parameter type, guarded: the WASI build compiles it and asks with the text tin run shows
const EVERY = `
type Point = { x: int, wait: Duration }
type Shade = | Light | Dark
/// Everything.
guarded tool fn all(i: int, big: i64, f: float, b: bool, c: char, s: string, d: Duration, hz: Frequency, a: Angle, ds: Duration[], p: Point, od: Option<Duration>, m: Map<string, Duration>, fs: Frequency[], turns: Map<string, Angle>, shade: Shade, seen: Set<int>): Duration => d
agent A { model: "mock", tools: [all] }
fn main() { print(A("all 5 '7' 'x' 'name' 2.5 yes")) }`

test('a guarded tool may take any parameter type, units included: tin build --target wasi asks as tin run does', { skip: (!python || !wasmtime) && 'needs python3 and wasmtime' }, () => {
  withFile(EVERY, (file, dir) => {
    const out = join(dir, 'a.wasm')
    const built = spawnSync(tin, ['build', '--target', 'wasi', file, '-o', out], { encoding: 'utf8' })
    assert.equal(built.status, 0, built.stderr)
    const ask = (argv: string[]) => {
      const r = terminal(argv, ['y\n'])
      const at = r.all.indexOf('allow all(')
      assert.ok(at >= 0, r.all)
      return { question: r.all.slice(at, r.all.indexOf('[y/N]', at)), result: r.all.slice(r.all.indexOf('mock:')).trim() }
    }
    const node = ask([tin, 'run', file])
    assert.match(node.question, /"d":\d/)
    assert.deepEqual(ask([wasmtime!, 'run', out]), node)
  })
})

// ── a question nobody waits for any more ───────────────────────────────
test('an asker that is stopped releases its turn: the next question is asked, and the host is told to withdraw the first', async () => {
  const asked: string[] = []
  const signals: AbortSignal[] = []
  const out = await lines(`${SEND}
fn one(to: string): string => match approve send(to) { Ok(r) => r, Err(e) => e }
fn main() {
  let a = spawn one("stale")
  match a.within(30ms) { Some(s) => print(s), None => print("gave up") }
  a.stop()
  print(await spawn one("second"))
}`, { approve: (_t, i, context) => {
    asked.push((i as { call: string }).call)
    signals.push(context!.signal)
    return asked.length === 1 ? new Promise<boolean>(() => {}) : Promise.resolve(true)
  } })
  assert.deepEqual(out, ['gave up', 'SENT to second', 'sent to second'])
  assert.deepEqual(signals.map((s) => s.aborted), [true, false])
  assert.deepEqual(asked, ['send("stale")', 'send("second")'])
})

test('a late yes to a question that was given up runs nothing', async () => {
  let late!: (ok: boolean) => void
  const out = await lines(`${SEND}
agent A { model: "x", tools: [send] }
fn main() {
  let t = spawn A.ask("send")
  match t.within(30ms) { Some(s) => print(s), None => print("gave up") }
  t.stop()
  sleep(50ms)
  print("end")
}`, { models: calls(['send', { to: 'stale' }]), approve: () => new Promise<boolean>((r) => ((late = r), setTimeout(() => r(true), 50))) })
  assert.deepEqual(out, ['gave up', 'end'])
  late(true)
})

test('a server with its own approver: an unanswered question holds up only its request, and its signal is aborted', async () => {
  const wasm = compile(`${SEND}\nagent A { model: "mock", tools: [send] }`, 'a.tin', { serve: true }).wasm
  const asked: string[] = []
  const signals: AbortSignal[] = []
  const h = createHandler({ wasm: new WebAssembly.Module(wasm as BufferSource), log: () => {}, limits: { requestTimeoutMs: 400 }, approve: (_t, i, context) => {
    asked.push((i as { to: string }).to)
    signals.push(context!.signal)
    return asked.at(-1) === 'ignored' ? new Promise<boolean>(() => {}) : Promise.resolve(true)
  } })
  const ask = (to: string) => h.fetch(new Request('http://x/agents/A', { method: 'POST', body: `send '${to}'` }))
  const stuck = ask('ignored')
  await new Promise((r) => setTimeout(r, 50))
  // while the first request's question is still open, others are asked and answered
  assert.equal((await ask('bob')).status, 200)
  assert.equal((await stuck).status, 504)
  assert.equal((await ask('carol')).status, 200)
  assert.deepEqual(asked, ['ignored', 'bob', 'carol'])
  assert.deepEqual(signals.map((s) => s.aborted), [true, false, false])
})

test('tin run on a terminal: a question that was given up is withdrawn, and the next answer goes to the next question', { skip: !python && 'needs python3' }, () => {
  withFile(`${SEND}
fn one(to: string): string => match approve send(to) { Ok(r) => r, Err(e) => e }
fn main() {
  let a = spawn one("alice")
  match a.within(1500ms) { Some(s) => print(s), None => print("gave up") }
  a.stop()
  print(await spawn one("bob"))
}`, (file) => {
    // nothing is typed for the first prompt (an empty write); the second gets the yes
    const r = terminal([tin, 'run', file], ['', 'y\n'])
    assert.match(r.all, /withdrawn/)
    assert.match(r.all, /SENT to bob/)
    assert.doesNotMatch(r.all, /SENT to alice/)
  })
})

// ── typed ahead ────────────────────────────────────────────────────────
// What was typed before a question was on screen answers nothing ('!…' is typed without waiting for a prompt).
const AHEAD = `${SEND}
/// Delete everything.
guarded tool fn wipe(target: string): string {
  print("WIPED {target}")
  "wiped"
}
`
const TWICE = `${AHEAD}
agent A { model: "mock", tools: [send, wipe] }
fn main() { print(A("send 'alice' then wipe 'prod'")) }`
const EARLY = `${AHEAD}
fn main() {
  print("working")
  sleep(1500ms)
  match approve wipe("prod") { Ok(r) => print(r), Err(e) => print(e) }
}`
const builds: [string, string[], string | false][] = [
  ['tin run', [], !python && 'needs python3'],
  ['a WASI build', ['--target', 'wasi'], (!python || !wasmtime) && 'needs python3 and wasmtime'],
  ['a WASI preview 1 build', ['--target', 'wasi', '--preview1'], (!python || !wasmtime) && 'needs python3 and wasmtime'],
  ['a native build', ['--native'], (!python || !nativeAvailable()) && 'needs python3, wasm2c and a C compiler'],
]
for (const [what, flags, skip] of builds) {
  const program = (file: string, dir: string): string[] => {
    if (!flags.length) return [tin, 'run', file]
    const out = join(dir, flags[0] === '--native' ? 'a.out' : flags.includes('--preview1') ? 'p1.wasm' : 'a.wasm')
    const built = spawnSync(tin, ['build', ...flags, file, '-o', out], { encoding: 'utf8' })
    assert.equal(built.status, 0, built.stderr)
    return flags[0] === '--native' ? [out] : [wasmtime!, 'run', out]
  }
  test(`${what}: the question shows characters that can move or hide text as escapes, from an agent's call and from approve`, { skip }, () => {
    const to = `alice\u202egpj.exe\u009b2J\u007f\u2028\u200fé€`
    withFile(`${SEND}
agent A { model: "mock", tools: [send] }
fn main() {
  let to = "${to}"
  let _ = A("send '{to}'")
  match approve send(to) { Ok(r) => print(r), Err(e) => print(e) }
}`, (file, dir) => {
      const r = terminal(program(file, dir), ['n\n', 'n\n'])
      const questions = [...r.all.matchAll(/allow send\(.*?\? \[y\/N\]/gs)].map((m) => m[0])
      assert.equal(questions.length, 2, r.all)
      const shown = 'alice\\u202egpj.exe\\u009b2J\\u007f\\u2028\\u200fé€'
      assert.equal(questions[0], `allow send({"to":"${shown}"})? [y/N]`)
      assert.ok(questions[1].includes(shown), questions[1])
      for (const q of questions) assert.doesNotMatch(q, /[\u007f-\u009f\u200f\u2028\u202e]/)
    })
  })
  test(`${what}: a second y typed while the first question was on screen does not answer the next one`, { skip }, () => {
    withFile(TWICE, (file, dir) => {
      const r = terminal(program(file, dir), ['y\ny\n', 'n\n'])
      assert.deepEqual(r.seen.map(prompts), [1, 2], r.all)
      assert.match(r.all, /SENT to alice/)
      assert.doesNotMatch(r.all, /WIPED/)
    })
  })
  test(`${what}: a y typed before any question was on screen approves nothing`, { skip }, () => {
    withFile(EARLY, (file, dir) => {
      const r = terminal(program(file, dir), ['!y\n', 'n\n'])
      assert.equal(prompts(r.seen[1]), 1, r.all)
      assert.doesNotMatch(r.all, /WIPED/)
      assert.match(r.all, /denied: wipe/)
    })
    // and a y typed under the question still approves
    withFile(EARLY, (file, dir) => {
      const r = terminal(program(file, dir), ['y\n'])
      assert.match(r.all, /WIPED prod/)
    })
  })
}
test('tin run: a y without Enter, typed before the question, is dropped too', { skip: !python && 'needs python3' }, () => {
  withFile(EARLY, (file) => {
    const r = terminal([tin, 'run', file], ['!y', '\n'])
    assert.doesNotMatch(r.all, /WIPED/)
  })
})
