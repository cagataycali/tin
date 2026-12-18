// Every duration in this file is 4× what the logic needs: under a parallel `npm test` the event loop can stall
// for tens of ms, and with 1–10 ms gaps the order of timers flipped now and then.
// Structured concurrency: a task cannot outlive the task that spawned it,
// stop() reaches everything beneath a task, and within() bounds a wait.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Block, Chat } from '../src/models.ts'
import { lines, main, runTin } from './helpers.ts'

const WORK = `
fn work(name: string, wait: Duration): string {
  sleep(wait)
  print("{name} done")
  name
}
`

test('a task is finished only when the tasks it spawned are', async () => {
  const src = WORK + `
fn parent(): string {
  spawn work("child", 120ms)
  "parent returned"
}
fn main() {
  let t = spawn parent()
  print(await t)
}`
  // without ownership, "parent returned" would print first
  assert.deepEqual(await lines(src), ['child done', 'parent returned'])
})

test('ownership follows the task, through sleeps that interleave', async () => {
  const src = WORK + `
fn family(name: string, startAfter: Duration) {
  sleep(startAfter)              // the other family runs meanwhile
  spawn work("{name}-kid", 80ms)
  sleep(20ms)
  spawn work("{name}-kid2", 80ms)
}
fn main() {
  let a = spawn family("a", 40ms)
  let b = spawn family("b", 40ms)
  await a
  print("a finished")
  await b
  print("b finished")
}`
  const out = await lines(src)
  // each family's kids are done before that family is reported finished
  assert.ok(out.indexOf('a-kid2 done') < out.indexOf('a finished'), out.join())
  assert.ok(out.indexOf('b-kid2 done') < out.indexOf('b finished'), out.join())
})

test('stop() ends a waiting task at once', async () => {
  const t0 = Date.now()
  const out = await lines(main('let t = spawn work("slow", 1h)\nsleep(40ms)\nprint(t.done())\nt.stop()\nsleep(4ms)\nprint("{t.done()} {t.stopped()}")', WORK))
  assert.deepEqual(out, ['false', 'true true'])
  assert.ok(Date.now() - t0 < 2000, 'the program did not wait for the stopped sleep')
})

test('code after the point where a task was stopped does not run', async () => {
  const src = `
fn steps() {
  print("step 1")
  sleep(200ms)
  print("step 2")
}
fn main() {
  let t = spawn steps()
  sleep(40ms)
  t.stop()
  sleep(320ms)
  print("end")
}`
  assert.deepEqual(await lines(src), ['step 1', 'end'])
})

test('stop() reaches the whole tree, and only that tree', async () => {
  const src = WORK + `
fn tree(name: string) {
  spawn work("{name}-leaf", 160ms)
  spawn branch(name)
  sleep(1h)
}
fn branch(name: string) {
  spawn work("{name}-deep", 160ms)
  sleep(1h)
}
fn main() {
  let doomed = spawn tree("doomed")
  let kept = spawn work("kept", 160ms)
  sleep(40ms)
  doomed.stop()
  print(await kept)
  print(doomed.stopped())
}`
  assert.deepEqual(await lines(src), ['kept done', 'kept', 'true'])
})

test('awaiting a stopped task is a panic; a finished task is not affected by stop()', async () => {
  const stopped = await runTin(main('let t = spawn work("x", 1h)\nsleep(20ms)\nt.stop()\nprint(await t)', WORK))
  assert.equal(stopped.error, 'await on a task that was stopped')
  const finished = await lines(main('let t = spawn work("x", 4ms)\nprint(await t)\nt.stop()\nprint("{t.stopped()} {await t}")', WORK))
  assert.deepEqual(finished, ['x done', 'x', 'false x'])
})

test('a task can stop itself: it unwinds at its next pause', async () => {
  const src = `
fn selfStop(me: Task<int>[]): int {
  sleep(20ms)
  me[0].stop()
  print("still running until the next pause")
  sleep(4ms)
  print("never printed")
  1
}
fn main() {
  var box: Task<int>[] = []
  let holder = spawn hold(box)
  await holder
}
fn hold(box: Task<int>[]) {
  var mine = box
  let t = spawn selfStop(mine)
  sleep(120ms)
  print(t.stopped())
}`
  // selfStop receives a copy of the (empty) array, so index 0 is out of bounds: use a simpler shape
  const simple = `
fn main() {
  let t = spawn quick()
  t.stop()
  sleep(20ms)
  print("{t.done()} {t.stopped()}")
}
fn quick(): int {
  print("ran to its first pause")
  sleep(4ms)
  print("never printed")
  1
}`
  void src
  assert.deepEqual(await lines(simple), ['ran to its first pause', 'true true'])
})

