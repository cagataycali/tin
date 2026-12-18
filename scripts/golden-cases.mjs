// Writes tests/golden/cases.tsv (and the safety programs under tests/golden/safety/) while the TypeScript compiler is
// still here. Transitional: when src/ goes, cases.tsv and the programs are maintained as they are.
//
//   node scripts/golden-cases.mjs                              the cases
//   sh tests/golden.sh --tin bin/tin --update                  record expected files from the TypeScript tin (the oracle)
//   sh tests/golden.sh --tin build/tin                         the native tin must give the same
//
// The safety programs are every whole source the TypeScript safety tests hand to the compiler (taint, capabilities,
// approval, guarded tools, server grants), accepted and refused alike: the goldens hold what `check` and `caps` say.
import './offline-mesh.mjs' // first: no program run from here reaches a real mesh
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PRELUDE } from '../src/prelude.ts'

const root = join(import.meta.dirname, '..')
const at = (p) => join(root, p)
const ls = (d) => readdirSync(at(d)).sort()
const cases = []
const skipped = []
const add = (mode, expected, cmd, file, stdin = '-', flags = '-') => cases.push([mode, expected, cmd, file, stdin, flags].join('\t'))

// ── examples: tests/expected/*.out (tests/examples.test.ts) ──
const LIVE = new Set(['agents/05-claude', 'agents/06-chat', 'agents/08-fleet', 'agents/09-code', 'agents/hello-native', 'agents/openai-latest', 'agents/openai-tools', 'showcase/see-decide-move'])
for (const dir of ['', 'agents', 'robots', 'showcase']) {
  if (!existsSync(at('examples/' + dir))) continue
  for (const f of ls('examples/' + dir).filter((f) => f.endsWith('.tin'))) {
    const id = (dir ? dir + '/' : '') + f.slice(0, -4)
    const name = id.replace('/', '-')
    const file = `examples/${id}.tin`
    const expected = `tests/expected/${name}.out`
    // the test harness gives this one a scripted microphone; the command line has none
    if (!existsSync(at(expected)) || id === 'agents/14-call') { skipped.push(`${file}: needs the test harness or has no expected output (checked only)`); add('all', `tests/golden/examples/${name}.check`, 'check', file); continue }
    const tape = `tests/tapes/${name}.json`
    add('out', expected, 'run', file, '-', LIVE.has(id) ? `${id.startsWith('showcase/') ? '--yes ' : ''}--replay ${tape}` : '-')
  }
}

// ── learn chapters (docs/src/lib/learn-run.ts) ──
for (const ch of ls('examples/learn').filter((c) => /^\d\d-/.test(c))) {
  for (const f of ls(`examples/learn/${ch}`).filter((f) => f.endsWith('.tin'))) {
    const name = f.slice(0, -4)
    const file = `examples/learn/${ch}/${f}`
    const base = `examples/learn/${ch}/${name}`
    const first = readFileSync(at(file), 'utf8').split('\n')[0]
    const run = /^\/\/ run: (.*)$/.exec(first)?.[1].trim()
    const own = (ext) => `tests/golden/learn/${ch}-${name}.${ext}`
    if (name.endsWith('.serve')) { skipped.push(`${file}: needs a server (checked only)`); add('all', own('check'), 'check', file); continue }
    if (name.endsWith('.fails')) add('all', own('check'), 'check', file)
    else if (name.endsWith('.caps')) add('all', own('caps'), 'caps', file, '-', run ?? '-')
    else if (name.endsWith('.tools')) add('all', own('tools'), 'tools', file)
    else if (name.endsWith('.test')) add('all', own('test'), 'test', file, '-', run ?? '-')
    else if (name.endsWith('.panics')) add('all', own('panics'), 'run', file, '-', run ?? '-')
    else {
      // the page's expected output differs from the command line's where the page's runner echoes typed input, trims
      // the end, or adds the trace: those get the command line's own golden
      const page = base + '.out'
      const stdin = existsSync(at(base + '.in')) ? base + '.in' : '-'
      const cli = stdin !== '-' || run?.includes('--trace') || !existsSync(at(page)) || ['29-voice/task-1', '38-coder/loop', '38-coder/package'].includes(`${ch}/${name}`)
      add('out', cli ? own('out') : page, 'run', file, stdin, run ?? '-')
    }
  }
}

