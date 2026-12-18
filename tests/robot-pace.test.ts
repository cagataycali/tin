// Paced runs and the watchdog (src/robot-prelude.ts Pacer, arm.realtime / arm.watchdog): the rules of the reference's
// run/pace.py (https://github.com/strands-labs/robots), checked on a clock of the test's own (RuntimeOptions.clock),
// so nothing waits for real and every count is exact. A policy "works" by sleeping on that clock.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, runTin } from './helpers.ts'

/** now() and sleep() in milliseconds; every sleep wakes `late` ms late, as a real one does, and a yield
 * (sleep(0s), the pacer's spin) lets 1/64 ms pass, so a spin overshoots its target by less than that. */
const YIELD = 1 / 64
function clock(late = 0, t0 = 1000) {
  const c = { t: t0, now: () => c.t, sleep: (ms: number) => { c.t += ms > 0 ? ms + late : YIELD } }
  return c
}

// a policy that works work[k] ms on tick k, prints when each tick starts ("s") and each write lands ("w", from a
// validator: it runs after the write's wait), and waves the shoulder
const prog = (work: number[], setup: string, hz = 50, after = '') => `robot Arm = so101
fn main() {
  var arm = Arm()
  ${setup}
  let work = [${work.map((w) => `${w}.0`).join(', ')}]
  arm.validate((p, o) => {
    print("w {now() / 1ms}")
    None
  })
  let r = arm.run(policy(o => {
    let k = int(round(o.t / 1s * ${hz}.0))
    print("s {now() / 1ms}")
    if k < work.len { sleep(work[k] * 1ms) }
    Some(Pose { shoulder_pan: 0.3rad * sin(o.t / 1s * 2.0) })
  }), ${work.length / hz * 1000}ms, ${hz}Hz)
  print("r {r.steps} {r.misses} {r.late / 1ms} {r.stoppedBy}")
  ${after}
}
`
// after a fault: is every joint's target where the joint is?
const HELD = 'var held = true\n  for n in arm.jointNames() { if arm.target().get(n) != arm.observe().get(n) { held = false } }\n  print(held)'
function parse(out: string[]) {
  const s = out.filter((l) => l.startsWith('s ')).map((l) => Number(l.slice(2)))
  const w = out.filter((l) => l.startsWith('w ')).map((l) => Number(l.slice(2)))
  const [, steps, misses, late, ...why] = out.find((l) => l.startsWith('r '))!.split(' ')
  return { s, w, steps: Number(steps), misses: Number(misses), late: Number(late), why: why.join(' ') }
}

test('a run on the world clock never waits and is never late (realtime off by default)', async () => {
  const c = clock()
  const r = parse(await lines(prog([5, 5, 300, 5], ''), { clock: c }))
  assert.equal(r.steps, 4)
  assert.equal(r.misses, 0)
  assert.equal(r.late, 0)
  // no wait was added: only the policy's own 315 ms passed
  assert.equal(c.t - 1000, 315)
})

test('paced: ticks start one period apart and writes are never closer than one period', async () => {
  const c = clock()
  const r = parse(await lines(prog(Array(20).fill(3), 'arm.realtime(SkipLate)'), { clock: c }))
  assert.equal(r.steps, 20)
  assert.equal(r.misses, 0)
  for (let i = 1; i < r.s.length; i++) assert.ok(Math.abs(r.s[i] - r.s[i - 1] - 20) <= YIELD + 1e-9, `tick ${i} start`)
  for (let i = 1; i < r.w.length; i++) assert.ok(r.w[i] - r.w[i - 1] > 20 - YIELD - 1e-6, `write ${i}`)
})

test('a stall is one miss, measured from the write that landed, and the grid re-phases (reference test_k3)', async () => {
  // every sleep wakes 1 ms late, the policy's too: 6 ms of work a tick, 301 ms at tick 10
  const work = Array.from({ length: 50 }, (_, k) => (k === 10 ? 300 : 5))
  const r = parse(await lines(prog(work, 'arm.realtime(SkipLate)'), { clock: clock(1) }))
  assert.equal(r.steps, 50)
  assert.equal(r.misses, 1)
  assert.ok(Math.abs(r.late - (301 - 20)) <= 2, `late ${r.late}`)
  assert.equal(r.why, 'steps')
})

