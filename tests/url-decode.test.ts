// std/url decode and decodeWith (the prelude's __url_decode): random texts of escapes, broken escapes, + signs and
// UTF-8 that is and is not well formed, against a model of what they promise: the decoded text, or the first broken
// escape by its byte, or "not UTF-8" for the whole.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '../src/compiler.ts'
import { bundle } from '../src/modules.ts'
import { instantiate } from '../src/runtime.ts'

const dir = mkdtempSync(join(tmpdir(), 'tin-url-decode-'))
/** a program importing std/url: joined as the CLI does, then run in process */
async function run(src: string): Promise<string> {
  const j = bundle(join(dir, 'main.tin'), src)
  let out = ''
  const instance = await instantiate(compile(j.src, join(dir, 'main.tin'), { segments: j.segments }).wasm, { write: (t) => (out += t), compile })
  await instance.run()
  return out
}

const PARTS = ['a', 'Z', '0', '+', ' ', '%', '%2', '%20', '%2B', '%41', '%4g', '%G1', '%e9', '%C3%A9', '%C3', '%A9', '%ED%A0%80', '%F0%9F%98%80', '%F4%90%80%80', '%C0%80', '%E2%82', '%c3%a9', 'é', '😀', '=', '&', '%%', '%0', '%00', '%7F', '%80', '%FF', '%e2%82%ac', '"', '\\']
const tinStr = (s: string) => '"' + [...s].map((c) => (c === '"' || c === '\\' || c === '{' || c === '}' ? '\\' + c : c)).join('') + '"'

function cases(): string[] {
  let x = 99
  const next = (n: number) => ((x = (x * 48271) % 2147483647), x % n)
  const out: string[] = ['', '%', '%4', 'a%41', 'a+b', '%2B+%20']
  for (let t = 0; t < 600; t++) {
    let s = ''
    for (let j = next(10); j > 0; j--) s += PARTS[next(PARTS.length)]
    out.push(t % 60 === 0 ? s.repeat(30) : s)
  }
  return out
}

const hexv = (c: number) => (c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1)
function model(text: string, plus: boolean): string {
  const s = new TextEncoder().encode(text)
  const out: number[] = []
  for (let i = 0; i < s.length; ) {
    if (s[i] === 37) {
      const h = i + 2 < s.length ? hexv(s[i + 1]) : -1, l = i + 2 < s.length ? hexv(s[i + 2]) : -1
      if (h < 0 || l < 0) return `'${text}': a broken % escape at byte ${i}`
      out.push(h * 16 + l)
      i += 3
    } else {
      out.push(plus && s[i] === 43 ? 32 : s[i])
      i += 1
    }
  }
  try {
    return 'ok ' + new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(out))
  } catch {
    return `'${text}': the decoded bytes are not UTF-8`
  }
}

test('url.decode and decodeWith(_, true): the text, the first broken escape, or not UTF-8, as the model says', async () => {
  const all = cases()
  const show = (call: string) => `  match ${call} {\n    Ok(t) => print("ok " + t),\n    Err(e) => print(e),\n  }`
  const src = `import "std/url"\nfn main() {\n${all.map((s) => show(`url.decode(${tinStr(s)})`) + '\n' + show(`url.decodeWith(${tinStr(s)}, true)`)).join('\n')}\n}\n`
  const want = all.flatMap((s) => [model(s, false), model(s, true)])
  assert.deepEqual((await run(src)).split('\n').slice(0, -1), want)
  assert.ok(want.filter((w) => w.includes('broken')).length > 50 && want.filter((w) => w.includes('UTF-8')).length > 50 && want.filter((w) => w.startsWith('ok')).length > 50)
})
