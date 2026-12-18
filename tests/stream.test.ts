// Stream<T> (src/prelude.ts): values that arrive over time, one type for a device's events, mesh samples and anything
// a function gives on demand. A stream is a resource: every holder reads the same one. `for x in s` waits for each.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines } from './helpers.ts'

const COUNTER = `resource type Count = { n: int }
fn counter(limit: int): Stream<int> {
  let c = Count { n: 0 }
  stream(wait => {
    if c.n >= limit { return Err("counted to {limit}") }
    c.n += 1
    Ok(Some(c.n))
  })
}
`

test('a stream from a function: for takes every value and ends with the stream; within says why it ended', async () => {
  assert.deepEqual(await lines(COUNTER + `fn main() {
  let s = counter(3)
  for x in s { print(x) }
  print(s.ended())
  print(s.within(1ms))
}`), ['1', '2', '3', 'true', 'Err("the stream has ended")'])
})

test('a stream is one resource: two names read the same values in turn', async () => {
  assert.deepEqual(await lines(COUNTER + `fn main() {
  let a = counter(4)
  let b = a
  print("{a.within(1ms)} {b.within(1ms)} {a.within(1ms)}")
}`), ['Ok(Some(1)) Ok(Some(2)) Ok(Some(3))'])
})

test('within gives Ok(None) when nothing came in time, and the stream goes on', async () => {
  assert.deepEqual(await lines(`resource type Clock = { ticks: int }
fn main() {
  let c = Clock { ticks: 0 }
  let s: Stream<int> = stream(wait => {
    c.ticks += 1
    if c.ticks % 2 == 0 { Ok(Some(c.ticks)) } else { Ok(None) }
  })
  print("{s.within(1ms)} {s.within(1ms)} {s.within(1ms)} {s.within(1ms)}")
}`), ['Ok(None) Ok(Some(2)) Ok(None) Ok(Some(4))'])
})
