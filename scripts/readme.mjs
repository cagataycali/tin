// Regenerates the generated parts of README.md, so nothing in it is typed by hand:
//   <!-- gen:NAME -->…<!-- /gen:NAME -->  is replaced by section NAME below.
// Code comes from checked files (examples/learn/**), output from running them. The long tables (chapters, providers,
// benchmarks) live on tin.ad/docs, which builds them from the same sources.
//
//   node scripts/readme.mjs           rewrite README.md
//   node scripts/readme.mjs --check   exit 1 if README.md is out of date (tests/agents-md.test.ts runs this)
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '../src/compiler.ts'
import { instantiate } from '../src/runtime.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')
const fence = (lang, text) => '```' + lang + '\n' + text.trimEnd() + '\n```'

// An example's checked output (the .out/.err next to it, which npm test proves is current).
const learnOut = (name) => read(`examples/learn/${name}${name.endsWith('.fails') ? '.err' : '.out'}`)
const learnSrc = (name) => read(`examples/learn/${name}.tin`).replace(/^\/\/ run:[^\n]*\n/, '')

async function hero() {
  const src = learnSrc('00-readme/hero')
  // run it here too, so the README's output is the program's, not a copy of a copy
  let out = ''
  const p = await instantiate(compile(src, 'hello-agent.tin').wasm, { write: (t) => (out += t) })
  await p.run()
  if (out.trimEnd() !== learnOut('00-readme/hero').trimEnd()) throw new Error('readme: hero output differs from 00-readme/hero.out')
  return fence('tin', src) + '\n\n' + fence('', '$ tin run hello-agent.tin\n' + out)
}

// the robot example: an agent lent an arm's verbs for one question (what the agent sees is what the mock says back)
async function robot() {
  const src = learnSrc('00-readme/robot')
  let out = ''
  const p = await instantiate(compile(src, 'robot.tin').wasm, { write: (t) => (out += t) })
  await p.run()
  if (out.trimEnd() !== learnOut('00-readme/robot').trimEnd()) throw new Error('readme: robot output differs from 00-readme/robot.out')
  return fence('tin', src) + '\n\n' + fence('', '$ tin run robot.tin\n' + out)
}

const SECTIONS = { hero, robot }

const before = read('README.md')
let after = before
for (const [name, make] of Object.entries(SECTIONS)) {
  const re = new RegExp(`(<!-- gen:${name} -->\\n)[\\s\\S]*?(<!-- /gen:${name} -->)`)
  if (!re.test(after)) throw new Error(`readme: README.md has no <!-- gen:${name} --> … <!-- /gen:${name} --> block`)
  const body = await make()
  after = after.replace(re, (_, a, b) => a + body + '\n' + b)
}
if (process.argv.includes('--check')) {
  if (after !== before) {
    console.error('README.md is out of date: run node scripts/readme.mjs')
    process.exit(1)
  }
} else if (after !== before) {
  writeFileSync(join(ROOT, 'README.md'), after)
  console.log('README.md updated')
} else console.log('README.md is up to date')
