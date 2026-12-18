// One table of exit paths × the history invariant, on tin run, a native executable and WASI (wasmtime).
//
// The model is a fake OpenAI Chat Completions server on 127.0.0.1 that, like the real API, answers 400 to a history
// where a tool call has no result (or a result answers no call, or two calls share an id). Every case is a function of
// one program (main runs the one named by its argument), so each host builds it once; each case must print the same
// lines on every host, and no request of any case may be one the server rejects.
//
// "[scn:NAME]" in the latest question says what the model does:
//   hello            answers "hi"
//   count            answers "history=<messages it was sent, the system prompt aside>"
//   call-T           calls tool T with {}, then answers "saw: <the results>"
//   slow-MS          calls slow {ms: MS}, then answers "saw: <the results>"
//   stop             answers "stop=<the stop sequences it was sent>"
//   loop             calls mark {} every time
//   then-X           calls mark {} (big {} for X = toobig), then: cut = a reply cut at max tokens, refusal, error
//                    (and toobig) = 400
//   error            answers 400
//   spend-A          calls agent A as a tool, asking it "[scn:loop] sub question"
//   sys              answers "system=<the system prompt it was sent>"
//   syscall-T        calls tool T with {}, then answers like sys
//   dupid            calls mark {} twice with the same id, then answers
//   words            answers "words" every time, whatever shape was asked for
//   both-MS          calls mark {} and slow {ms: MS} in one reply, then answers
//   sub-A            calls agent A as a tool, asking it "[scn:call-mark] sub question"
//   delay-MS         answers "late" after MS milliseconds
//   stream-A         calls agent A as a tool, asking it "[scn:chunks-100] sub question"
//   cutstream-A      the same, asking it "[scn:chunkcut-100] sub question"
//   chunks-MS        streams "a", then "b" MS milliseconds later, then ends MS milliseconds after that
//   chunkcut-MS      streams "a", and MS milliseconds later the reply ends unfinished
//   fits-N           answers "fits", to a request of at most N bytes
//   full-N           calls page {} every time, while the request is at most N bytes
//   bigarg-N         calls note {text: N characters}, while the request is at most N bytes
//   askstop-A        calls agent A as a tool, asking it "[scn:stop] sub question"
// (a request over N bytes is answered 400, as one over the model's context window)
//
// (the limits are long: a model call over HTTP, on a loaded machine, can take hundreds of milliseconds)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findMbedtls, nativeAvailable } from '../src/native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tin = join(root, 'bin/tin')
const dir = mkdtempSync(join(tmpdir(), 'tin-agent-exits-'))
const wasmtime = [join(homedir(), '.wasmtime/bin/wasmtime'), 'wasmtime'].find((p) => spawnSync(p, ['--version']).status === 0)

// ── the fake model ───────────────────────────────────────────────────────

/** Why the real API would refuse this history, if it would. */
function refuses(msgs: any[]): string | undefined {
  let open: Set<string> | undefined
  for (const [i, m] of msgs.entries()) {
    if (m.role === 'tool') {
      if (!open?.has(m.tool_call_id)) return `messages[${i}]: a tool message answers no open tool call (${m.tool_call_id})`
      open.delete(m.tool_call_id)
      continue
    }
    if (open?.size) return `messages[${i}]: tool calls without results (${[...open]})`
    open = undefined
    if (m.role === 'assistant' && m.tool_calls) {
      const ids: string[] = m.tool_calls.map((c: any) => c.id)
      if (new Set(ids).size !== ids.length) return `messages[${i}]: duplicate tool call ids ${ids}`
      open = new Set(ids)
    }
  }
  if (open?.size) return `the last tool calls have no results (${[...open]})`
}

const textOf = (m: any): string => (typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((p: any) => p.text ?? '').join('') : '')

interface Seen { bad: string[]; requests: any[] }

