// A complete Tin host in 25 lines: the same pieces a browser page uses (docs/HOST-API.md).
// Agents with a Claude model go through the fetch-based provider, with your key.
//
//   node examples/host/run.ts examples/agents/01-tools.tin
//   ANTHROPIC_API_KEY=sk-... node examples/host/run.ts my-agent.tin

import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { compile } from '../../src/compiler.ts'
import { describeError, instantiate } from '../../src/runtime.ts'
import { fetchModels } from '../../src/fetch-provider.ts'

const file = process.argv[2] ?? 'examples/01-hello.tin'
const { wasm } = compile(readFileSync(file, 'utf8'), file)
const ask = async (q: string) => {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try { return await rl.question(q) } finally { rl.close() }
}
const program = await instantiate(wasm, {
  write: (text) => process.stdout.write(text),
  input: ask,
  approve: async (tool, input) => (await ask(`allow ${tool}(${JSON.stringify(input)})? [y/N] `)).trim() === 'y',
  models: process.env.ANTHROPIC_API_KEY ? fetchModels({ apiKey: process.env.ANTHROPIC_API_KEY, browser: false }) : undefined,
  compile,
})
try { await program.run() } catch (e) { console.error('panic: ' + describeError(e)); process.exit(1) }
