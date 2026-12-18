// tools: [files.read]: an agent may use a tool fn of a module or package imported with a name (src/parser.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile, CompileError } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'

function build(main: string) {
  const d = mkdtempSync(join(tmpdir(), 'tin-nstools-'))
  writeFileSync(join(d, 'files.tin'), '/// Read a file.\ntool fn read(path: string): Result<string, string> => readFile(path)\nfn helper(): int => 1\n')
  const b = bundle(join(d, 'main.tin'), main)
  return compile(b.src, join(d, 'main.tin'), { segments: b.segments })
}

test('a namespaced tool fn is an agent tool, with its schema and capabilities', () => {
  const r = build('import "./files.tin" as files\nagent Helper { model: "mock", tools: [files.read] }\nfn main() { print(Helper("hi")) }\n')
  const rep = r.capabilities.report()
  assert.deepEqual(rep.agents[0].tools.map((t) => t.name), ['files_read'])
  assert.ok(rep.agents[0].capabilities.includes('fs.read'))
})

test('a namespaced plain fn or an unknown name is refused like a bare one; a call is the robot error', () => {
  assert.throws(() => build('import "./files.tin" as files\nagent H { model: "mock", tools: [files.helper] }\nfn main() {}\n'), (e: unknown) => e instanceof CompileError && /'files\.helper' is a plain fn/.test(e.message))
  assert.throws(() => build('import "./files.tin" as files\nagent H { model: "mock", tools: [files.nope] }\nfn main() {}\n'), (e: unknown) => e instanceof CompileError && /unknown tool 'files\.nope'/.test(e.message))
  assert.throws(() => build('import "./files.tin" as files\nagent H { model: "mock", tools: [files.read()] }\nfn main() {}\n'), (e: unknown) => e instanceof CompileError && /would hand the agent a copy/.test(e.message))
})
