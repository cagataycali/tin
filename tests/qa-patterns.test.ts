// Tuple patterns in match (QA lane): `match (state, event) { (Idle, Go(t)) => ... }`.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, CompileError } from '../src/compiler.ts'
import { lines } from './helpers.ts'

const err = (src: string) => {
  try {
    compile(src, 'x.tin')
  } catch (e) {
    if (e instanceof CompileError) return e.diagnostic
    throw e
  }
  assert.fail('expected a compile error')
}

test('tuple patterns: a state machine matches (state, event), with bindings, guards and _ (QA repro)', async () => {
  // repro: `match (s, e) { (Idle, Go(t)) => ... }` failed with "expected a pattern, found '('"
  const src = `type State = | Idle | Moving { target: float } | Fault(string) | Done
type Event = | Go(float) | Tick | Error(string) | Reset
fn step(s: State, e: Event, at: float): State => match (s, e) {
  (Idle, Go(t)) => Moving { target: t }
  (Moving { target }, Tick) => if at >= target { Done } else { Moving { target } }
  (_, Error(m)) => Fault(m)
  (Fault(_), Reset) | (Done, Reset) => Idle
  (other, _) => other
}
fn main() {
  var s = Idle
  var at = 0.0
  for e in [Go(1.0), Tick, Tick, Error("stop"), Reset] {
    s = step(s, e, at)
    at += 0.6
    print(s)
  }
  let t = (1, "x", Some(2))
  print(match t { (0, _, _) => "zero", (n, s, Some(k)) if k > 1 => "{n}{s}{k}", (_, _, _) => "other" })
  print(match (1, 2) { (a, b) => a + b })
  print(match 5 { (x) => x })
}`
  // or-patterns are not part of Tin: write the arms separately
  const fixed = src.replace('  (Fault(_), Reset) | (Done, Reset) => Idle\n', '  (Fault(_), Reset) => Idle\n  (Done, Reset) => Idle\n')
  assert.deepEqual(await lines(fixed), ['Moving { target: 1.0 }', 'Moving { target: 1.0 }', 'Done', 'Fault("stop")', 'Idle', '1x2', '3', '5'])
})

test('tuple patterns: exhaustiveness names a missing case, tin fix adds it; redundancy and arity are errors', () => {
  const d = err('type L = | Red | Green\nfn f(a: bool, l: L): int => match (a, l) {\n  (true, Red) => 1\n  (false, _) => 2\n}\nfn main() { print(f(true, Green)) }\n')
  assert.match(d.message, /match is not exhaustive: missing \(true, Green\)/)
  assert.match(d.fix!.text, /\(true, Green\) => panic/)
  assert.match(err('fn f(a: bool, b: bool): int => match (a, b) {\n  (_, _) => 1\n  (true, true) => 2\n}\nfn main() { print(f(true, true)) }\n').message, /can never match|already handled/)
  assert.match(err('fn main() { print(match (1, 2) { (a, b, c) => a }) }\n').message, /this tuple has 2 items, but the pattern has 3/)
  assert.match(err('fn main() { print(match 3 { (a, b) => a }) }\n').message, /this pattern is a tuple, but the value is int/)
})