test('random work: misses = writes past their tick start + one period, writes ≥ one period apart', async () => {
  let seed = 7
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
  for (let run = 0; run < 12; run++) {
    const n = 2 + Math.floor(rnd() * 30)
    const stall = rnd() < 0.5
    const work = Array.from({ length: n }, () => Math.round(rnd() * (stall ? 60 : 25)))
    const r = parse(await lines(prog(work, 'arm.realtime(SkipLate)'), { clock: clock() }))
    assert.equal(r.steps, n)
    // printed times are the pacer's targets plus the spin's overshoot (at most one YIELD): a tick's start is its grid
    // point, a held write its floor
    let lo = 0, hi = 0
    for (let i = 0; i < r.w.length; i++) {
      if (r.w[i] > r.s[i] + 20 + YIELD + 1e-6) lo++
      if (r.w[i] > r.s[i] - YIELD + 20 + 1e-6) hi++
    }
    assert.ok(r.misses >= lo && r.misses <= hi, `run ${run}: ${r.misses} misses, expected ${lo}..${hi}; work ${work}`)
    for (let i = 1; i < r.w.length; i++) assert.ok(r.w[i] - r.w[i - 1] > 20 - YIELD - 1e-6, `run ${run} write ${i}`)
  }
})

test('a hold moves the grid one period on without a miss', async () => {
  const src = `robot Arm = so101
fn main() {
  var arm = Arm()
  arm.realtime(FaultLate)
  let r = arm.run(policy(o => {
    print("s {now() / 1ms}")
    if o.t > 20ms && o.t < 90ms { None } else { Some(Pose { elbow_flex: 0.2rad }) }
  }), 200ms, 50Hz)
  print("r {r.steps} {r.holds} {r.misses} {r.stoppedBy}")
}
`
  const out = await lines(src, { clock: clock() })
  const s = out.filter((l) => l.startsWith('s ')).map((l) => Number(l.slice(2)))
  assert.equal(out.at(-1), 'r 10 3 0 steps')
  for (let i = 1; i < s.length; i++) assert.ok(Math.abs(s[i] - s[i - 1] - 20) <= YIELD + 1e-9)
})

test('FaultLate ends the run at the late tick, holding every joint where it is', async () => {
  const work = [2, 2, 2, 90, 2, 2]
  const out = await lines(prog(work, 'arm.realtime(FaultLate)', 50, HELD), { clock: clock() })
  const r = parse(out)
  assert.equal(r.steps, 4)
  assert.equal(r.misses, 1)
  assert.match(r.why, /^fault: tick 3 ended 70ms past its deadline$/)
  assert.equal(out.at(-1), 'true')
})

test('the watchdog: a stall longer than its timeout is never written; the run faults and holds', async () => {
  const work = [2, 2, 2, 150, 2, 2]
  const out = await lines(prog(work, 'arm.realtime(SkipLate)\n  arm.watchdog(100ms)', 50, HELD), { clock: clock() })
  const r = parse(out)
  // ticks 0..2 wrote (the last at 42 ms); tick 3 started on its grid point (60 ms) and its action came at 210 ms:
  // 168 ms without a command, so it never reached the gate
  assert.equal(r.steps, 3)
  assert.equal(r.w.length, 3)
  assert.match(r.why, /^fault: watchdog: 168ms without a command \(timeout 100ms\) at tick 3$/)
  assert.equal(out.at(-1), 'true')
  // under the timeout: no fault
  const ok = parse(await lines(prog([2, 2, 60, 2], 'arm.realtime(SkipLate)\n  arm.watchdog(100ms)'), { clock: clock() }))
  assert.equal(ok.why, 'steps')
  assert.equal(ok.misses, 1)
})

test('a watchdog no longer than one tick is refused; a negative timeout panics', async () => {
  const r = await runTin(prog([1], 'arm.realtime(SkipLate)\n  arm.watchdog(20ms)'), { clock: clock() })
  assert.equal(r.kind, 'panic')
  assert.match(r.error!, /the watchdog timeout 20ms is not longer than one tick at 50Hz/)
  const neg = await runTin(prog([1], 'arm.watchdog(0s - 1ms)'), { clock: clock() })
  assert.match(neg.error!, /a watchdog timeout is a finite time of 0s or more/)
})

test('paced and virtual runs of the built-in world give the same tape', async () => {
  const src = (setup: string) => `robot Arm = so101
fn main() {
  var arm = Arm()
  ${setup}
  let r = arm.run(policy(o => Some(Pose { shoulder_pan: 0.5rad * sin(o.t / 1s * 2.0) })), 1s, 50Hz)
  print(r.tape.json().stringify())
}
`
  const [paced] = await lines(src('arm.realtime(SkipLate)'), { clock: clock(1) })
  const [plain] = await lines(src(''))
  assert.equal(paced, plain)
})

test('on the real clock a paced second at 50 Hz takes about a second', async () => {
  const t = performance.now()
  const out = await lines(`robot Arm = so101
fn main() {
  var arm = Arm()
  arm.realtime(SkipLate)
  let r = arm.run(policy(o => Some(Pose { shoulder_pan: 0.2rad })), 1s, 50Hz)
  print("{r.steps}")
}
`)
  const ms = performance.now() - t
  assert.equal(out[0], '50')
  // 49 periods between the first and the last tick, plus compile time
  assert.ok(ms >= 970, `${ms} ms`)
})