// ── safety: the programs of the safety tests ──
const SAFETY = readdirSync(at('tests')).filter((f) => /^(taint.*|tool-taint|robot-taint|robot-gate|caps.*|approve.*|server|action|tool-names|ns-tools|exec.*|client-tools|server-tools|secrets-guard)\.test\.ts$/.test(f)).sort()
const raw = join(tmpdir(), `tin-golden-${process.pid}.jsonl`)
rmSync(raw, { force: true })
try {
  execFileSync(process.execPath, ['--import', './scripts/selfhost/collect-hook.mjs', '--test', ...SAFETY.map((f) => 'tests/' + f)], { cwd: root, env: { ...process.env, TIN_COLLECT: raw }, stdio: 'ignore' })
} catch {
  console.error('golden-cases: some safety tests failed; collecting what ran')
}
const repo = new Set()
const walk = (d) => { for (const e of readdirSync(at(d), { withFileTypes: true })) { if (e.isDirectory()) walk(join(d, e.name)); else if (e.name.endsWith('.tin')) repo.add(readFileSync(at(join(d, e.name)), 'utf8')) } }
for (const d of ['examples', 'std', 'packages', 'compiler']) walk(d)
rmSync(at('tests/golden/safety'), { recursive: true, force: true })
mkdirSync(at('tests/golden/safety'), { recursive: true })
const seen = new Set()
for (const line of existsSync(raw) ? readFileSync(raw, 'utf8').split('\n') : []) {
  if (!line) continue
  const src = JSON.parse(line).replaceAll(root + '/', '').replaceAll(tmpdir() + '/', '/tmp/').replace(/\/(?:private\/)?tmp\/(tin-[a-z]+-)[A-Za-z0-9]{6}/g, '/tmp/$1XXXXXX')
  // the libraries and repo files are not test programs
  if (repo.has(src) || src === PRELUDE || src.length > 20000) continue
  const h = createHash('sha256').update(src).digest('hex').slice(0, 12)
  if (seen.has(h)) continue
  seen.add(h)
  writeFileSync(at(`tests/golden/safety/${h}.src`), src)
}
rmSync(raw, { force: true })
for (const h of [...seen].sort()) {
  add('all', `tests/golden/safety/${h}.check`, 'check', `tests/golden/safety/${h}.src`)
  add('all', `tests/golden/safety/${h}.caps`, 'caps', `tests/golden/safety/${h}.src`)
}

// ── approval at run time: hand-written, in tests/golden/runtime/ ──
if (existsSync(at('tests/golden/runtime'))) {
  for (const f of ls('tests/golden/runtime').filter((f) => f.endsWith('.tin'))) {
    const base = `tests/golden/runtime/${f.slice(0, -4)}`
    const flags = /^\/\/ run: (.*)$/.exec(readFileSync(at(`tests/golden/runtime/${f}`), 'utf8').split('\n')[0])?.[1].trim()
    add('all', base + '.run', 'run', `tests/golden/runtime/${f}`, existsSync(at(base + '.in')) ? base + '.in' : '-', flags ?? '-')
  }
}

mkdirSync(at('tests/golden'), { recursive: true })
writeFileSync(at('tests/golden/cases.tsv'), `# Written by scripts/golden-cases.mjs; run by tests/golden.sh. mode, expected, command, file, stdin, flags.\n${cases.join('\n')}\n`)
console.log(`golden-cases: ${cases.length} cases (${seen.size} safety programs from ${SAFETY.length} test files)`)
for (const s of skipped) console.log('  partly covered: ' + s)