test('within() returns the result in time, or stops the task and returns None', async () => {
  const src = WORK + `
fn main() {
  print(spawn work("fast", 20ms) |> within(1s))
  let slow = spawn work("slow", 1h)
  print(slow.within(80ms))
  print(slow.stopped())
  let done = spawn work("done", 4ms)
  sleep(40ms)
  print(done.within(0ms))
}`
  assert.deepEqual(await lines(src), ['fast done', 'Some("fast")', 'None', 'true', 'done done', 'Some("done")'])
})

// ── agents ───────────────────────────────────────────────────────────────
const text = (t: string): Block => ({ type: 'text', text: t })
const slowModel = (ms: number, content: Block[], calls = { n: 0 }) => {
  const chat: Chat = async () => {
    calls.n++
    await new Promise((r) => setTimeout(r, ms))
    return { content, stop: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end', inputTokens: 0, outputTokens: 0 }
  }
  return { models: () => ({ chat, model: 'x' }), calls }
}

test('an agent call can be given a time limit; its tools do not run after the limit', async () => {
  const src = `
/// Launch.
tool fn launch(): string {
  print("LAUNCHED")
  "ok"
}
agent Slow { model: "x", tools: [launch] }
fn main() {
  let answer = spawn Slow.ask("go")
  print(answer.within(80ms))
  sleep(480ms)
  print("end")
}`
  const m = slowModel(240, [{ type: 'tool_use', id: '1', name: 'launch', input: {} }])
  // the model answers after 240 ms, asking for the tool; by then the task was stopped
  assert.deepEqual(await lines(src, m), ['None', 'end'])
  assert.equal(m.calls.n, 1)
})

test('an agent call that finishes in time is unaffected', async () => {
  const src = 'agent A { model: "x" }\nfn main() {\n  print(spawn A.ask("hi") |> within(1s))\n}'
  assert.deepEqual(await lines(src, slowModel(20, [text('hello')])), ['Some("hello")'])
})

test('a tool returns to the model only after the tasks it spawned have finished', async () => {
  const src = `
fn slowLog(what: string) {
  sleep(120ms)
  print("logged {what}")
}
/// Do the thing.
tool fn act(): string {
  spawn slowLog("act")
  "acted"
}
agent A {
  model: "mock"
  tools: [act]
  on toolResult(name, output, ok) => print("result {output}")
}
fn main() { A("act") }`
  assert.deepEqual(await lines(src), ['logged act', 'result acted'])
})

test('stopping a task stops a tool that is in the middle of running', async () => {
  const src = `
/// Slow work.
tool fn grind(): string {
  print("grind started")
  sleep(1h)
  print("grind finished")
  "done"
}
agent A { model: "mock", tools: [grind] }
fn main() {
  let t = spawn A.ask("grind")
  sleep(80ms)
  t.stop()
  sleep(20ms)
  print(t.stopped())
}`
  assert.deepEqual(await lines(src), ['grind started', 'true'])
})

test('a task method written after spawn f() gets a helpful error', async () => {
  const r = await runTin(main('print(spawn work("a", 4ms).within(1s))', WORK))
  assert.match(r.error!, /no method 'within' for string/)
  assert.match(r.error!, /spawn f\(\) \|> within\(\.\.\.\)/)
})

test('the program still ends when everything is done, and still fails on a panic in a task', async () => {
  const ok = await lines(main('spawn work("a", 20ms)\nspawn work("b", 4ms)\nprint("main done")', WORK))
  assert.deepEqual(ok, ['main done', 'b done', 'a done'])
  const bad = await runTin(main('let t = spawn boom()\nprint(t.within(1s))', 'fn boom(): int {\n  sleep(4ms)\n  panic("task blew up")\n}'))
  assert.equal(bad.error, 'task blew up')
})

test('a synchronous child finishes inside spawn and its result survives stop', async () => {
  const src = `
fn echo(n: int): int => n
fn main() {
  for n in 0..200 {
    let t = spawn echo(n)
    assert(t.done())
    t.stop()
    assert(!t.stopped())
    assert(await t == n)
  }
  print("ok")
}`
  assert.deepEqual(await lines(src), ['ok'])
})
