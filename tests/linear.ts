// A check that work grows with the length, not with its square, that holds on a loaded machine: it runs the work at n
// pieces and at 8n and compares the two, so a slow machine changes both alike. Linear work grows about 8 times, quadratic
// work towards 64 times. With pieces of 400 bytes a copy per piece is tens of gigabytes at 8n and outweighs everything
// else. The fixed allowance covers timer noise on runs of a few milliseconds.

import assert from 'node:assert/strict'

const SMALL = 2000
const TIMES = 8
const ALLOWED = 16
const NOISE_MS = 250

/** The best of a few runs of work(n), in ms: other processes can only make a run slower. */
async function best(work: (n: number) => Promise<void>, n: number, runs: number): Promise<number> {
  let least = Infinity
  for (let i = 0; i < runs; i++) {
    const from = performance.now()
    await work(n)
    least = Math.min(least, performance.now() - from)
  }
  return least
}

export async function growsLinearly(work: (n: number) => Promise<void>, what: string): Promise<void> {
  await work(10) // compiled and warm before anything is timed
  const small = await best(work, SMALL, 3)
  let large = await best(work, SMALL * TIMES, 1)
  const limit = ALLOWED * small + NOISE_MS
  // one slow run proves nothing on a busy machine
  if (large >= limit) large = Math.min(large, await best(work, SMALL * TIMES, 2))
  assert.ok(large < limit, `${what}: ${SMALL} pieces took ${small.toFixed(0)} ms and ${SMALL * TIMES} took ${large.toFixed(0)} ms (limit ${limit.toFixed(0)} ms): the work grows with the square of the length`)
}
