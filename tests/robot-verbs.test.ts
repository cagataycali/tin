// A robot's verbs as an agent's tools (src/robot-prelude.ts robot_observe, robot_reach, robot_hold, robot_run,
// robot_estop): `arm.ask(Pilot, goal, policies: [...])` lends them for one question; `agent Pilot { tools: [Arm.verbs] }`
// lists them for good, acting on the robot lent to it, else on the one the program opened last. The model here is the
// scripted mock: it calls the tools a test gives it, in order, and the test reads what each answered.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile, CompileError } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'
import type { Chat } from '../src/models.ts'

type Call = { name: string, input: unknown }
/** A model that makes these tool calls one per turn, then answers with what the last one gave back. */
function scripted(calls: Call[]) {
  const seen: { tools: string[], results: string[] } = { tools: [], results: [] }
  let i = 0
  const chat: Chat = async (req) => {
    if (i === 0) seen.tools = req.tools.map((t) => t.name)
    const last = req.messages[req.messages.length - 1]
    for (const b of Array.isArray(last?.content) ? last.content : []) if (b.type === 'tool_result') seen.results.push(b.text)
    if (i < calls.length) {
      const c = calls[i++]
      return { content: [{ type: 'tool_use', id: `t${i}`, name: c.name, input: c.input }], stop: 'tool_use', inputTokens: 1, outputTokens: 1 }
    }
    i = 0
    return { content: [{ type: 'text', text: 'done' }], stop: 'end', inputTokens: 1, outputTokens: 1 }
  }
  return { chat, seen }
}

async function run(src: string, calls: Call[], approve: (...a: any[]) => Promise<boolean> = async () => true) {
  const m = scripted(calls)
  let out = ''
  const asked: string[] = []
  const instance = await instantiate(compile(src).wasm, { write: (t: string) => (out += t), models: () => ({ chat: m.chat, model: 'scripted' }), approve: async (...a: any[]) => { asked.push(JSON.stringify(a)); return approve(...a) } } as any)
  await instance.run()
  return { out, seen: m.seen, asked }
}

const WAVE = 'fn wave(): Policy => sequence([step(Pose { shoulder_pan: 20deg }, 200ms), step(Pose { shoulder_pan: 0deg }, 200ms)])\n'

test('arm.ask lends the verbs for one question: the agent sees them, moves through the gate, is refused, runs a skill', async () => {
  const r = await run(WAVE + `robot Arm = so101 { skills: [wave] }
agent Pilot { model: "x" }
fn main() {
  var arm = Arm()
  print(arm.ask(Pilot, "wave, then point right", policies: [hold()]))
  print(arm.observe().get("elbow_flex").unwrap() > 0.2rad)
}`, [
    { name: 'robot_observe', input: {} },
    { name: 'robot_reach', input: { targets: [{ joint: 'elbow_flex', rad: 0.3 }], seconds: 0.5 } },
    { name: 'robot_reach', input: { targets: [{ joint: 'elbow_flex', rad: 9 }], seconds: 0.5 } },
    { name: 'robot_run', input: { name: 'wave', seconds: 1 } },
    { name: 'robot_run', input: { name: 'p0', seconds: 0.2 } },
    { name: 'robot_run', input: { name: 'dance', seconds: 1 } },
  ])
  assert.equal(r.out, 'done\ntrue\n')
  assert.deepEqual(r.seen.tools, ['robot_observe', 'robot_reach', 'robot_hold', 'robot_run', 'robot_estop'])
  assert.match(r.seen.results[0], /^Arm \(so101\) at time 0ms\. Joints:\n- shoulder_pan: at 0\.0 rad, may go -1\.91986\.\.1\.91986 rad, at most 4\.0 rad\/s\n/)
  assert.match(r.seen.results[0], /It runs by name: wave, p0 \(hold\(\)\)$/)
  assert.match(r.seen.results[1], /^moved; the joints are at \(rad\): shoulder_pan 0\.0, shoulder_lift 0\.0, elbow_flex 0\.2\d+/)
  assert.equal(r.seen.results[2], 'refused: elbow_flex target 9rad is outside its range -1.69rad..1.69rad')
  assert.match(r.seen.results[3], /^ran wave: \d+ steps, stopped by steps$/)
  assert.match(r.seen.results[4], /^ran p0: 10 steps, stopped by steps$/)
  assert.equal(r.seen.results[5], "refused: there is no skill or policy 'dance' (robot_observe lists what it runs)")
  // one approval to move it, before the agent started; and one for each run, by name
  assert.equal(r.asked.filter((a) => a.includes('robotMotion')).length, 1)
  assert.equal(r.asked.filter((a) => a.includes('robot_run')).length, 3)
})

