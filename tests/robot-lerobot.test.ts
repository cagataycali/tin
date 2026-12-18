// lerobot("zenoh://host:port/<deployment>"): a LeRobot policy server's deployment, run through strands_robots and
// LeRobot's own client for a robot in world: py. Opt-in: TIN_LEROBOT_PYTHON names a Python with
// `strands-robots[mujoco,mesh,lerobot]` (LeRobot 0.7, torch), the checkpoint robotfuel/act_so101_t16b in the Hugging
// Face cache and torchvision's resnet18 weights in the torch cache (the server runs offline). Loopback only, in the
// loopback-only sandbox on macOS.
//
// What it shows: the session is admitted, chunks arrive (the arm holds while the first is on its way), and every
// action reaches this program's gate, which refuses a stranger's action rather than clip it. This checkpoint's first
// moves are faster than the SO-101's 4 rad/s, so the run ends on the gate's refusal, naming the joint.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const python = process.env.TIN_LEROBOT_PYTHON
const cached = existsSync(join(homedir(), '.cache/huggingface/hub/models--robotfuel--act_so101_t16b'))
const skip = !python ? 'set TIN_LEROBOT_PYTHON to a Python with strands-robots[mujoco,mesh,lerobot]' : !cached ? 'the checkpoint robotfuel/act_so101_t16b is not in the Hugging Face cache' : false
const root = join(import.meta.dirname, '..')
const BOX = '(version 1)(allow default)(deny network*)(allow network-bind (local ip "localhost:*"))(allow network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))'
const SERVER = `
import sys, time
from huggingface_hub import snapshot_download
from strands_robots import Description
from strands_robots.policy.lerobot import serve, server_config
cfg = server_config(Description.load("so101"), snapshot_download("robotfuel/act_so101_t16b"), deployment="acceptance", endpoint=f"tcp/127.0.0.1:{sys.argv[1]}", device="cpu", norm={"*": "degrees", "gripper": "range_0_100"})
with serve(cfg) as url:
    print("URL", url, flush=True)
    time.sleep(120)
`

function run(cmd: string, args: string[], env: Record<string, string>) {
  const boxed = process.platform === 'darwin'
  const child = spawn(boxed ? '/usr/bin/sandbox-exec' : cmd, boxed ? ['-p', BOX, cmd, ...args] : args, { env: { ...process.env, HF_HUB_OFFLINE: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  const got = { out: '', err: '' }
  child.stdout.on('data', (d) => (got.out += d))
  child.stderr.on('data', (d) => (got.err += d))
  const done = new Promise<number | null>((r) => child.on('close', r))
  return { child, got, done }
}

test('a Tin robot in world: py runs a LeRobot deployment over Zenoh, every action through its gate', { skip, timeout: 300_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-lerobot-'))
  const port = 21000 + Math.floor(Math.random() * 20000)
  writeFileSync(join(dir, 'server.py'), SERVER)
  writeFileSync(join(dir, 'run.tin'), `robot Arm = so101 { world: py }
fn main() {
  var arm = Arm()
  let r = arm.run(lerobot("zenoh://127.0.0.1:${port}/acceptance?cameras=wrist:640x480"), 2s, 30Hz)
  print("{r.stoppedBy}|{r.steps}|{r.holds}")
}
`)
  const server = run(python!, [join(dir, 'server.py'), String(port)], {})
  try {
    const end = Date.now() + 120_000
    while (!/^URL /m.test(server.got.out) && Date.now() < end && server.child.exitCode === null) await new Promise((r) => setTimeout(r, 200))
    assert.match(server.got.out, /^URL zenoh:\/\/127\.0\.0\.1:\d+\/acceptance$/m, server.got.err.slice(-2000))
    const tin = run(process.execPath, [join(root, 'bin/tin'), 'run', '--yes', '--no-env-file', join(dir, 'run.tin')], { PYTHON: python! })
    assert.equal(await tin.done, 0, tin.got.err)
    const [stopped, steps, holds] = tin.got.out.trim().split('|')
    // chunks came from the server: the arm held while the first was on its way, then the policy's own actions arrived
    assert.ok(Number(holds) >= 1 && Number(steps) >= Number(holds), tin.got.out)
    assert.match(stopped, /^(steps|fault: \w+ would move -?[\d.]+rad in one 33\.333ms step; the most is 0\.13333333333333333rad \(4\.0 rad\/s\))$/, tin.got.out)
  } finally {
    server.child.kill()
  }
})
