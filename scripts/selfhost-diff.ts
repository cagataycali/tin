// Debug aid: the Tin checker's dump vs src/checker.ts's for one source file (node scripts/selfhost-diff.ts f.tin)
import { readFileSync, writeFileSync } from 'node:fs'
import { PRELUDE } from '../src/prelude.ts'
import { tsCheckDump } from '../tests/selfhost-ir.ts'
import { tinDumps, LIBS } from '../tests/selfhost-helpers.ts'
const src = readFileSync(process.argv[2], 'utf8')
const [mine] = await tinDumps('compiler/check-main.tin', [...LIBS, src])
writeFileSync('/tmp/sh-tin.txt', (mine ?? '') + '\n')
writeFileSync('/tmp/sh-ts.txt', tsCheckDump(src) + '\n')
