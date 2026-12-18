// std/mesh in native executables, against a scripted strands device mesh: devices, observe, describe and act, the same
// lines as under tin run.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { HOSTS, ROBOTS, devices, robotEnv, run, skip } from './mesh-native-fixtures.ts'

test('devices, observe, describe and act: the same lines as under tin run; replies for another call are passed over', { skip }, async () => {
  const tenant = 'test-' + randomBytes(4).toString('hex')
  const results: { out: string; asked: any[] }[] = []
  for (const how of HOSTS) {
    const d = await devices(tenant)
    const r = await run(how, 'robots', ROBOTS, await robotEnv(d.port, { T: tenant })).done
    const asked = d.asked.map((a) => ({ key: a.key.replace(tenant, 'T'), request: a.request && { ...a.request, tenant: 'T', seq: 0, t: 0, peer: a.request.peer.replace(/^tin-[A-Za-z0-9_-]+-[0-9a-f]{6}$/, 'self') } })).sort((x, y) => (x.key < y.key ? -1 : 1))
    await d.close()
    assert.equal(r.status, 0, r.err)
    results.push({ out: r.out, asked })
  }
  const [a, b] = results
  assert.equal(a.out, [
    'device arm1 [so101]', 'device arm2 [5]', 'device ghost []', 'device mute []',
    '{"1":"one","2":"two","joints":["a","b"],"positions":[0.5,-1.25],"grid":[[1,2],[3,1e-7]],"big":1e+21}',
    'ValueError: no arm1 to describe',
    '{"got":{"action":{"shoulder":0.25,"grip":1,"note":"é"},"steps":3},"nested":[1.5,null,true]}',
    'busy',
    'mesh: mute.observe: no reply within 5000 ms',
    'mesh: device "a/b" must be letters, digits or _ . : -',
    'mesh: tenant "a b" must be letters, digits or _ . : -',
    'mesh: tenant "a/b" must be letters, digits or _ . : -', '',
  ].join('\n'))
  assert.equal(b.out, a.out)
  assert.deepEqual(b.asked, a.asked)
  const act = a.asked.find((x) => x.key === 'strands/T/arm1/rpc/act')!.request
  assert.deepEqual(Object.keys(act), ['v', 'tenant', 'device_id', 'seq', 't', 'kind', 'name', 'peer', 'args'])
  assert.deepEqual([act.v, act.device_id, act.kind, act.name, act.peer], [1, 'arm1', 'rpc', 'act', 'self'])
})
