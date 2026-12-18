// Frequency is a unit type next to Duration: `1 / 135Hz` is a period,
// `1 / 20ms` a rate, Duration * Frequency a plain number.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lines, main, runTin } from './helpers.ts'

async function rejects(body: string, ...want: RegExp[]) {
  const r = await runTin(main(body))
  assert.equal(r.kind, 'compile', `expected a compile error, got: ${r.error ?? r.out}`)
  for (const w of want) assert.match(r.error!, w)
}

test('literals, printing and conversions', async () => {
  assert.deepEqual(await lines(main('print(135Hz)\nprint(1.5kHz)\nprint(1 / 20ms)\nprint(1 / 125Hz)\nprint(2s * 50Hz)\nprint(1kHz / 250Hz)')),
    ['135Hz', '1500Hz', '50Hz', '8ms', '100.0', '4.0'])
})

test('arithmetic keeps the unit', async () => {
  assert.deepEqual(await lines(main('let f: Frequency = 10Hz\nprint(f + 5Hz)\nprint(f * 3)\nprint(f / 2)\nprint(-f)\nprint(f > 9Hz)\nprint(f == 10Hz)')),
    ['15Hz', '30Hz', '5Hz', '-10Hz', 'true', 'true'])
})

test('a top-level rate constant works where a Duration is expected after 1 / x', async () => {
  assert.deepEqual(await lines('let RATE = 200Hz\nfn main() {\n  let t0 = now()\n  sleep(1 / RATE)\n  print(now() - t0 >= 4ms)\n}'), ['true'])
})

test('mixing units is a compile error with a hint', async () => {
  await rejects('print(135Hz + 3)', /cannot combine Frequency and int/, /write 3Hz/)
  await rejects('print(135Hz + 1ms)', /cannot combine Frequency and Duration/, /1 \/ x/)
  await rejects('let x: Frequency = 3', /expected Frequency, found int/)
  await rejects('sleep(10Hz)', /expected Duration, found Frequency/, /period of a frequency is `1 \/ f`/)
  await rejects('print(10Hz * 10Hz)', /not defined for two Frequencies/)
})

test('a tool can take a Frequency (a number of hertz in its schema)', async () => {
  const { compile } = await import('../src/compiler.ts')
  const { instantiate } = await import('../src/runtime.ts')
  const { wasm } = compile('/// Set the loop rate.\ntool fn setRate(rate: Frequency): string => "now {rate}"\nfn main() { }')
  const inst = await instantiate(wasm, {})
  const spec = inst.toolSpecs()[0]
  assert.deepEqual(spec.schema.properties.rate, { type: 'number', description: 'A frequency in hertz' })
})