test('declined, the agent can look but not move; e-stopped, it is told only a person resumes it', async () => {
  const r = await run(`robot Arm = so101
agent Pilot { model: "x" }
fn main() {
  var arm = Arm()
  print(arm.ask(Pilot, "move"))
}`, [
    { name: 'robot_reach', input: { targets: [{ joint: 'elbow_flex', rad: 0.3 }], seconds: 0.5 } },
    { name: 'robot_observe', input: {} },
  ], async () => false)
  assert.equal(r.seen.results[0], 'refused: the person did not approve moving Arm')
  assert.match(r.seen.results[1], /^Arm \(so101\)/)
  const s = await run(`robot Arm = so101
agent Pilot { model: "x" }
fn main() {
  var arm = Arm()
  print(arm.ask(Pilot, "stop it"))
  print(arm.stopped())
}`, [
    { name: 'robot_estop', input: {} },
    { name: 'robot_reach', input: { targets: [{ joint: 'elbow_flex', rad: 0.1 }], seconds: 0.2 } },
  ])
  assert.equal(s.seen.results[0], 'e-stopped: every joint holds, and only a person can resume it')
  assert.equal(s.seen.results[1], 'refused: Arm is e-stopped; only a person can resume it')
  assert.equal(s.out, 'done\ntrue\n')
})

test('agent Pilot { tools: [Arm.verbs] }: the verbs act on the robot opened last, and on the one lent while it is', async () => {
  const r = await run(`robot Arm = so101
agent Pilot { model: "x", tools: [Arm.verbs] }
fn main() {
  var a = Arm()
  var b = Arm()
  b.safe("elbow_flex", 0rad, 0.1rad)
  print(Pilot("move"))
  print(a.ask(Pilot, "move again"))
  print("{a.observe().get("elbow_flex").unwrap() > 0.2rad} {b.observe().get("elbow_flex").unwrap() > 0.2rad}")
}`, [
    // each question makes this one call (the script starts over after its answer)
    { name: 'robot_reach', input: { targets: [{ joint: 'elbow_flex', rad: 0.3 }], seconds: 0.3 } },
  ])
  // b was opened last: its safe bounds refuse the move; a, lent, moves
  assert.equal(r.seen.results[0], 'refused: elbow_flex target 0.3rad is outside its safe bounds 0rad..0.1rad')
  assert.match(r.seen.results[1], /^moved;/)
  assert.equal(r.out, 'done\ndone\ntrue false\n')
})

test('a robot verb names a robot the program declares; a program without one lends nothing', () => {
  const err = (src: string) => {
    try { compile(src) } catch (e) { if (e instanceof CompileError) return e.diagnostic.message; throw e }
    throw new Error('compiled')
  }
  assert.equal(err('robot Arm = so101\nagent P { model: "mock", tools: [Bot.verbs] }\nfn main() { print(P("x")) }'), "unknown tool 'Bot.verbs'")
  const imports = (src: string) => WebAssembly.Module.imports(new WebAssembly.Module(compile(src).wasm as BufferSource)).map((i) => i.name)
  assert.ok(!imports('robot Arm = so101\nfn main() {\n  var a = Arm()\n  a.act(Pose { elbow_flex: 0.1rad })\n}').includes('robot_lend'))
})
