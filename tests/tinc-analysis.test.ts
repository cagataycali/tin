// The editor core in Tin (compiler/analysis.tin, `tinc analyze`) answers as src/analysis.ts does: diagnostics (after
// setting broken text aside), hover, definition, references, rename, completion, outline and semantic tokens.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { analyze, complete, completionSource, definition, hover, references, rename, semanticTokens, symbols } from '../src/analysis.ts'
import type { Def } from '../src/analysis.ts'
import { tokenize } from '../src/lexer.ts'
import { nativeAvailable } from '../src/native.ts'
import { stdNotesSource } from '../scripts/gen-std-notes.ts'
import { nativeTinc } from './tinc-native.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const skip = nativeAvailable() ? false : 'wasm2c (wabt) is not installed'

test('compiler/stdnotes.tin is what scripts/gen-std-notes.ts writes', () => {
  assert.equal(readFileSync(join(root, 'compiler/stdnotes.tin'), 'utf8'), stdNotesSource(), 'run node scripts/gen-std-notes.ts')
})

const def = (d: Def | undefined, deep = false): unknown => d && { name: d.name, kind: d.kind, span: d.span, full: d.full, sig: d.sig, doc: d.doc || undefined, std: d.std || undefined, owner: d.owner || undefined, children: deep && d.children?.length ? d.children.map((c) => def(c, true)) : undefined }
const plain = (x: unknown) => JSON.parse(JSON.stringify(x ?? null))

const broken = [
  'type P = { x: int, name: string }\nfn P.shout(p: P): string => p.name.upper()\nfn main() {\n  let p = P { x: 1, name: "é😀" }\n  print(p.\n}\n',
  'fn main() {\n  let z: int = "s"\n  let y = z + 1\n  print(nope(y))\n  prnt(y)\n}\n',
  'trait Pretty { fn show(x: Self): string }\ntype A = { n: int }\nfn A.show(x: A): string => "a{x.n}"\nfn all<T: Pretty>(xs: T[]) { for x in xs { print(x.show()) } }\nfn main() { all([A { n: 1 }]) }\n',
  'type S = | C(int) | R { w: int }\nfn f(s: S): int => match s {\n  C(r) => r\n  R { w } => w\n}\nfn main() {\n  var xs: S[] = []\n  xs.push(C(1))\n  for i, x in xs { print(f(x) + i) }\n  let (a, b) = (1, "two")\n  print("{a}{b}")\n}\n',
]

test('native analysis: the same answers on broken programs and examples', { skip }, () => {
  const t = nativeTinc()
  const dir = mkdtempSync(join(tmpdir(), 'tin-analysis-'))
  const examples = ['05-errors', 'gallery/19-expense-report', 'learn/09-closures/closure'].map((n) => readFileSync(join(root, 'examples', n + '.tin'), 'utf8'))
  for (const src of [...broken, ...examples]) {
    const a = analyze(src, 'main.tin')
    const queries: { query: string; offset?: number; to?: string }[] = [{ query: 'diagnostics' }, { query: 'symbols' }, { query: 'tokens' }]
    tokenize(src).forEach((tk, k) => {
      const offset = tk.s
      if (k % 4 === 0) queries.push({ query: 'hover', offset })
      if (k % 7 === 0) queries.push({ query: 'definition', offset })
      if (k % 13 === 0) queries.push({ query: 'references', offset }, { query: 'rename', offset, to: 'zz9' })
    })
    for (const m of [...src.matchAll(/\.[A-Za-z_]?\w*/g)].slice(0, 4)) queries.push({ query: 'completion', offset: m.index + 1 }, { query: 'completion', offset: m.index + m[0].length })
    for (const m of [...src.matchAll(/\n[ \t]+/g)].slice(0, 2)) queries.push({ query: 'completion', offset: m.index + m[0].length })
    const expected = queries.map((q) => {
      const o = q.offset!
      if (q.query === 'diagnostics') return a.diagnostics
      if (q.query === 'symbols') return symbols(a).map((d) => def(d, true))
      if (q.query === 'tokens') return semanticTokens(a)
      if (q.query === 'hover') return hover(a, o)
      if (q.query === 'definition') return def(definition(a, o))
      if (q.query === 'references') return references(a, o)
      if (q.query === 'rename') return rename(a, o, 'zz9')
      const patched = completionSource(src, o)
      const base = patched === src ? a : analyze(patched, 'main.tin')
      return complete(base.parsed ? base : a, o, src)
    })
    writeFileSync(join(dir, 'r.json'), JSON.stringify({ source: src, file: 'main.tin', queries }))
    const r = spawnSync(t.exe, ['analyze', 'r.json'], { cwd: dir, encoding: 'utf8', env: { ...t.env, PWD: dir }, maxBuffer: 256 << 20, timeout: 120000 })
    assert.equal(r.status, 0, r.stderr)
    const got = JSON.parse(r.stdout)
    queries.forEach((q, k) => assert.deepEqual(got[k], plain(expected[k]), `${JSON.stringify(q)} in ${JSON.stringify(src.slice(0, 60))}`))
  }
})
