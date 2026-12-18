// A tiny host: compile a Tin program and run it, deciding where output, input and approvals come from.
// A web page does exactly this, with a text field for input() and a dialog for approve.
// Run it from the repo root: node examples/learn/28-browser/main.host.mjs
import { readFileSync } from 'node:fs'
import { compile } from '../../../src/compiler.ts'
import { instantiate, describeError } from '../../../src/runtime.ts'

const source = readFileSync(new URL('./shop.tin', import.meta.url), 'utf8')
const { wasm } = compile(source, 'shop.tin')

const program = await instantiate(wasm, {
  write: (text) => process.stdout.write(text),           // a page appends to an element instead
  input: async (prompt) => {                             // a page shows a text field
    process.stdout.write(prompt + 'grace\n')
    return 'grace'
  },
  approve: async (tool, args) => {                       // a page shows a dialog
    const ok = args.cents <= 500
    console.log(`  [host] ${tool}(${JSON.stringify(args)}) -> ${ok ? 'allowed' : 'denied'}`)
    return ok
  },
})

try {
  await program.run()
} catch (e) {
  console.log('error: ' + describeError(e))
}
