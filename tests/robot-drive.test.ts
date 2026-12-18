// An agent drives a robot: arm.drive(agent, goal, turns). The program holds the robot; the model proposes
// typed RobotCommands; every step passes the safety gate as an agent's write (refused, never clipped); the
// operator approves the whole drive once through the guarded tool robotMotion.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runTin } from './helpers.ts'
import type { Block, Chat, ChatRequest } from '../src/models.ts'

function scripted(replies: unknown[], seen: ChatRequest[] = []) {
  let i = 0
  const chat: Chat = async (req) => {
    seen.push(structuredClone({ ...req, onText: undefined }))
    const r = replies[Math.min(i++, replies.length - 1)]
    // a typed reply arrives as a call of the loop's answer tool
    const content: Block[] = [{ type: 'tool_use', id: `a${i}`, name: 'answer', input: r }]
    return { content, stop: 'tool_use', inputTokens: 10, outputTokens: 5 }
  }
  return { models: () => ({ chat, model: 'scripted' }), seen }
}
const cmd = (targets: Record<string, number>, seconds = 1, done = false, note = '') => ({ targets: Object.entries(targets).map(([joint, rad]) => ({ joint, rad })), seconds, done, note })

const SRC = (setup = '') => `robot Arm = so101
agent Driver { model: "x" }
fn main() {
  var arm = Arm()
${setup}
  let d = arm.drive(Driver, "wave", 5)
  print("{d.turns} {d.moved} {d.refused} {d.approved} {d.done}")
  print(d.final.at("shoulder_pan").rad())
  print(d.notes)
}
`
const yes = async () => true

test('the agent moves the robot; done ends the drive; one approval for the whole drive', async () => {
  const asked: string[] = []
  const s = scripted([cmd({ shoulder_pan: 0.5 }, 1, false, 'raise'), cmd({ shoulder_pan: -0.5 }, 1), cmd({}, 0, true, 'waved')])
  const r = await runTin(SRC(), { models: s.models, approve: async (tool, input) => (asked.push(`${tool} ${JSON.stringify(input)}`), true) } as any)
  assert.equal(r.error, undefined, r.error)
  const out = r.out.trim().split('\n')
  assert.equal(out[0], '3 2 0 true true')
  assert.ok(Math.abs(Number(out[1]) + 0.5) < 0.05, out[1]) // the servo lags the end of the ramp by a few hundredths
  assert.equal(out[2], '["raise", "waved"]')
  assert.equal(asked.length, 1)
  assert.match(asked[0], /^robotMotion .*drives Arm \(so101\) toward: wave; at most 5 commands/)
  // the agent saw the joints with their bounds and speeds, and the result of its last command
  const prompt = (q: ChatRequest) => JSON.stringify(q.messages.filter((m) => m.role === 'user').at(-1))
  assert.match(prompt(s.seen[0]), /shoulder_pan: at 0\.0 rad, may go -1\.91986\.\.1\.91986 rad, at most 4\.0 rad\/s/)
  assert.match(prompt(s.seen[1]), /Last command: moved; the joints below show where they are now/)
})

test('without approval nothing moves and no model is asked', async () => {
  const s = scripted([cmd({ shoulder_pan: 0.5 })])
  const r = await runTin(SRC(), { models: s.models } as any)
  assert.equal(r.error, undefined, r.error)
  assert.equal(r.out.split('\n')[0], '0 0 0 false false')
  assert.equal(s.seen.length, 0)
  const n = await runTin(SRC(), { models: s.models, approve: async () => false } as any)
  assert.equal(n.out.split('\n')[0], '0 0 0 false false')
})

test('an agent is refused, never clipped: outside the range, outside the safe bounds, too fast, unknown joint, a validator', async () => {
  const s = scripted([
    cmd({ shoulder_pan: 3 }),                // outside the hard range
    cmd({ elbow_flex: 1 }),                  // outside arm.safe(-0.5..0.5)
    cmd({ shoulder_pan: 1.5 }, 0.02),        // 1.5 rad in 20 ms: faster than 4 rad/s
    cmd({ elbo: 0.1 }),                      // no such joint
    cmd({ gripper: 1 }),                     // the validator says no
  ])
  const r = await runTin(SRC(`  arm.safe("elbow_flex", -0.5rad, 0.5rad)
  arm.validate((p, o) => if p.get("gripper").or(0rad) > 0.5rad { Some("gripper too wide") } else { None })`), { models: s.models, approve: yes } as any)
  assert.equal(r.error, undefined, r.error)
  const out = r.out.trim().split('\n')
  assert.equal(out[0], '5 0 5 true false')
  assert.equal(Number(out[1]), 0)
  const last = (i: number) => JSON.stringify(s.seen[i].messages.filter((m) => m.role === 'user').at(-1))
  assert.match(last(1), /refused: shoulder_pan target 3rad is outside its range/)
  assert.match(last(2), /refused: elbow_flex target 1rad is outside its safe bounds -0\.5rad\.\.0\.5rad/)
  assert.match(last(3), /refused: shoulder_pan would move .* in one 20ms step; the most is 0\.08rad/)
  assert.match(last(4), /refused: Arm has no joint 'elbo'/)
})

test('a move refused halfway stops where it is, and estop ends the drive', async () => {
  const s = scripted([cmd({ shoulder_pan: 1 }, 1)])
  const r = await runTin(SRC(`  arm.validate((p, o) => if o.at("shoulder_pan") > 0.5rad { Some("too far") } else { None })`), { models: s.models, approve: yes } as any)
  const out = r.out.trim().split('\n')
  assert.equal(out[0], '5 0 5 true false')
  const at = Number(out[1])
  assert.ok(at > 0.45 && at < 0.6, out[1])
  const e = await runTin(SRC('  arm.estop()'), { models: s.models, approve: yes } as any)
  assert.equal(e.out.split('\n')[0], '0 0 0 true false')
})

test('tools: [arm.tool()] says why an agent drives the robot instead of holding it, and how', async () => {
  const { compile, CompileError } = await import('../src/compiler.ts')
  try {
    compile('robot Arm = so101\nagent Driver { model: "x", tools: [arm.tool()] }\nfn main() {}\n', 't.tin')
    assert.fail('compiled')
  } catch (e: any) {
    assert.ok(e instanceof CompileError, String(e))
    assert.match(e.message, /tools name fns or agents; 'arm\.…' would hand the agent a copy of a value/)
    assert.match(JSON.stringify(e.diags ?? e.message), /arm\.drive\(Driver, goal, turns\)/)
  }
})

test('a last move sent together with done is made, then the drive ends (small models answer that way)', async () => {
  const s = scripted([cmd({ shoulder_pan: 0.4 }, 0.5, true, 'there')])
  const r = await runTin(SRC(), { models: s.models, approve: yes } as any)
  assert.equal(r.error, undefined, r.error)
  const out = r.out.trim().split('\n')
  assert.equal(out[0], '1 1 0 true true')
  assert.ok(Number(out[1]) > 0.3, out[1]) // on its way to 0.4 (the joint follows its target)
})

test('done with a refused move does not end the drive: the agent hears why', async () => {
  const s = scripted([cmd({ shoulder_pan: 99 }, 0.5, true), cmd({}, 0, true)])
  const r = await runTin(SRC(), { models: s.models, approve: yes } as any)
  assert.equal(r.error, undefined, r.error)
  assert.equal(r.out.trim().split('\n')[0], '2 0 1 true true')
})
