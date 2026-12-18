// Debug aid: the self-hosted compiler's wasm vs src/compiler.ts's for some .tin files (bundled).
import { readFileSync } from 'node:fs'
import { PRELUDE } from '../src/prelude.ts'
import { bundle } from '../src/modules.ts'
import { compile } from '../src/compiler.ts'
import { tinDumps, LIBS } from '../tests/selfhost-helpers.ts'
const files = process.argv.slice(2)
const srcs = files.map((f) => bundle(f, readFileSync(f, 'utf8')).src)
const got = await tinDumps('compiler/build-main.tin', [...LIBS, ...srcs])
for (const [i, f] of files.entries()) {
  const mine = (got[i] ?? '').split('\n').join('')
  let want: string
  try {
    want = Buffer.from(compile(srcs[i]).wasm).toString('hex')
  } catch (e) {
    want = 'E ' + (e as Error).message.split('\n')[0]
  }
  if (mine === want) console.log(f, 'IDENTICAL', want.length / 2, 'bytes')
  else {
    let d = 0
    while (d < mine.length && mine[d] === want[d]) d++
    console.log(f, `differs at byte ${d >> 1} of ${want.length / 2} (tin ${mine.length / 2}):`, mine.slice(Math.max(0, d - 20), d + 40), '|', want.slice(Math.max(0, d - 20), d + 40))
  }
}
