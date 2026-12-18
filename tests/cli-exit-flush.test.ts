// tin run hands a program's whole output to a slow reader. On macOS a pipe is written asynchronously, and process.exit
// drops what is still queued: before src/cli.ts exitFlushed, a reader that waited lost all but the first ~128 KB.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('tin run: every line reaches a reader that waits before it reads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tin-flush-'))
  writeFileSync(join(dir, 'big.tin'), 'fn main() {\n  for i in 0..20000 { print("line {i} ............................................................") }\n  print("END")\n}\n')
  const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'bin', 'tin'), 'run', join(dir, 'big.tin')], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.setEncoding('utf8')
  child.stdout.pause()
  setTimeout(() => child.stdout.resume(), 1500)
  child.stdout.on('data', (d: string) => (out += d))
  const code = await new Promise((r) => child.on('close', r))
  assert.equal(code, 0)
  const lines = out.trimEnd().split('\n')
  assert.equal(lines.length, 20001)
  assert.equal(lines[lines.length - 1], 'END')
})
