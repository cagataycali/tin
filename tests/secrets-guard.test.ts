// No API key in the repo: tapes, fixtures, docs, logs. Fails naming the file only, never the key.
// Checks the live Anthropic key when this machine has one (ANTHROPIC_API_KEY, or ~/.tiny/secrets/anthropic.env)
// and, everywhere, anything shaped like an Anthropic key or a recorded x-api-key / authorization value.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname

function liveKeys(): string[] {
  const keys = [process.env.ANTHROPIC_API_KEY ?? '']
  const f = join(homedir(), '.tiny/secrets/anthropic.env')
  if (existsSync(f)) for (const m of readFileSync(f, 'utf8').matchAll(/^\s*(?:export\s+)?[A-Z_]*KEY\s*=\s*['"]?([^'"\s]+)/gm)) keys.push(m[1])
  return keys.filter((k) => k.length >= 20)
}

test('no API key in any tracked file (tapes redact x-api-key; nothing records a key)', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean)
  const keys = liveKeys()
  // a real key: sk-ant-<kind><nn>-<long tail>; the fake ones in tests are short (sk-ant-host-123456)
  const shaped = /sk-ant-(?:api|usr|admin|oat)\d*-[A-Za-z0-9_-]{40,}/
  const header = /"(?:x-api-key|authorization)"\s*:\s*"(?!\*+"|Bearer \*+")[^"]{24,}"/i
  const bad: string[] = []
  for (const f of files) {
    const p = join(root, f)
    if (!existsSync(p)) continue
    const text = readFileSync(p, 'latin1')
    if (keys.some((k) => text.includes(k)) || shaped.test(text) || (/tapes\/|fixtures\//.test(f) && header.test(text))) bad.push(f)
  }
  assert.deepEqual(bad, [], `these files hold what looks like an API key (not printed): ${bad.join(', ')}`)
})
