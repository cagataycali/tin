// A host that runs shop.tin once per customer, answering input() from a list.
import { readFileSync } from 'node:fs'
import { compile } from '../../../src/compiler.ts'
import { instantiate } from '../../../src/runtime.ts'

const { wasm } = compile(readFileSync(new URL('./shop.tin', import.meta.url), 'utf8'), 'shop.tin')

for (const name of ['ada', 'grace', 'linus']) {
  let out = ''
  const program = await instantiate(wasm, {   // a fresh instance each time: no state carries over
    write: (text) => (out += text),
    input: async () => name,
    approve: async () => name !== 'linus',      // linus's card was declined
  })
  await program.run()
  console.log(`${name}: ${out.trimEnd().split('\n').pop()}`)
}
