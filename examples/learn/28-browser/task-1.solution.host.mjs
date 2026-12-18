// A host that never approves anything, and counts how often it was asked.
import { readFileSync } from 'node:fs'
import { compile } from '../../../src/compiler.ts'
import { instantiate } from '../../../src/runtime.ts'

const source = readFileSync(new URL('./shop.tin', import.meta.url), 'utf8')
let asked = 0
const program = await instantiate(compile(source, 'shop.tin').wasm, {
  write: (text) => process.stdout.write(text),
  input: async () => 'anonymous',
  approve: async () => (asked++, false),
})
await program.run()
console.log(`asked ${asked} time(s), approved none`)
