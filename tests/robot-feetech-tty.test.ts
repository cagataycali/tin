// world: feetech's serial path on a real tty. A pseudo-terminal stands in for the USB adapter: the
// port is opened first and set to 1 Mbaud through stty on the held fd, the speed is read back, and
// scripts/feetech-ping.ts (the first check to run on a real arm) pings a servo that a small responder on the pty's other
// end plays (STS3215 ping and a 2-byte read of Present_Position, checksums as the protocol has them).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const root = join(import.meta.dirname, '..')
const python = spawnSync('python3', ['-c', 'import pty'], { encoding: 'utf8' }).status === 0
const skip = process.platform === 'win32' ? 'no ttys on Windows' : !python ? 'python3 (for its pty module) is not installed' : false

// one servo (id 1, position 2048) on the master side of a pty; prints the slave's path, then answers frames
const responder = String.raw`
import os, pty, sys, select
m, s = pty.openpty()
print(os.ttyname(s), flush=True)
buf = b''
def reply(i, params):
    body = bytes([i, len(params) + 2, 0]) + bytes(params)
    os.write(m, b'\xff\xff' + body + bytes([(~sum(body)) & 0xff]))
while True:
    r, _, _ = select.select([m, sys.stdin], [], [], 30)
    if sys.stdin in r or not r: break
    buf += os.read(m, 256)
    while len(buf) >= 4 and buf[:2] == b'\xff\xff' and len(buf) >= 4 + buf[3]:
        n = buf[3]; f = buf[:4 + n]; buf = buf[4 + n:]
        if f[2] != 1: continue
        if f[4] == 1: reply(1, [])
        elif f[4] == 2 and f[5] == 0x38: reply(1, [0x00, 0x08])
`

async function withPty(run: (port: string) => void | Promise<void>) {
  const p = spawn('python3', ['-c', responder], { stdio: ['pipe', 'pipe', 'inherit'] })
  try {
    const port = await new Promise<string>((res) => createInterface({ input: p.stdout! }).once('line', res))
    await run(port)
  } finally {
    p.stdin!.end()
    p.kill()
  }
}

test('the port is opened, then set to 1 Mbaud on the held fd and read back; a servo answers through the tty', { skip }, async () => {
  await withPty((port) => {
    const r = spawnSync(process.execPath, [join(root, 'scripts/feetech-ping.ts'), port], { encoding: 'utf8', timeout: 30000 })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.equal(r.stdout, `port ${port}: 1000000 baud (set 1000000 on the open port, read back with stty -a)\n✓ servo 1 answered; present position 2048 of 4096\n`)
  })
})

test('no answer is a clean failure after the 20 ms read timeout, not a hang; a port that is not a tty is refused by name', { skip }, async () => {
  await withPty((port) => {
    const t0 = performance.now()
    const r = spawnSync(process.execPath, [join(root, 'scripts/feetech-ping.ts'), port, '7'], { encoding: 'utf8', timeout: 30000 })
    assert.equal(r.status, 1)
    assert.match(r.stderr, /✗ servo 7 did not answer a ping/)
    assert.ok(performance.now() - t0 < 10000)
  })
  const r = spawnSync(process.execPath, [join(root, 'scripts/feetech-ping.ts'), '/dev/null'], { encoding: 'utf8', timeout: 30000 })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /^✗ \/dev\/null: could not set 1000000 baud: stty: /)
})
