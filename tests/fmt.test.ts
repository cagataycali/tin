// `tin fmt`: one canonical layout, no options, idempotent, meaning-preserving.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { format } from '../src/fmt.ts'
import { PRELUDE } from '../src/prelude.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const examples = [
  ...readdirSync(join(root, 'examples')).filter((f) => f.endsWith('.tin')),
  ...readdirSync(join(root, 'examples/agents')).filter((f) => f.endsWith('.tin')).map((f) => 'agents/' + f),
  // robots and the docs' start programs are formatted too
  ...readdirSync(join(root, 'examples/robots')).filter((f) => f.endsWith('.tin')).map((f) => 'robots/' + f),
  ...readdirSync(join(root, 'examples/start')).filter((f) => f.endsWith('.tin')).map((f) => 'start/' + f),
]

test('every example is already formatted', () => {
  for (const f of examples) {
    const src = readFileSync(join(root, 'examples', f), 'utf8')
    assert.equal(format(src), src, `${f} is not formatted: run tin fmt examples/${f}`)
  }
})

test('the standard library is formatted too', () => {
  assert.equal(format(PRELUDE), PRELUDE.replace(/^\n/, ''))
})

/** Deterministic noise: re-indent lines and pad spaces, without gluing tokens. */
function scramble(src: string, seed: number): string {
  let s = seed
  const rand = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
  return src
    .split('\n')
    .map((line) => {
      if (line.includes('//') || line.includes('"')) return ' '.repeat(Math.floor(rand() * 6)) + line.trim()
      let out = line.trim().replace(/ /g, () => ' '.repeat(1 + Math.floor(rand() * 3)))
      out = out.replace(/([(\[,])/g, (m) => (rand() < 0.3 ? m + ' ' : m)).replace(/([)\]])/g, (m) => (rand() < 0.3 ? ' ' + m : m))
      return ' '.repeat(Math.floor(rand() * 8)) + out + (rand() < 0.2 ? '   ' : '')
    })
    .join('\n') + (rand() < 0.5 ? '\n\n\n' : '')
}

test('scrambled examples format back to the original', () => {
  for (const f of examples) {
    const src = readFileSync(join(root, 'examples', f), 'utf8')
    for (const seed of [1, 2, 3]) assert.equal(format(scramble(src, seed)), src, `${f} (seed ${seed})`)
  }
})

test('fixes spacing and indentation, keeps comments and line breaks', () => {
  const messy = [
    'type Shape =',
    '| Circle { r: float }',
    '    | Square{ s:float }',
    '',
    '',
    '',
    'fn area( s :Shape ):float=>match s {',
    'Circle { r } => 3.14*r*r',
    '      Square { s } =>s*s',
    '}',
    'fn main(){',
    '    let xs=[1,2,3]   // numbers',
    '  for x in xs{ print(x*-1) }',
    '        if xs.len< 0 &&!false { print( "n {xs.len+1}" ) }',
    '  let m: Map<string,int> =newMap()',
    '}',
  ].join('\n')
  assert.equal(format(messy), [
    'type Shape =',
    '  | Circle { r: float }',
    '  | Square { s: float }',
    '',
    'fn area(s: Shape): float => match s {',
    '  Circle { r } => 3.14 * r * r',
    '  Square { s } => s * s',
    '}',
    'fn main() {',
    '  let xs = [1, 2, 3]   // numbers',
    '  for x in xs { print(x * -1) }',
    '  if xs.len < 0 && !false { print("n {xs.len+1}") }',
    '  let m: Map<string, int> = newMap()',
    '}',
    '',
  ].join('\n'))
})

test('formatting is idempotent', () => {
  const once = format('fn main(){\nlet f=(a:int)=>a+1\n  print(f(1))}\n')
  assert.equal(format(once), once)
})

test('a file that does not lex is an error, not a guess', () => {
  assert.throws(() => format('fn main() { print("unterminated) }'), /unterminated string/)
})

test('a string whose {interpolation} spans lines is kept as written; the rest of the file is formatted', async () => {
  const { format } = await import('../src/fmt.ts')
  const src = 'fn main() {\nlet x  =  3\n    print("a {\n    x + 1\n  } b")\n      let y=x*2\n  print("{y} {\n x }")\n}\n'
  const out = format(src)
  assert.equal(out, 'fn main() {\n  let x = 3\n  print("a {\n    x + 1\n  } b")\n  let y = x * 2\n  print("{y} {\n x }")\n}\n')
  assert.equal(format(out), out)
  // a file that happens to contain the placeholder text is still safe
  const tricky = 'fn main() {\nprint("__tin_fmt_0__")\nprint("{\n1 }")\n}\n'
  assert.equal(format(tricky), 'fn main() {\n  print("__tin_fmt_0__")\n  print("{\n1 }")\n}\n')
})

test('fmt: block comments on a line with code are kept whole (QA repro: `/* box */` became `/ * box * /` and fmt refused)', () => {
  const src = 'type S =\n  | A { r: float }\n  | B { w: float } /* box */\n\nfn main() {\n  let a=1 /* this\n   spans */\n  let b=a+1 /* x */ + 2\n  /* lead */ print(b)\n  print("/* not */ {a}")\n}\n'
  const out = format(src)
  assert.equal(out, 'type S =\n  | A { r: float }\n  | B { w: float } /* box */\n\nfn main() {\n  let a = 1 /* this\n   spans */\n  let b = a + 1 /* x */ + 2\n  /* lead */ print(b)\n  print("/* not */ {a}")\n}\n')
  assert.equal(format(out), out)
})

test('fmt: `total>3` keeps its spacing instead of becoming `total> 3`', () => {
  assert.equal(format('fn main() {\n  let total = 4\n  if total>3 { print("big") }\n  print(total > 3)\n}\n'), 'fn main() {\n  let total = 4\n  if total>3 { print("big") }\n  print(total > 3)\n}\n')
})

test('fmt: a minus right after `in` is unary (QA repro: `for dy in -1..2` became `in - 1..2`)', () => {
  const src = 'fn main() {\n  for dy in -1..2 { print(dy) }\n}\n'
  assert.equal(format(src), src)
})

test('fmt: a float with a signed exponent is one number (bench/programs/nbody: `4.84e+00` failed to lex)', () => {
  const src = 'fn main() {\n  let a = [4.84143144246472090e+00, -1.03622044471123109e-01, 3e2]\n  let h = 0x1e + 2\n  print("{a} {h}")\n}\n'
  assert.equal(format(src), src)
  assert.equal(format('fn main() {\n  let x = 2.0e-3*1.5E+2\n}\n'), 'fn main() {\n  let x = 2.0e-3 * 1.5E+2\n}\n')
})