function fakeModel(seen: Seen) {
  let n = 0
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (d) => (body += d))
    req.on('end', async () => {
      const j = JSON.parse(body)
      const msgs: any[] = j.messages
      seen.requests.push(j)
      let at = -1
      let scn = 'hello'
      for (let i = msgs.length - 1; i >= 0 && at < 0; i--) {
        if (msgs[i].role !== 'user') continue
        const hit = [...textOf(msgs[i]).matchAll(/\[scn:([A-Za-z0-9_-]+)\]/g)].pop()
        if (hit) (at = i), (scn = hit[1])
      }
      const bad = refuses(msgs)
      if (bad) {
        seen.bad.push(`${scn}: ${bad}`)
        return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: bad } }))
      }
      const turn = msgs.slice(at + 1).filter((m) => m.role === 'assistant').length
      const [kind, arg] = [scn.split('-')[0], scn.split('-').slice(1).join('-')]
      const fail = () => res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"kaput"}}')
      if (kind === 'error' || (kind === 'then' && turn > 0 && (arg === 'error' || arg === 'toobig'))) return fail()
      if ((kind === 'fits' || kind === 'full' || kind === 'bigarg') && body.length > Number(arg)) return fail()
      let finish = 'stop'
      let refusal = ''
      let text = ''
      let calls: { name: string; args: unknown; id?: string }[] = []
      const saw = () => 'saw: ' + msgs.slice(at + 1).filter((m) => m.role === 'tool').map((m) => String(m.content)).join(' | ')
      const once = (name: string, args: unknown) => (turn === 0 ? (calls = [{ name, args }]) : (text = saw()))
      if (kind === 'count') text = `history=${msgs.filter((m) => m.role !== 'system').length}`
      else if (kind === 'call') once(arg, {})
      else if (kind === 'slow') once('slow', { ms: Number(arg) })
      else if (kind === 'both' && turn === 0) calls = [{ name: 'mark', args: {} }, { name: 'slow', args: { ms: Number(arg) } }]
      else if (kind === 'spend') once(arg, { input: '[scn:loop] sub question' })
      else if (kind === 'sys' || (kind === 'syscall' && turn > 0)) text = `system=${msgs[0].role === 'system' ? textOf(msgs[0]) : 'none'}`
      else if (kind === 'syscall') calls = [{ name: arg, args: {} }]
      else if (kind === 'dupid' && turn === 0) calls = [{ name: 'mark', args: {}, id: 'same' }, { name: 'mark', args: {}, id: 'same' }]
      else if (kind === 'sub') once(arg, { input: '[scn:call-mark] sub question' })
      else if (kind === 'stream') once(arg, { input: '[scn:chunks-100] sub question' })
      else if (kind === 'askstop') once(arg, { input: '[scn:stop] sub question' })
      else if (kind === 'fits') text = 'fits'
      else if (kind === 'full') calls = [{ name: 'page', args: {} }]
      else if (kind === 'bigarg') calls = [{ name: 'note', args: { text: 'x'.repeat(Number(arg)) } }]
      else if (kind === 'cutstream') once(arg, { input: '[scn:chunkcut-100] sub question' })
      else if (kind === 'delay') await new Promise((r) => setTimeout(r, Number(arg))), (text = 'late')
      else if (kind === 'loop') calls = [{ name: 'mark', args: {} }]
      else if (kind === 'words') text = 'words'
      else if (kind === 'then' && turn === 0) calls = [{ name: arg === 'toobig' ? 'big' : 'mark', args: {} }]
      else if (kind === 'then' && arg === 'cut') (text = 'half an ans'), (finish = 'length')
      else if (kind === 'then' && arg === 'refusal') refusal = 'no thanks'
      else if (kind === 'stop') text = `stop=${JSON.stringify(j.stop ?? null)}`
      else text = 'hi'
      const id = ++n
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const ev = (delta: unknown, finish?: string) => res.write(`data: ${JSON.stringify({ id: `r${id}`, choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`)
      if (kind === 'chunks' || kind === 'chunkcut') {
        const wait = () => new Promise((r) => setTimeout(r, Number(arg)))
        ev({ role: 'assistant', content: 'a' })
        await wait()
        if (kind === 'chunkcut') return res.end()
        ev({ content: 'b' })
        await wait()
        text = ''
      }
      if (text) ev({ role: 'assistant', content: text })
      if (refusal) ev({ refusal })
      calls.forEach((c, i) => ev({ tool_calls: [{ index: i, id: c.id ?? `c${id}_${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }] }))
      ev({}, calls.length ? 'tool_calls' : finish)
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
}

// ── the program and the table ────────────────────────────────────────────

const DECLS = `
/// The history as its roles and block kinds.
fn shape(saved: string): string {
  var out: string[] = []
  for m in parseJson(saved).or(Null).field("messages").items() {
    var parts: string[] = []
    for b in m.field("content").items() {
      let ty = b.field("type").asStr().or("?")
      if ty == "tool_use" { parts.push("use:" + b.field("name").asStr().or("")) }
      else if ty == "tool_result" { parts.push(if b.field("isError").asBool().or(false) { "err" } else { "ok" }) }
      else { parts.push(ty) }
    }
    out.push(m.field("role").asStr().or("?") + "[" + join(parts, " ") + "]")
  }
  join(out, " ")
}
fn how<T>(r: Result<T, AgentError>): string => match r {
  Ok(_) => "ok",
  Err(e) => match e { TurnLimit(n) => "TurnLimit {n}", OverBudget(n) => "OverBudget {n}", Refused(_) => "Refused", Cut => "Cut", NoAnswer => "NoAnswer", Failed(_) => "Failed" },
}
fn tried(r: Result<string, AgentError>): string => match r { Ok(s) => "ok {s}", Err(e) => match e { Failed(why) => "failed {why}", _ => "err {e:?}" } }
fn junk() {
  var junk: Json[][] = []
  for i in 0..200 { junk.push([Str("J{i}"), Str("K{i}"), Str("L{i}"), Str("M{i}")]) }
  for i in 0..200 { if junk[i].len != 4 || junk[i][0].asStr().or("?") != "J{i}" { panic("memory corrupted at {i}") } }
}

fn lateQuestion(): string { sleep(60ms)
  "[scn:stop] fourth" }
fn withLateQuestion(): string => A.with { stop: ["ONLY-D"] }.ask(lateQuestion())
fn prompt(): string { print("built")
  "seen {Seen.turns()}" }
/// Let the other agent answer something.
tool fn bump(): string => Seen("[scn:hello] bump")
agent Seen { model: "openai:fake" }
agent Dyn { model: "openai:fake", system: prompt(), tools: [bump] }
fn named(name: string): Agent => agent { model: "openai:fake", system: "user {name}" }
/// Slow work.
tool fn slow(ms: int): string { sleep(float(ms) * 1ms)
  "slept {ms}" }
/// Forget everything.
tool fn wipe(): string {
  A.reset()
  junk()
  "wiped"
}
/// Show the memory.
tool fn snap(): string => shape(A.save())
/// Put a memory back.
tool fn putback(): string => "{A.restore(A.save())}"
// (through a function: the compiler refuses a tool of A that names A itself)
fn me(): Agent => A
fn bee(): Agent => B
/// Leave a mark.
tool fn mark(): string {
  print("marked")
  "marked"
}
/// A great deal of text.
tool fn big(): string {
  var s = "y"
  while s.len < 4000 { s = s + s }
  s
}
/// Ask yourself.
tool fn again(): string => me().ask("[scn:hello] again")
/// Ask yourself, politely.
tool fn againtry(): string => tried(me().try("[scn:hello] again"))
/// Ask yourself from a task.
tool fn againtask(): string {
  let t = spawn me().try("[scn:hello] again")
  tried(await t)
}
/// Wait, then ask the other.
tool fn askb(): string { sleep(100ms)
  tried(bee().try("[scn:hello] from a")) }
/// Ask the first.
tool fn aska(): string { sleep(700ms)
  tried(me().try("[scn:hello] from b")) }
/// Ask the other, but not for long.
tool fn leaveb(): string {
  let t = spawn bee().try("[scn:hello] never")
  let none = t.within(50ms).isNone()
  sleep(2500ms)
  "gave up {none}"
}
/// Ask the first, later.
tool fn latera(): string { sleep(900ms)
  tried(me().try("[scn:hello] from b, later")) }
/// One level down.
tool fn deeper(): string => tried(D.fresh().try("[scn:call-deeper] deeper"))

agent A { model: "openai:fake", tools: [slow, wipe, snap, putback, again, againtry, againtask, askb, leaveb, mark, big] }
agent L { model: "openai:fake", maxTurns: 2, tools: [mark] }
agent Boss { model: "openai:fake", tokenBudget: 250, tools: [Helper] }
agent Helper { model: "openai:fake", tools: [mark] }
agent P { model: "openai:fake", tools: [Q] }
agent Q {
  model: "openai:fake"
  tools: [mark]
  on toolResult(name, text, ok) => panic("the handler broke")
}
agent W {
  model: "openai:fake"
  on text(t) => panic("the text handler broke")
}
agent Over { model: "openai:fake", tools: [W] }
agent Dozy {
  model: "openai:fake"
  on text(t) => { if t == "a" { sleep(4000ms) } }
}
agent B { model: "openai:fake", tools: [aska, latera] }
/// Take a note.
tool fn note(text: string): string => "ok"
/// Read a page.
tool fn page(): string => "y".repeat(900)
agent Full { model: "openai:fake", tools: [note, page], maxTurns: 50 }
agent Capped { model: "openai:fake", tools: [page], maxTurns: 7 }
agent Opted { model: "openai:fake", tools: [slow] }
agent Asker { model: "openai:fake", tools: [Opted] }
/// A question that takes a while to write.
fn later(d: Duration, q: string): string { sleep(d)
  q }
fn otherStop(): string { sleep(20ms)
  Opted("[scn:stop] other") }
fn askedStop(): string { sleep(30ms)
  Asker("[scn:askstop-Opted] go") }
fn stopOne(): string => Opted.with { stop: ["ONE"] }.ask(later(80ms, "[scn:stop] one"))
fn stopTwo(): string { sleep(20ms)
  Opted.with { stop: ["TWO"] }.ask(later(10ms, "[scn:stop] two")) }
fn optedNamed(name: string): Agent => named(name).with { stop: ["{name}"] }
agent D { model: "openai:fake", tools: [deeper] }
agent H {
  model: "openai:fake"
  on text(t) => { match hh().try("[scn:hello] from the handler") { Ok(s) => print("handler got {s}"), Err(e) => print("handler: {e:?}") } }
}
fn hh(): Agent => H
agent N {
  model: "openai:fake"
  tools: [slow]
  on toolCall(n, i) => { sleep(20ms)
    print("handler slept") }
  on text(t) => { print("other: {O.ask("[scn:hello] from a handler")}") }
}
agent O { model: "openai:fake", tools: [slow] }
`

interface Case {
  name: string
  body: string
  /** what it prints on every host */
  want: string[]
  /** only these hosts (default: all) */
  hosts?: string[]
}

const CASES: Case[] = [
  {
    name: 'reset while a question runs takes effect after it (B3)',
    body: `
  let _ = A("[scn:hello] seed")
  let t = spawn A.ask("[scn:slow-100] again")
  sleep(30ms)
  A.reset()
  junk()
  print(await t)
  print("history: {shape(A.save())}")
  print("{A.turns()} turns")`,
    want: ['saw: slept 100', 'history: ', '3 turns'],
  },
  {
    name: 'a tool that resets its own agent: the question goes on, then the memory is empty (B3)',
    body: `
  print(A("[scn:hello] seed"))
  print(A("[scn:call-wipe] wipe yourself"))
  print("history: {shape(A.save())}")
  print(A("[scn:count] count"))`,
    want: ['hi', 'saw: wiped', 'history: ', 'history=1'],
  },
  {
    name: 'save while a question runs gives the conversation as it was before it (B3)',
    body: `
  print(A("[scn:hello] seed"))
  print(A("[scn:call-snap] look"))
  print("history: {shape(A.save())}")`,
    want: ['hi', 'saw: user[text] assistant[text]', 'history: user[text] assistant[text] user[text] assistant[use:snap] user[ok] assistant[text]'],
  },
  {
    name: 'restore while a question runs is refused (B3)',
    body: `
  print(A("[scn:call-putback] restore yourself"))
  let saved = A.save()
  let t = spawn A.ask("[scn:slow-100] again")
  sleep(30ms)
  print(A.restore(saved))
  print(await t)
  print(A.restore(saved))`,
    want: ['saw: Err("A is answering a question: restore it when that question is done")', 'Err("A is answering a question: restore it when that question is done")', 'saw: slept 100', 'Ok(4)'],
  },
  {
    name: 'two questions at once are answered one after the other, in the order asked (B9)',
    body: `
  let a = spawn A.ask("[scn:slow-150] first")
  let b = spawn A.ask("[scn:slow-10] second")
  let c = spawn A.ask("[scn:count] third")
  print(await a)
  print(await b)
  print(await c)
  print("history: {shape(A.save())}")
  print("{A.turns()} turns {A.tokens()} tokens")`,
    want: ['saw: slept 150', 'saw: slept 10', 'history=9', 'history: user[text] assistant[use:slow] user[ok] assistant[text] user[text] assistant[use:slow] user[ok] assistant[text] user[text] assistant[text]', '5 turns 550 tokens'],
  },
  {
    name: 'an agent asked again by the question it is answering is an error, not a deadlock (B4)',
    body: `
  print(A("[scn:call-again] a"))
  print(A("[scn:call-againtry] b"))
  print(A("[scn:call-againtask] c"))
  print(A("[scn:hello] still here"))`,
    want: [
      'saw: Error: A: asked again while it is answering a question this call is part of, so the answer would never come; ask A.fresh() for a separate conversation',
      'saw: failed asked again while it is answering a question this call is part of, so the answer would never come; ask A.fresh() for a separate conversation',
      'saw: failed asked again while it is answering a question this call is part of, so the answer would never come; ask A.fresh() for a separate conversation',
      'hi',
    ],
  },
  {
    name: 'an on handler that asks its own agent gets the error (B4)',
    body: `
  print(H("[scn:hello] hi"))
  print(H("[scn:hello] again"))`,
    want: [
      'handler: Failed("asked again while it is answering a question this call is part of, so the answer would never come; ask H.fresh() for a separate conversation")', 'hi',
      'handler: Failed("asked again while it is answering a question this call is part of, so the answer would never come; ask H.fresh() for a separate conversation")', 'hi',
    ],
  },
  {
    name: 'two agents that would wait for each other: the second wait is refused (B4)',
    body: `
  let a = spawn A.ask("[scn:call-askb] a")
  let b = spawn B.ask("[scn:call-aska] b")
  print(await a)
  print(await b)
  print(A("[scn:hello] a"))
  print(B("[scn:hello] b"))`,
    want: [
      'saw: ok hi',
      'saw: failed waiting for it would never end: the question it is answering waits for an agent that this call is part of',
      'hi', 'hi',
    ],
  },
  {
    name: 'agents nest at most 16 deep (B17)',
    body: `
  let r = D("[scn:call-deeper] start")
  print(r.split("saw: ").len - 1)
  print(r.split("agents nested more than 16 deep").len - 1)`,
    want: ['16', '1'],
  },
  {
    name: 'an on handler may wait, and may ask an agent that is busy (B9)',
    body: `
  let o = spawn O.ask("[scn:slow-120] busy")
  sleep(30ms)
  print(N("[scn:slow-10] go"))
  print(await o)`,
    want: ['handler slept', 'other: hi', 'saw: slept 10', 'saw: slept 120'],
  },
]

const NOTE = 'assistant[text]'
const BROKEN = 'Err("not a saved agent: a tool call in it has no result, or a result answers no call")'
const KEPT = `user[text] assistant[use:mark] user[ok] ${NOTE}`
for (const [what, end] of [['a reply cut at max tokens', 'cut'], ['a refusal', 'refusal'], ['a provider error', 'error']]) {
  CASES.push({
    name: `${what} after a tool ran: the call and its result stay (B13)`,
    body: `
  print(how(A.try("[scn:then-${end}] go")))
  print("history: {shape(A.save())}")
  print(A("[scn:count] next"))`,
    want: ['marked', end === 'cut' ? 'Cut' : end === 'refusal' ? 'Refused' : 'Failed', `history: ${KEPT}`, 'history=5'],
  })
}
CASES.push(
  {
    name: 'the turn limit keeps every step that ran, and the next question sees them (B13)',
    body: `
  print(how(L.try("[scn:loop] go")))
  print("history: {shape(L.save())}")
  print(L("[scn:count] next"))
  print("{L.turns()} turns")`,
    want: ['marked', 'marked', 'TurnLimit 2', `history: user[text] assistant[use:mark] user[ok] assistant[use:mark] user[ok] ${NOTE}`, 'history=7', '3 turns'],
  },
  {
    name: 'a question that failed before any tool ran leaves the conversation as it was (B13)',
    body: `
  print(A("[scn:hello] seed"))
  print(how(A.try("[scn:error] go")))
  let typed: Result<int, AgentError> = A.try("[scn:words] how many")
  print(how(typed))
  print("history: {shape(A.save())}")
  print(A("[scn:count] next"))`,
    want: ['hi', 'Failed', 'NoAnswer', 'history: user[text] assistant[text]', 'history=3'],
  },
  {
    name: 'results the model could not take are removed, so the agent can go on (B13)',
    body: `
  print(how(A.try("[scn:then-toobig] go")))
  print("history: {shape(A.save())}")
  print(A.save().len < 1000)
  print(A("[scn:count] next"))`,
    want: ['Failed', `history: user[text] assistant[use:big] user[ok] ${NOTE}`, 'true', 'history=5'],
  },
)

const INTERRUPTED = `assistant[use:slow] user[err] ${NOTE}`
CASES.push(
  {
    name: 'a timeout during a tool call: the call is answered "interrupted" and the agent goes on (B5)',
    body: `
  print(A("[scn:hello] seed"))
  let t = spawn A.ask("[scn:slow-4000] go")
  match t.within(1500ms) { Some(s) => print(s), None => print("timed out") }
  print("history: {shape(A.save())}")
  print(A.save().contains("interrupted: the question ended before this call finished"))
  print(A("[scn:count] next"))`,
    want: ['hi', 'timed out', `history: user[text] assistant[text] user[text] ${INTERRUPTED}`, 'true', 'history=7'],
  },
  {
    name: 'a timeout during a tool call of the first question (B5)',
    body: `
  let t = spawn A.ask("[scn:slow-4000] go")
  match t.within(1500ms) { Some(s) => print(s), None => print("timed out") }
  print("history: {shape(A.save())}")
  print(A("[scn:count] next"))`,
    want: ['timed out', `history: user[text] ${INTERRUPTED}`, 'history=5'],
  },
  {
    name: 'a timeout keeps the result of the call that finished and closes the other (B5)',
    body: `
  let t = spawn A.ask("[scn:both-4000] go")
  match t.within(1500ms) { Some(s) => print(s), None => print("timed out") }
  print("history: {shape(A.save())}")
  print(A("[scn:count] next"))`,
    want: ['marked', 'timed out', `history: user[text] assistant[use:mark use:slow] user[ok err] ${NOTE}`, 'history=6'],
  },
  {
    name: 'a task stopped while it asks: the agent answers the next question (B5)',
    body: `
  let t = spawn A.ask("[scn:slow-4000] go")
  sleep(1500ms)
  t.stop()
  print("history: {shape(A.save())}")
  print(A("[scn:count] next"))`,
    want: [`history: user[text] ${INTERRUPTED}`, 'history=5'],
  },
  {
    name: 'a panic in a sub-agent\'s on handler is the parent\'s tool error, and the sub-agent\'s history stays valid (B22)',
    body: `
  print(P("[scn:sub-Q] go"))
  print("history: {shape(Q.save())}")
  print(P("[scn:count] again"))`,
    want: ['marked', 'saw: Error: the handler broke', `history: user[text] assistant[use:mark] user[ok] ${NOTE}`, 'history=5'],
  },
  {
    name: 'a timeout while the model thinks frees the agent at once (B5)',
    // (native and WASI model calls block every task until the reply is in: B10)
    hosts: ['tin run'],
    body: `
  let t = spawn A.ask("[scn:delay-6000] slow model")
  match t.within(1000ms) { Some(s) => print(s), None => print("timed out") }
  let before = now()
  print(A("[scn:hello] quick"))
  print(now() - before < 3000ms)
  print("history: {shape(A.save())}")`,
    want: ['timed out', 'hi', 'true', 'history: user[text] assistant[text]'],
  },
)

CASES.push({
  name: "A.with's options go with that question, also when the agent is busy (B15)",
  body: `
  let a = spawn A.ask("[scn:slow-150] first")
  let b = spawn A.ask("[scn:stop] second")
  let c = spawn A.with { stop: ["ONLY-C"] }.ask("[scn:stop] third")
  print(await a)
  print(await b)
  print(await c)
  // the question is still being made when another task asks the agent
  let d = spawn withLateQuestion()
  sleep(20ms)
  print(A("[scn:stop] plain"))
  print(await d)`,
  want: ['saw: slept 150', 'stop=null', 'stop=["ONLY-C"]', 'stop=null', 'stop=["ONLY-D"]'],
})

CASES.push({
  name: 'a question cancelled while it waits for the agent is never sent (B16)',
  body: `
  let a = spawn A.ask("[scn:slow-200] first")
  let b = spawn A.ask("[scn:hello] SECOND")
  match b.within(50ms) { Some(s) => print(s), None => print("cancelled while waiting") }
  print(await a)
  sleep(100ms)
  print(A("[scn:count] third"))
  print(A.save().contains("SECOND"))`,
  want: ['cancelled while waiting', 'saw: slept 200', 'history=5', 'false'],
}, {
  name: 'a question that left the line is not waited for: no false circle (B16)',
  body: `
  let b = spawn B.ask("[scn:call-latera] b")
  let a = spawn A.ask("[scn:call-leaveb] a")
  print(await a)
  print(await b)`,
  want: ['saw: gave up true', 'saw: ok hi'],
})

CASES.push({
  name: "a helper's tokens count against the budget of the question it works for (B18)",
  body: `
  print(how(Boss.try("[scn:spend-Helper] go")))
  print("{Boss.tokens()} {Helper.tokens()}")
  print("history: {shape(Boss.save())}")
  // asked on its own, the helper has no budget over it
  print(Helper("[scn:count] alone"))`,
  want: ['marked', 'marked', 'OverBudget 250', '110 220', `history: user[text] assistant[use:Helper] user[err] ${NOTE}`, 'history=7'],
})

CASES.push({
  name: 'a saved conversation with an image or a document restores (B20)',
  body: `
  let _ = A.ask([text("[scn:hello] look"), imageUrl("https://example.invalid/x.png")])
  let b = A.fresh()
  print(b.restore(A.save()))
  print(b("[scn:count] again"))`,
  want: ['Ok(2)', 'history=3'],
})

CASES.push({
  name: "restore refuses a conversation with a call that has no result, and another agent's (B21)",
  body: `
  let _ = A("[scn:call-mark] go")
  let good = A.save()
  let b = A.fresh()
  print(b.restore(good.replace("\\"type\\":\\"tool_result\\"", "\\"type\\":\\"text\\"")))
  print(b.restore("\\{\\"tin\\":\\"agent\\",\\"version\\":1,\\"agent\\":\\"A\\",\\"messages\\":[\\{\\"role\\":\\"user\\",\\"content\\":[\\{\\"type\\":\\"tool_result\\",\\"id\\":\\"x\\",\\"text\\":\\"y\\"}]}]}"))
  print(L.restore(good))
  print(b.restore(good))
  print(b("[scn:count] again"))`,
  want: ['marked', BROKEN, BROKEN, `Err("this is a saved conversation of agent A, and this is agent L")`, 'Ok(4)', 'history=5'],
})

CASES.push({
  name: 'system: is read before every model call, and only then (B26)',
  body: `
  print(Dyn.turns())
  print(Dyn("[scn:sys] one"))
  let _ = Seen("[scn:hello] x")
  print(Dyn("[scn:sys] two"))
  print(Dyn("[scn:syscall-bump] three"))
  print(Dyn.fresh()("[scn:sys] four"))
  for i in 0..50 { let a = named("n{i}") }
  let ada = named("ada")
  junk()
  print(ada("[scn:sys] x"))
  print(ada.fresh()("[scn:sys] y"))`,
  want: ['0', 'built', 'system=seen 0', 'built', 'system=seen 1', 'built', 'built', 'system=seen 2', 'built', 'system=seen 2', 'system=user ada', 'system=user ada'],
})

CASES.push({
  name: 'two calls with one id in a reply get ids of their own (S4)',
  body: `
  let _ = A("[scn:dupid] go")
  print(A.save().contains("\\"same_2\\""))
  print(A("[scn:count] again"))`,
  want: ['marked', 'marked', 'true', 'history=6'],
})

CASES.push({
  name: "a panic in a sub-agent's on text handler while its reply streams is the parent's tool error (B22)",
  body: `
  print(Over("[scn:stream-W] go"))
  print("history: {shape(W.save())}")
  print(Over("[scn:count] again"))`,
  want: ['saw: Error: the text handler broke', 'history: ', 'history=5'],
}, {
  name: "a reply that fails after its on text handler panicked is the handler's panic (B22)",
  body: `
  print(Over("[scn:cutstream-W] go"))
  print("history: {shape(W.save())}")
  print(Over("[scn:count] again"))`,
  want: ['saw: Error: the text handler broke', 'history: ', 'history=5'],
}, {
  name: 'a task stopped while its on text handler waits and the reply streams: the agent goes on (B5)',
  body: `
  let t = spawn Dozy.ask("[scn:chunks-3000] go")
  match t.within(1500ms) { Some(s) => print(s), None => print("timed out") }
  print("history: {shape(Dozy.save())}")
  print(Dozy("[scn:count] next"))`,
  want: ['timed out', 'history: ', 'history=1'],
})

CASES.push({
  name: "A.with's options belong to the call, also while its argument waits (B15)",
  body: `
  let t = spawn otherStop()
  let u = spawn askedStop()
  print(Opted.with { stop: ["ONLY-MINE"] }.ask(later(100ms, "[scn:stop] mine")))
  print(await t)
  print(await u)
  let a = spawn stopOne()
  let b = spawn stopTwo()
  print(await a)
  print(await b)`,
  want: ['stop=["ONLY-MINE"]', 'stop=null', 'saw: stop=null', 'stop=["ONE"]', 'stop=["TWO"]'],
}, {
  name: "what A.with gives holds its options for its first question: A itself does not get them (B15)",
  body: `
  let held = Opted.with { stop: ["HELD"] }
  let other = Opted.with { stop: ["OTHER"] }
  print(Opted("[scn:stop] plain"))
  print(held.ask("[scn:stop] held"))
  print(held.ask("[scn:stop] again"))
  print(held.turns() == Opted.turns())
  print(other.fresh()("[scn:stop] fresh"))
  print(other.with { stop: ["LAST"] }.ask("[scn:stop] last"))
  print(other("[scn:stop] other"))
  for i in 0..200 { let _ = Opted.with { stop: ["unused"] } }
  let bo = optedNamed("bo")
  let cy = optedNamed("cy").fresh()
  junk()
  print(bo("[scn:stop] bo"))
  print(cy("[scn:stop] cy"))`,
  want: ['stop=null', 'stop=["HELD"]', 'stop=null', 'true', 'stop=["OTHER"]', 'stop=["LAST"]', 'stop=["OTHER"]', 'stop=["bo"]', 'stop=["cy"]'],
})

CASES.push({
  name: 'a question with a large prompt and large arguments that overflowed leaves a short record (B13)',
  body: `
  print(how(Full.try("[scn:hello] before")))
  print(how(Full.try("[scn:bigarg-6000] " + "p".repeat(3000))))
  print("history: {shape(Full.save())}")
  print(Full.save().len < 1600)
  print(Full.save().contains("It called: note."))
  print(Full("[scn:fits-6000] after"))`,
  want: ['ok', 'Failed', 'history: user[text] assistant[text] user[text] assistant[text]', 'true', 'true', 'fits'],
}, {
  name: 'many short results that overflowed leave a short record, and the agent goes on (B13)',
  body: `
  print(how(Full.try("[scn:full-6000] read")))
  print("history: {shape(Full.save())}")
  print(Full.save().len < 800)
  print(Full.save().contains("It called: page ("))
  print(Full("[scn:fits-6000] after"))`,
  want: ['Failed', 'history: user[text] assistant[text]', 'true', 'true', 'fits'],
}, {
  name: 'what an unanswered question left is shortened when a later question overflows on it (B13)',
  body: `
  print(how(Capped.try("[scn:full-100000] read")))
  print(Capped.save().len > 6000)
  print(how(Capped.try("[scn:fits-6000] a")))
  print("history: {shape(Capped.save())}")
  print(Capped("[scn:fits-6000] b"))`,
  want: ['TurnLimit 7', 'true', 'Failed', 'history: user[text] assistant[text]', 'fits'],
})

const PROGRAM = DECLS + CASES.map((c, i) => `\nfn case${i}() {${c.body}\n}`).join('\n') + `

fn main() {
  let which = args()[0]
${CASES.map((_, i) => `  if which == "${i}" { case${i}() }`).join('\n')}
}
`

// ── the hosts ────────────────────────────────────────────────────────────

type Run = { status: number | null; stdout: string; stderr: string }
function run(cmd: string, args: string[], env: Record<string, string>): Promise<Run> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    const timer = setTimeout(() => (stderr += '\n(killed after 20 s)', p.kill('SIGKILL')), 20_000)
    p.on('close', (status) => (clearTimeout(timer), resolve({ status, stdout, stderr })))
  })
}

const source = join(dir, 'exits.tin')
writeFileSync(source, PROGRAM)

const HOSTS: { name: string; skip: string | false; build(): (i: number, env: Record<string, string>) => Promise<Run> }[] = [
  { name: 'tin run', skip: false, build: () => (i, env) => run(tin, ['run', source, String(i)], env) },
  {
    name: 'native',
    skip: !nativeAvailable() ? 'wasm2c (wabt) is not installed' : !findMbedtls() ? 'Mbed TLS is not installed' : false,
    build() {
      const exe = join(dir, 'exits')
      const b = spawnSync(tin, ['build', source, '--native', '-o', exe], { encoding: 'utf8' })
      assert.equal(b.status, 0, b.stderr)
      return (i, env) => run(exe, [String(i)], env)
    },
  },
  {
    name: 'wasi',
    skip: !wasmtime && 'wasmtime is not installed',
    build() {
      const mod = join(dir, 'exits.wasm')
      const b = spawnSync(tin, ['build', source, '--target', 'wasi', '-o', mod], { encoding: 'utf8' })
      assert.equal(b.status, 0, b.stderr)
      return (i, env) => run(wasmtime!, ['run', '-S', 'http', ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]), mod, String(i)], env)
    },
  },
]

for (const host of HOSTS) {
  test(`exit paths keep every history valid: ${host.name}`, { skip: host.skip }, async (t) => {
    const exec = host.build()
    for (const [i, c] of CASES.entries()) {
      if (c.hosts && !c.hosts.includes(host.name)) continue
      await t.test(c.name, async () => {
        const seen: Seen = { bad: [], requests: [] }
        const server = fakeModel(seen)
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
        const env = { OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, OPENAI_API_KEY: 'test-key' }
        try {
          const r = await exec(i, env)
          assert.deepEqual({ bad: seen.bad, out: r.stdout.split('\n').slice(0, -1), err: r.stderr, status: r.status }, { bad: [], out: c.want, err: '', status: 0 })
        } finally {
          server.close()
          server.closeAllConnections()
        }
      })
    }
  })
}
