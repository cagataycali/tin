import { readFileSync } from 'node:fs'
import { PRELUDE } from '../src/prelude.ts'
import { bundle } from '../src/modules.ts'
import { tsCheckDump } from '../tests/selfhost-ir.ts'
import { tinDumps, firstDiff, LIBS } from '../tests/selfhost-helpers.ts'
const files = process.argv.slice(2)
const srcs = files.map(f => bundle(f, readFileSync(f, 'utf8')).src)
const got = await tinDumps('compiler/check-main.tin', [...LIBS, ...srcs])
for (const [i, f] of files.entries()) {
  const want = tsCheckDump(srcs[i])
  const m = got[i]
  console.log(f, m?.startsWith('U ') ? m : m === want ? 'IDENTICAL' : firstDiff(f, m, want))
}
