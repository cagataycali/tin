// With an identity, std/mesh signs each request to a device and counts a reply only from a certificate that serves it,
// under a native executable and under tin run.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import type { Identity } from '../src/mesh-identity.ts'
import { HOSTS, ROBOTS, as, devices, pki, robotEnv, run, skip } from './mesh-native-fixtures.ts'

test('with an identity, a request is signed and a reply counts only from a certificate that serves the device', { skip }, async () => {
  const tenant = 'test-' + randomBytes(4).toString('hex')
  const outs: string[] = []
  for (const how of HOSTS) {
    const who: Record<string, Identity> = { robot: pki!.load('robot'), alice: pki!.load('alice'), stranger: pki!.load('stranger') }
    const d = await devices(tenant, { name: 'robot', seals: (n) => who[n] })
    const r = await run(how, 'robots', ROBOTS, await robotEnv(d.port, { T: tenant, ...as('alice') })).done
    const signed = d.asked.filter((a) => a.request).map((a) => `${who.robot.verify(a.request, a.raw).name} ${a.request.peer.replace(/\.[0-9a-f]{16}$/, '.hex')}`)
    await d.close()
    assert.equal(r.status, 0, r.err)
    assert.ok(signed.length >= 4)
    assert.deepEqual([...new Set(signed)], ['alice alice.hex'], how)
    outs.push(r.out)
  }
  assert.match(outs[0], /^device arm1 \[so101\]\ndevice arm2 \[5\]\n/)
  assert.match(outs[0], /\{"1":"one","2":"two","joints":\["a","b"\]/)
  // arm2 is served by arm* too; the unsigned, unserving and other-CA replies never show
  assert.doesNotMatch(outs[0], /wrong/)
  assert.equal(outs[1], outs[0])
})
