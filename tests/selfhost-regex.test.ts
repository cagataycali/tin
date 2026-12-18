// SELFHOST: compiler/regex.tin must match like JavaScript's RegExp on every pattern the TS
// compiler uses (the Tin port calls the same patterns) and on random inputs built from their pieces.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { compileFile } from './selfhost-helpers.ts'
import { instantiate } from '../src/runtime.ts'
import { rng } from '../scripts/fuzz.ts'

const root = join(import.meta.dirname, '..')

/** [pattern, flags, sample inputs]: the compiler's regexes, plus engine edge cases. */
export const PATTERNS: [string, string, string[]][] = [
  ['^(?:(.)?([<>^]))?(0)?([0-9]+)?(?:\\.([0-9]+))?([?xXbe])?$', 'u', ['', '.2', '>8', '08', '*^10', '?', 'x', '<<', '0>5', 'é^3', '😀<2.1e', '>8.2', '00', '0.5', '.', '..', 'q', '12x', '<', '^^^']],
  ['^\\(\\s*(?:let|var|int)?\\s*([A-Za-z_]\\w*)\\s*=\\s*([^;]+?)\\s*;\\s*\\1\\s*<\\s*([^;]+?)\\s*;\\s*(?:\\1\\s*\\+\\+|\\+\\+\\s*\\1|\\1\\s*\\+=\\s*1)\\s*\\)$', '',
    ['(let i = 0; i < n; i++)', '(int i=0;i<10;++i)', '(var j = a + 1 ; j < xs.len ; j += 1)', '(letx = 0; letx < n; letx++)', '(i = 0; i < n; i++)', '(let i = 0; j < n; i++)', '(let i =  ; i < n; i++)', '()', '(let i = 0; i < n; i--)', '( let  le = 0 ; le < 3 ; le++ )']],
  ['^agent:', '', ['agent:Bot', 'agentx', 'xagent:']],
  ['(\\$fn\\d+)+$', '', ['f$fn1$fn23', 'f$fn', 'main', '$fn1x$fn2']],
  ['^extern:', '', ['extern:x', 'x']],
  ['^[a-z][a-z0-9_]*(\\/[A-Za-z0-9_./-]+)?$', '', ['pkg', 'pkg/a.tin', 'Pkg', 'p/', 'a_b/c-d/e.f', '1a']],
  ['^[A-Z]', '', ['Abc', 'abc', '']],
  ['^0x', 'i', ['0xff', '0XFF', '0b1', 'x0x']],
  ["^did you mean '([^']+)'\\?$", '', ["did you mean 'len'?", "did you mean ''?", 'nope']],
  ['\\s+', '', ['a  b', 'ab', ' \t\n']],
  ['^[A-Za-z_][\\w.]*$', '', ['a.b', '_x1', '1a', 'a-b']],
  ['^[a-zA-Z]+$', '', ['push', 'p2', '']],
  ['^.*\\.', '', ['a.b.c', 'abc']],
  ['^[A-Za-z_][A-Za-z0-9_.]*$', '', ['xs.ys', 'x y']],
  ['["{}\\n]', '', ['a{b', 'abc', 'q"']],
  ['[ ({]', '', ['Some(x)', 'Ok {', 'None']],
  ['^(\\w+)(?:\\(_(?:, _)*\\)| \\{ \\w+: _(?:, \\w+: _)* \\})$', '', ['Some(_)', 'Pair(_, _)', 'Move { dx: _, dy: _ }', 'Stop', 'Move { dx: x }']],
  ['[{}"]', '', ['{a}', 'b']],
  ['^\\s*$', '', ['', '   ', ' a ']],
  ['["{}\\\\]', '', ['a\\b', 'ab']],
  ['\\.', '', ['a.b', 'ab']],
  ['[<,\\s]T(?=\\s*[,>])', '', ['fn f<T>(', 'fn f<A, T >', 'fn f<Tx>', '<T,']],
  ['a*?b', '', ['aaab', 'b', 'aaa']],
  ['(a|ab)(c|bcd)(d*)', '', ['abcd', 'abcdd']],
  ['x{2,3}', '', ['xxxx', 'x', 'xx']],
  ['(?!ab)a.', '', ['abac', 'ab']],
  ['(a*)*b', '', ['aab', 'c']],
  ['[^a-c]+', '', ['abcdef', 'abc']],
  ['é.', 'u', ['aéb😀', 'é']],
]

async function tinExec(cases: [string, string, string][]): Promise<string[]> {
  const feed = cases.flatMap(([p, f, s]) => [`|${p}|`, `|${f}|`, `|${s}|`])
  let k = 0
  let out = ''
  const inst = await instantiate(compileFile(join(root, 'compiler/regex-main.tin')), { write: (t) => (out += t), input: async () => feed[k++] ?? '' })
  await inst.run()
  return out.replace(/\n$/, '').split('\n')
}

const enc = new TextEncoder()
const bytes = (s: string, i: number) => enc.encode(s.slice(0, i)).length

function jsExec(p: string, f: string, s: string): string {
  const m = new RegExp(p, f.replace('u', '') + 'u').exec(s)
  if (!m) return 'none'
  return [bytes(s, m.index), bytes(s, m.index + m[0].length), ...m.map((g) => (g === undefined ? '-' : JSON.stringify(g)))].join(' ')
}

test('selfhost: compiler/regex.tin matches like JavaScript', async () => {
  const rand = rng(11)
  const cases: [string, string, string][] = []
  for (const [p, f, samples] of PATTERNS) {
    for (const s of samples) cases.push([p, f, s])
    // random strings made from the samples' characters
    const alphabet = [...new Set([...samples.join('')])]
    for (let n = 0; n < 40 && alphabet.length; n++) {
      let s = ''
      const len = Math.floor(rand() * 14)
      for (let i = 0; i < len; i++) s += alphabet[Math.floor(rand() * alphabet.length)]
      cases.push([p, f, s])
    }
  }
  const got = await tinExec(cases)
  for (const [i, [p, f, s]] of cases.entries()) assert.equal(got[i], jsExec(p, f, s), `/${p}/${f} on ${JSON.stringify(s)}`)
})
